// Vendors the OCR models into public/ocria/ so OCR runs from the extension
// package with no runtime downloads (PLAN.md Part 9 s5a). The liteparse wasm
// runtime itself is bundled by Vite from @llamaindex/liteparse-wasm.
// Models come from the `lit models pull ocria-nano` cache when present, else
// from the Hugging Face repo; LICENSE ships with them (OCRia-nano-1 Model
// License, sections 4(b) and 7). Idempotent.
//
// tesseract.js (replaced 2026-11-28) is no longer shipped; it stays a dev
// dependency so evals/cvparse-ocr-eval.test.ts can compare engines.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// OCRia-nano-1 under public/ocria/: the Latin-only model set (LayoutNet off).
// sha256 pins: the five model files match the pins compiled into
// @llamaindex/liteparse-wasm 2.21.4 (its OcriaNano.fromUrl verification),
// fetched from the commit tag v1.0.0 points to (a tag can move, a commit cannot). Every file, cached or downloaded,
// is verified; a mismatch fails the build.
const OCRIA_REV = "11f092be242844361666e8bac97da168b0f4a299"; // tag v1.0.0
const OCRIA_FILES = {
  "det.onnx": "70ea641d74c4d7d3acb734002cc1507350d8350ad44aeedc6f8ac6017dbcff7a",
  "det.meta.json": "ada6b3c5de0800eb43fa81dbec714d47cd2a712a22952ef23cf38c805b27350e",
  "router.onnx": "daccb2e3ce3891b7cb95037ada3861e05fd288d7678d2a1e662d9483e04dd361",
  "rec_latin.onnx": "7ac8f6815b4b127f244c14f86c51f65224c82e022c1ee71f867f2be955be4da4",
  "rec_latin.charset.json": "d386eea5691a4f3d9e40f48a3979cf859caf626c3ec43214c7911a713e1f4ed0",
  LICENSE: "f1cee1fc810a9ba0553df347ca1238eb43efb4c9c87f590a8b17a06af6dcfd46",
};
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const ocriaDir = join(root, "public", "ocria");
mkdirSync(ocriaDir, { recursive: true });
const cache = join(homedir(), ".cache", "liteparse", "models", "ocria-nano");
for (const [f, want] of Object.entries(OCRIA_FILES)) {
  const out = join(ocriaDir, f);
  if (existsSync(out) && sha256(readFileSync(out)) === want) continue;
  let buf = existsSync(join(cache, f)) ? readFileSync(join(cache, f)) : undefined;
  if (!buf || sha256(buf) !== want) {
    const res = await fetch(`https://huggingface.co/llamaindex/OCRia-nano-1/resolve/${OCRIA_REV}/${f}`);
    if (!res.ok) throw new Error(`${f}: HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
  }
  if (sha256(buf) !== want) throw new Error(`${f}: sha256 mismatch, refusing to ship it`);
  writeFileSync(out, buf);
}
let ocriaTotal = 0;
for (const f of ["det.onnx", "router.onnx", "rec_latin.onnx"]) ocriaTotal += statSync(join(ocriaDir, f)).size;
console.log(`public/ocria total ${(ocriaTotal / 1e6).toFixed(1)} MB`);
