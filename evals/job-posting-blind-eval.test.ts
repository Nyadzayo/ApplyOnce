import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { detectAts } from "@shared/ats";
import { parseJobPageTitle } from "@shared/page-context";
import { extractJobPosting } from "../src/content/extract/job-posting";
import { loadPage, readMeta } from "./real-pages";

// BLIND measurement of job posting extraction (report only, no gate).
// fixtures/real-blind/job-golden.json was committed before these pages were
// captured or the extractor ever ran on them: roles come from each ATS's
// public API, company names were fixed at selection time. Do not tune the
// extractor against this set; capture a fresh one instead.
//
// Scoring rule, fixed before the first run: exact match after lowercasing,
// whitespace/punctuation folding and HTML-entity decoding; company names
// also ignore the suffixes inc/llc/ltd/corp/corporation/technologies/labs/
// systems/group. Pages whose capture failed have no page.html and are listed.

const DIR = join(__dirname, "..", "fixtures", "real-blind");
type Golden = Record<string, { role: string; company: string } | string>;
const golden = JSON.parse(readFileSync(join(DIR, "job-golden.json"), "utf8")) as Golden;

const fold = (s: string) =>
  s.replace(/&amp;/g, "&").toLowerCase().replace(/[‐-―]/g, "-").replace(/[^\p{L}\p{N}&+]+/gu, " ").trim();
const SUFFIX = /\b(inc|llc|ltd|corp|corporation|technologies|labs|systems|group)\b/g;
const foldCo = (s: string) => fold(s).replace(SUFFIX, "").replace(/\s+/g, " ").trim();

interface Tally { right: number; wrong: number; missed: number; notes: string[] }
const t = (): Tally => ({ right: 0, wrong: 0, missed: 0, notes: [] });
function score(x: Tally, slug: string, want: string, got: string | undefined, f: (s: string) => string) {
  if (!got) { x.missed++; x.notes.push(`${slug}: missed (want "${want}")`); }
  else if (f(got) === f(want)) x.right++;
  else { x.wrong++; x.notes.push(`${slug}: "${got}" vs "${want}"`); }
}
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");
const line = (name: string, x: Tally) => {
  const n = x.right + x.wrong + x.missed;
  return `${name.padEnd(20)} correct ${pct(x.right, n)} (${x.right}/${n})  wrong ${x.wrong}  missed ${x.missed}  precision ${pct(x.right, x.right + x.wrong)}`;
};

describe("job posting extraction: BLIND real pages", () => {
  it("prints the report", () => {
    const old = { role: t(), company: t() }, now = { role: t(), company: t() };
    const failed: string[] = [];
    for (const [key, want] of Object.entries(golden)) {
      if (typeof want === "string") continue;
      const slug = key.split("/")[1]!;
      if (!existsSync(join(DIR, slug, "page.html"))) { failed.push(slug); continue; }
      const doc = loadPage(slug, DIR);
      const { url } = readMeta(slug, DIR);
      const ats = detectAts(url);
      const before = parseJobPageTitle(doc.title, ats);
      score(old.role, slug, want.role, before.role, fold);
      score(old.company, slug, want.company, before.company, foldCo);
      const job = extractJobPosting(doc, url, ats);
      score(now.role, slug, want.role, job.role, fold);
      score(now.company, slug, want.company, job.company, foldCo);
    }
    console.log([
      `capture failed (not scored): ${failed.join(", ") || "none"}`,
      line("title-only role", old.role), line("title-only company", old.company),
      line("phase1 role", now.role), line("phase1 company", now.company),
      ...now.role.notes.map((n) => `  role     ${n}`),
      ...now.company.notes.map((n) => `  company  ${n}`),
    ].join("\n"));
  });
});
