import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectAts } from "@shared/ats";
import { parseJobPageTitle } from "@shared/page-context";
import { extractJobPosting } from "../src/content/extract/job-posting";
import { loadPage, readMeta } from "./real-pages";

// Role/company extraction on the 30 captured real pages, against the
// hand-verified golden (fixtures/job-posting-golden.json). Scores the v0.3
// title-only parser alongside the Phase 1 extractor so a regression in either
// direction is visible. A golden null means the page doesn't state it: any
// answer there is skipped, not scored.
//
// Captures strip <script>, so JSON-LD is covered by tests/job-posting.test.ts.

type Golden = Record<string, { role: string | null; company: string | null } | string>;
const golden = JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "job-posting-golden.json"), "utf8")) as Golden;

const norm = (s: string | undefined | null) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

interface Score { right: number; wrong: number; missed: number; misses: string[] }
const blank = (): Score => ({ right: 0, wrong: 0, missed: 0, misses: [] });
function score(s: Score, slug: string, expected: string | null, got: string | undefined): void {
  if (expected === null) return;
  if (!got) {
    s.missed++;
    s.misses.push(`${slug}: missed (want "${expected}")`);
  } else if (norm(got) === norm(expected)) s.right++;
  else {
    s.wrong++;
    s.misses.push(`${slug}: "${got}" ≠ "${expected}"`);
  }
}
const precision = (s: Score) => (s.right + s.wrong === 0 ? 1 : s.right / (s.right + s.wrong));
const recall = (s: Score) => s.right / Math.max(1, s.right + s.wrong + s.missed);

describe("job posting extraction: real pages", () => {
  const base = { role: blank(), company: blank() };
  const next = { role: blank(), company: blank() };

  for (const [key, want] of Object.entries(golden)) {
    if (typeof want === "string") continue; // _doc
    const [set, slug] = key.split("/") as [string, string];
    const dir = join(__dirname, "..", "fixtures", set);
    const doc = loadPage(slug, dir);
    const { url } = readMeta(slug, dir);
    const ats = detectAts(url);

    const old = parseJobPageTitle(doc.title, ats);
    score(base.role, key, want.role, old.role);
    score(base.company, key, want.company, old.company);

    const job = extractJobPosting(doc, url, ats);
    score(next.role, key, want.role, job.role);
    score(next.company, key, want.company, job.company);
  }

  it("prints the report", () => {
    const line = (name: string, s: Score) =>
      `${name.padEnd(18)} precision ${precision(s).toFixed(3)}  recall ${recall(s).toFixed(3)}  (${s.right} right, ${s.wrong} wrong, ${s.missed} missed)`;
    console.log(
      [
        line("v0.3 title role", base.role),
        line("v0.3 title company", base.company),
        line("phase1 role", next.role),
        line("phase1 company", next.company),
        ...next.role.misses.map((m) => `  role    ${m}`),
        ...next.company.misses.map((m) => `  company ${m}`),
      ].join("\n"),
    );
  });

  it("precision gate: ≥ 0.98 on role and company (CLAUDE.md launch gate)", () => {
    expect(precision(next.role)).toBeGreaterThanOrEqual(0.98);
    expect(precision(next.company)).toBeGreaterThanOrEqual(0.98);
  });

  it("never worse than the v0.3 title parser", () => {
    expect(recall(next.role)).toBeGreaterThanOrEqual(recall(base.role));
    expect(recall(next.company)).toBeGreaterThanOrEqual(recall(base.company));
    expect(precision(next.role)).toBeGreaterThanOrEqual(precision(base.role));
    expect(precision(next.company)).toBeGreaterThanOrEqual(precision(base.company));
  });
});
