import * as pdfjs from "pdfjs-dist";
import type { LiteParse } from "@llamaindex/liteparse-wasm";
import { linesFromItems, type DocLine } from "@shared/doclines";
import { dateSpellings, findSourceWord, ocrPageConfidence, ocrPageFromLiteParse, pageItemsFromOcr, type OcrPage } from "@shared/ocr-items";
import type { CandidateProfile } from "@shared/types";
import { LOW_QUALITY_BLUR, LOW_QUALITY_WIDTH, straighten } from "@shared/deskew";

// OCR for scanned/image resumes (PLAN.md Part 9 section 5a). Pages are
// rendered by PDF.js at ~144 dpi, straightened if tilted (shared/deskew.ts)
// and recognized by OCRia-nano-1 through @llamaindex/liteparse-wasm (owner
// decision 2026-11-28, replacing tesseract.js: precision 1.000 / recall 0.988
// vs 0.986 / 0.912 on the scan corpus). The Latin models ship under /ocria/
// (scripts/fetch-ocr-assets.mjs) and load from the package: nothing is
// downloaded at run time and no image leaves the device. Model licence:
// public/ocria/LICENSE (OCRia-nano-1 Model License, LlamaIndex, Inc.).

const OCR_SCALE = 2;
const MAX_OCR_PAGES = 4;
/**
 * Stop starting new pages once another page would likely overrun this, so a
 * slow browser returns the pages it read instead of timing out with nothing
 * (parse.ts hard-stops OCR at 90 s; the panel gives up at 120 s). OCRia runs
 * ~1.6 s/page in Chromium but ~21 s/page in Playwright's Firefox build.
 */
const OCR_BUDGET_MS = 70_000;

let parserPromise: Promise<LiteParse> | null = null;

function ocrParser(): Promise<LiteParse> {
  parserPromise ??= (async () => {
    const t0 = Date.now();
    const lp = await import("@llamaindex/liteparse-wasm");
    const url = (f: string) => chrome.runtime.getURL(`ocria/${f}`);
    const bytes = async (f: string) => new Uint8Array(await (await fetch(url(f))).arrayBuffer());
    await lp.default(); // Vite bundles the .wasm and rewrites its URL
    const models = lp.OcriaNano.load({
      det: await bytes("det.onnx"),
      detMeta: await bytes("det.meta.json"),
      router: await bytes("router.onnx"),
      recLatin: { onnx: await bytes("rec_latin.onnx"), charset: await bytes("rec_latin.charset.json") },
    });
    console.info(`OCR: ocria-nano ready in ${Date.now() - t0} ms`);
    return lp.LiteParse.withOcriaNano({ ocrEnabled: true, outputFormat: "json", quiet: true }, models);
  })().catch((e: unknown) => {
    parserPromise = null;
    throw e;
  });
  return parserPromise;
}

async function recognize(canvas: HTMLCanvasElement): Promise<OcrPage> {
  const png = await new Promise<Blob>((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error("canvas toBlob failed"))), "image/png"));
  const parser = await ocrParser();
  const t0 = Date.now();
  const page = (await parser.parse(new Uint8Array(await png.arrayBuffer()))).pages[0];
  console.info(`OCR: ocria-nano recognized ${canvas.width}x${canvas.height} in ${Date.now() - t0} ms`);
  return ocrPageFromLiteParse(page?.textItems ?? [], page?.width ?? 0, canvas.width, canvas.height);
}

export interface OcrResult {
  lines: DocLine[];
  /** mean OCR confidence, 0-100 (OCRia rates misreads as high as correct text: informational only) */
  confidence: number;
  pages: number;
  /**
   * The scan is blurry (photo, upscaled low-res scan) or a small image: show
   * the low-quality warning. Measured from pixels, not from OCR confidence.
   */
  lowQuality: boolean;
  /** pages left unread because the time budget ran out (slow browsers) */
  pagesSkipped: number;
  /** recognized words and the rendered page images, kept for review snippets */
  pageWords: OcrPage[];
  images: HTMLCanvasElement[];
}

function finish(pages: OcrPage[], images: HTMLCanvasElement[], lowQuality: boolean, pagesSkipped = 0): OcrResult {
  const confidence = pages.length > 0 ? pages.reduce((n, p) => n + ocrPageConfidence(p), 0) / pages.length : 0;
  return { lines: linesFromItems(pages.map((p) => pageItemsFromOcr(p))), confidence, pages: pages.length, lowQuality, pagesSkipped, pageWords: pages, images };
}

const CROP_PAD_X = 8; // px of scan left and right of the text
// none above or below: OCRia's line boxes already cover the letters, and any
// vertical margin pulls in the edges of the neighbouring lines
const CROP_PAD_Y = 0;
const CROP_MAX_W = 520; // px; the review column is narrower, so this stays sharp

