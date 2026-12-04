import type { PageItems, TextItem } from "./doclines";

// OCR words -> positioned text items (PLAN.md Part 9 section 5a, scanned
// input). Tesseract reports words in image coordinates (origin top-left);
// the line model expects PDF-style coordinates (origin bottom-left, y at the
// baseline), so a scanned page flows through the same reconstruction as a
// text-layer page. Low-confidence words are dropped: a wrong word in a name
// or company costs more than a missing one (rule 3).

export interface OcrWord {
  text: string;
  /** 0-100 */
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  baseline?: { x0: number; y0: number; x1: number; y1: number };
}

export interface OcrPage {
  width: number;
  height: number;
  words: OcrWord[];
}

/** Words below this confidence are noise (Tesseract scale, 0-100). */
export const OCR_MIN_WORD_CONFIDENCE = 35;

export function pageItemsFromOcr(page: OcrPage, minConfidence = OCR_MIN_WORD_CONFIDENCE): PageItems {
  const items: TextItem[] = [];
  for (const w of page.words) {
    const text = w.text.trim();
    if (!text || w.confidence < minConfidence) continue;
    const baselineY = w.baseline ? (w.baseline.y0 + w.baseline.y1) / 2 : w.bbox.y1;
    items.push({
      str: text,
      x: w.bbox.x0,
      y: page.height - baselineY,
      w: w.bbox.x1 - w.bbox.x0,
      size: Math.max(4, w.bbox.y1 - w.bbox.y0),
      bold: false,
      italic: false,
    });
  }
  return { width: page.width, height: page.height, items, links: [] };
}

/** A text item as LiteParse (OCRia-nano-1) reports it: PDF points, top-left origin, confidence 0-1. */
export interface LiteParseOcrItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence?: number;
}

/**
 * EXPERIMENT (exp/ocria-nano-ocr): LiteParse OCR items -> OcrPage. Uses the
 * phrase-level items, not LiteParse's word boxes: word x positions inside an
 * item look estimated (near-equal widths), and the line model reads spaces and
 * cells from gaps, so word boxes scored 0.903 / 0.813 on the scan corpus vs
 * 1.000 / 0.988 for items.
 */
export function ocrPageFromLiteParse(items: LiteParseOcrItem[], pageWidthPt: number, width: number, height: number): OcrPage {
  const scale = pageWidthPt > 0 ? width / pageWidthPt : 1; // points -> image pixels
  const words: OcrWord[] = items.map((it) => ({
    text: it.text,
    confidence: (it.confidence ?? 0) * 100, // Tesseract's 0-100 scale
    bbox: { x0: it.x * scale, y0: it.y * scale, x1: (it.x + it.width) * scale, y1: (it.y + it.height) * scale },
  }));
  return { width, height, words };
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Where on the scan a field value came from, for the review screen's source
 * snippet. OCRia items are phrases: take the shortest one containing the
 * value. Tesseract items are single words: span from the item holding the
 * value's first word to one on the same line holding its last word.
 */
export function findSourceWord(value: string, words: OcrWord[]): OcrWord | undefined {
  const v = norm(value);
  if (v.length < 2) return undefined;
  const whole = words.filter((w) => norm(w.text).includes(v)).sort((a, b) => a.text.length - b.text.length)[0];
  if (whole) return whole;
  const tokens = v.split(" ");
  if (tokens.length < 2) return undefined;
  const first = tokens[0]!, last = tokens[tokens.length - 1]!;
  for (const a of words.filter((w) => norm(w.text).includes(first))) {
    const b = words.find((w) =>
      w !== a && norm(w.text).includes(last) && w.bbox.x0 >= a.bbox.x0 &&
      w.bbox.y0 < a.bbox.y1 && w.bbox.y1 > a.bbox.y0); // same line: vertical overlap
    if (b) {
      return {
        text: value,
        confidence: Math.min(a.confidence, b.confidence),
        bbox: { x0: a.bbox.x0, y0: Math.min(a.bbox.y0, b.bbox.y0), x1: b.bbox.x1, y1: Math.max(a.bbox.y1, b.bbox.y1) },
      };
    }
  }
  return undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTHS_LONG = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * Ways a resume may print a normalized "YYYY-MM" date, most specific first,
 * so its review snippet can be found on the scan. A bare year comes last and
 * only for January, which is what a year-only date ("2012 - 2016") becomes.
 */
export function dateSpellings(ym: string): string[] {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return [];
  const [, year, mm] = m as unknown as [string, string, string];
  const i = Number(mm) - 1;
  if (i < 0 || i > 11) return [];
  const out = [`${mm}/${year}`, `${i + 1}/${year}`, `${MONTHS_LONG[i]} ${year}`, `${MONTHS[i]} ${year}`, `${MONTHS[i]}. ${year}`, `${mm}.${year}`, ym];
  if (i === 8) out.push(`sept ${year}`);
  if (i === 0) out.push(year);
  return out;
}

/** Mean word confidence of a page, 0-100 (0 when empty). */
export function ocrPageConfidence(page: OcrPage): number {
  const words = page.words.filter((w) => w.text.trim());
  if (words.length === 0) return 0;
  return words.reduce((n, w) => n + w.confidence, 0) / words.length;
}
