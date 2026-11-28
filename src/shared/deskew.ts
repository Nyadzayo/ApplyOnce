// Skew estimate for photographed / crooked scans (experiment exp/ocria-nano-ocr).
// The line model assumes horizontal text: on a page tilted 2.5 deg the right
// column sits higher than the left, dates attach to the wrong rows and tall
// tilted boxes read as big headings. Neither OCR engine reports the tilt
// (OCRia gives rotation 0), so estimate it from the pixels: project the dark
// pixels onto rows at candidate angles; at the true angle text rows line up
// and the projection is sharpest (largest sum of squares). Pure, so testable.

/**
 * Ink pixels: darker than the mean of their neighbourhood by a margin
 * (adaptive threshold via an integral image). A single global threshold fails
 * on photos: a lamp shadow or the table around the page would count as ink
 * and swamp the text rows.
 */
function inkPixels(gray: Uint8Array, w: number, h: number): { xs: Int32Array; ys: Int32Array } {
  const r = Math.max(4, Math.round(w / 50)); // window radius, ~16 px at 800 px wide
  const sat = new Float64Array((w + 1) * (h + 1)); // summed-area table
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x]!;
      sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1]! + row;
    }
  }
  const xs: number[] = [], ys: number[] = [];
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const sum = sat[y1 * (w + 1) + x1]! - sat[y0 * (w + 1) + x1]! - sat[y1 * (w + 1) + x0]! + sat[y0 * (w + 1) + x0]!;
      const mean = sum / ((x1 - x0) * (y1 - y0));
      if (gray[y * w + x]! < mean * 0.8) { xs.push(x); ys.push(y); }
    }
  }
  return { xs: Int32Array.from(xs), ys: Int32Array.from(ys) };
}

function sharpness(xs: Int32Array, ys: Int32Array, w: number, h: number, deg: number): number {
  const rad = (deg * Math.PI) / 180, sin = Math.sin(rad), cos = Math.cos(rad);
  const hist = new Float64Array(h + w + 2);
  for (let i = 0; i < xs.length; i++) hist[Math.round(ys[i]! * cos + xs[i]! * sin) + w + 1]!++;
  let score = 0;
  for (const n of hist) score += n * n;
  return score;
}

/**
 * Angle in degrees by which the text rises to the right (counter-clockwise
 * tilt). Rotate the image clockwise by this much to straighten it.
 * Searches +-maxDeg: coarse 0.5 deg steps, then 0.1 deg around the best.
 */
export function estimateSkew(gray: Uint8Array, w: number, h: number, maxDeg = 6): number {
  const { xs: X, ys: Y } = inkPixels(gray, w, h);
  if (X.length < 50) return 0; // blank page: nothing to measure
  let best = 0, bestScore = -1;
  const search = (from: number, to: number, step: number) => {
    for (let d = from; d <= to + 1e-9; d += step) {
      const s = sharpness(X, Y, w, h, d);
      if (s > bestScore) { bestScore = s; best = d; }
    }
  };
  search(-maxDeg, maxDeg, 0.5);
  const coarse = best;
  search(coarse - 0.5, coarse + 0.5, 0.1);
  return Math.round(best * 10) / 10;
}

/**
 * Sharpness of a grayscale image: variance of the Laplacian, sampled every
 * second pixel. Calibrated on the scan corpus and hard-scan set at <=800 px
 * wide: clean scans 1675-3553, mild blur 1015, phone photo 311, low-res scan
 * upscaled like a PDF render 624.
 */
export function blurScore(gray: Uint8Array, w: number, h: number): number {
  let n = 0, sum = 0, sumSq = 0;
  for (let y = 1; y < h - 1; y += 2) {
    for (let x = 1; x < w - 1; x += 2) {
      const i = y * w + x;
      const v = 4 * gray[i]! - gray[i - 1]! - gray[i + 1]! - gray[i - w]! - gray[i + w]!;
      n++; sum += v; sumSq += v * v;
    }
  }
  return n ? sumSq / n - (sum / n) ** 2 : 0;
}

/** Below this blur score the scan is soft enough to warn about (see blurScore). */
export const LOW_QUALITY_BLUR = 800;
/** Images narrower than this (~120 dpi for a letter/A4 page) get the warning too. */
export const LOW_QUALITY_WIDTH = 1000;

/** Below this the page counts as straight: rotating would only blur it. */
export const DESKEW_MIN_DEG = 0.3;
const MEASURE_WIDTH = 800; // px: plenty to find a tilt, and fast

/** The canvas subset both the browser and @napi-rs/canvas (Node evals) provide. */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(type: "2d"): CanvasRenderingContext2D | null;
}

/**
 * Straighten a page image before OCR: measure the tilt on a small grayscale
 * copy, then rotate the full image back (white corners). Returns the input
 * unchanged when it is already straight. `make` creates a blank canvas, so
 * the extension and the Node eval run the exact same code.
 */
export function straighten<C extends CanvasLike>(src: C, make: (w: number, h: number) => C): { canvas: C; angle: number; blur: number } {
  const scale = Math.min(1, MEASURE_WIDTH / src.width);
  const w = Math.max(1, Math.round(src.width * scale)), h = Math.max(1, Math.round(src.height * scale));
  const small = make(w, h).getContext("2d");
  if (!small) return { canvas: src, angle: 0, blur: Infinity };
  small.drawImage(src as unknown as CanvasImageSource, 0, 0, w, h);
  const rgba = small.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = (rgba[i * 4]! * 299 + rgba[i * 4 + 1]! * 587 + rgba[i * 4 + 2]! * 114) / 1000;
  const angle = estimateSkew(gray, w, h);
  const blur = blurScore(gray, w, h);
  if (Math.abs(angle) < DESKEW_MIN_DEG) return { canvas: src, angle, blur };
  const out = make(src.width, src.height);
  const ctx = out.getContext("2d");
  if (!ctx) return { canvas: src, angle: 0, blur };
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((angle * Math.PI) / 180); // canvas y points down: positive = clockwise
  ctx.drawImage(src as unknown as CanvasImageSource, -src.width / 2, -src.height / 2);
  return { canvas: out, angle, blur };
}