/** Field values the review screen can show a scanned snippet for, by field path. */
function sourceValues(p: CandidateProfile): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const name = `${p.basics.firstName} ${p.basics.lastName}`.trim();
  if (name) out["basics.firstName"] = out["basics.lastName"] = [name];
  out["basics.email"] = [p.basics.email];
  out["basics.phone"] = [p.basics.phone];
  p.work.forEach((w, i) => {
    out[`work[${i}].title`] = [w.title];
    out[`work[${i}].company`] = [w.company];
    out[`work[${i}].location`] = [w.location];
    // dates are normalized to YYYY-MM, so look for how the scan spelled them
    out[`work[${i}].start`] = dateSpellings(w.start);
    out[`work[${i}].end`] = dateSpellings(w.end);
  });
  p.education.forEach((e, i) => {
    out[`education[${i}].school`] = [e.school];
    out[`education[${i}].degree`] = [e.degree];
    out[`education[${i}].end`] = dateSpellings(e.end);
  });
  return out;
}

/**
 * Review snippets (experiment): for each field, cut the line of the scan its
 * value was read from out of the page image, as a small JPEG data URL. Lets
 * the user compare value and source at a glance; OCR confidence scores cannot
 * do that (they rate misreads as high as correct text). Stays on the device.
 */
export function cropSources(profile: CandidateProfile, ocr: OcrResult): { sources: Record<string, string>; scores: Record<string, number> } {
  const out: Record<string, string> = {};
  const scores: Record<string, number> = {};
  for (const [path, candidates] of Object.entries(sourceValues(profile))) {
    for (let p = 0; p < ocr.pageWords.length && !out[path]; p++) {
      const words = ocr.pageWords[p]!.words;
      const word = candidates.map((c) => findSourceWord(c, words)).find(Boolean);
      const image = ocr.images[p];
      if (!word || !image) continue;
      const x = Math.max(0, Math.floor(word.bbox.x0 - CROP_PAD_X)), y = Math.max(0, Math.floor(word.bbox.y0 - CROP_PAD_Y));
      const w = Math.min(image.width, Math.ceil(word.bbox.x1 + CROP_PAD_X)) - x, h = Math.min(image.height, Math.ceil(word.bbox.y1 + CROP_PAD_Y)) - y;
      if (w <= 0 || h <= 0) continue;
      const scale = Math.min(1, CROP_MAX_W / w);
      const crop = document.createElement("canvas");
      crop.width = Math.round(w * scale);
      crop.height = Math.round(h * scale);
      crop.getContext("2d")?.drawImage(image, x, y, w, h, 0, 0, crop.width, crop.height);
      out[path] = crop.toDataURL("image/jpeg", 0.8);
      scores[path] = Math.round(Math.max(0, Math.min(100, word.confidence)));
      break;
    }
  }
  return { sources: out, scores };
}

function blankCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** Straighten a tilted page (photos, crooked scans) before OCR and measure its blur; see shared/deskew.ts. */
function straight(canvas: HTMLCanvasElement): { page: HTMLCanvasElement; blurry: boolean } {
  const t0 = Date.now();
  const { canvas: page, angle, blur } = straighten(canvas, blankCanvas);
  if (page !== canvas) console.info(`OCR: straightened a ${angle} deg tilt in ${Date.now() - t0} ms`);
  return { page, blurry: blur < LOW_QUALITY_BLUR };
}

/** OCR the first pages of a PDF whose text layer is empty. */
export async function ocrPdf(data: ArrayBuffer): Promise<OcrResult> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(data.slice(0)) }).promise;
  try {
    const pages: OcrPage[] = [];
    const images: HTMLCanvasElement[] = [];
    let blurry = false;
    const wanted = Math.min(doc.numPages, MAX_OCR_PAGES);
    const start = Date.now();
    let slowest = 0;
    for (let p = 1; p <= wanted; p++) {
      if (p > 1 && Date.now() - start + slowest > OCR_BUDGET_MS) {
        console.info(`OCR: time budget reached, read ${p - 1} of ${wanted} pages`);
        return finish(pages, images, blurry, wanted - (p - 1));
      }
      const pageStart = Date.now();
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: OCR_SCALE });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const canvasContext = canvas.getContext("2d");
      if (!canvasContext) throw new Error("canvas unavailable for OCR");
      const t0 = Date.now();
      // an offscreen document is never painted, so requestAnimationFrame never
      // fires there and a display-intent render would wait forever; print
      // intent schedules with timers instead
      await page.render({ canvasContext, viewport, canvas, intent: "print" }).promise;
      console.info(`OCR: page ${p} rendered in ${Date.now() - t0} ms`);
      const { page: straightened, blurry: soft } = straight(canvas);
      blurry ||= soft;
      pages.push(await recognize(straightened));
      images.push(straightened);
      slowest = Math.max(slowest, Date.now() - pageStart);
    }
    return finish(pages, images, blurry);
  } finally {
    await doc.destroy();
  }
}

/** OCR a photographed or exported image of a resume (PNG/JPEG/WebP). */
export async function ocrImage(data: ArrayBuffer, mime: string): Promise<OcrResult> {
  const bitmap = await createImageBitmap(new Blob([data], { type: mime }));
  try {
    // a canvas copy: straightened if tilted, OCR'd, and kept for review
    // snippets (the bitmap is closed below)
    const canvas = blankCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    const { page, blurry } = straight(canvas);
    return finish([await recognize(page)], [page], blurry || bitmap.width < LOW_QUALITY_WIDTH);
  } finally {
    bitmap.close();
  }
}
