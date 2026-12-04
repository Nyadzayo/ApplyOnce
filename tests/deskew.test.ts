import { describe, expect, it } from "vitest";
import { estimateSkew } from "@shared/deskew";

/** White page with dark "text rows" that rise to the right by `deg`. */
function page(deg: number, w = 600, h = 800): Uint8Array {
  const gray = new Uint8Array(w * h).fill(235);
  const tan = Math.tan((deg * Math.PI) / 180);
  for (let row = 60; row < h - 60; row += 28) {
    for (let x = 40; x < w - 40; x++) {
      if (x % 9 === 0) continue; // gaps between "letters"
      for (let dy = 0; dy < 6; dy++) {
        const y = Math.round(row - x * tan) + dy;
        if (y >= 0 && y < h) gray[y * w + x] = 30;
      }
    }
  }
  return gray;
}

describe("estimateSkew", () => {
  it("finds the tilt of a crooked page", () => {
    expect(estimateSkew(page(2.5), 600, 800)).toBeCloseTo(2.5, 0);
    expect(estimateSkew(page(-1.7), 600, 800)).toBeCloseTo(-1.7, 0);
  });
  it("reports a straight page as straight", () => {
    expect(Math.abs(estimateSkew(page(0), 600, 800))).toBeLessThan(0.2);
  });
  it("returns 0 for a blank page", () => {
    expect(estimateSkew(new Uint8Array(600 * 800).fill(255), 600, 800)).toBe(0);
  });
});

describe("blurScore", () => {
  it("scores a sharp page well above a blurred copy of it", async () => {
    const { blurScore, LOW_QUALITY_BLUR } = await import("@shared/deskew");
    const w = 600, h = 800, sharp = page(0, w, h);
    // 3x3 box blur, a stand-in for a soft photo or an upscaled low-res scan
    const soft = new Uint8Array(w * h).fill(235);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += sharp[(y + dy) * w + x + dx]!;
      soft[y * w + x] = s / 9;
    }
    expect(blurScore(sharp, w, h)).toBeGreaterThan(LOW_QUALITY_BLUR);
    expect(blurScore(soft, w, h)).toBeLessThan(blurScore(sharp, w, h) / 2);
  });
});
