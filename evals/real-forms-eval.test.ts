// @vitest-environment jsdom
//
// Scores ApplyOnce on captured real application forms (fixtures/real/, see
// scripts/capture-forms.mjs and golden-draft.test.ts). Only goldens a person
// has reviewed ("reviewed": true in golden.json) count; drafts are listed as
// pending. Every page is scored twice:
//   with adapter  - as shipped: platform rules for Greenhouse/Lever/Ashby
//   generic only  - platform rules off, as on a site ApplyOnce has never seen;
//                   this is the number that says whether it works on any form
// Metrics, per field in the golden:
//   detection  the scanner found the control
//   precision  of the fields ApplyOnce filled, the share filled with the right
//              key (filling a "none" field is a wrong fill)
//   coverage   of the fields the eval candidate has an answer for, the share
//              filled correctly: the work it saves (a field asking for
//              something the candidate never set, like "How did you hear
//              about us?", isn't held against it)
// No gates yet: they go in once enough pages are reviewed to be meaningful.

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scanDocument } from "../src/content/scan/scanner";
import { mapFields } from "@shared/mapper";
import { detectAts } from "@shared/ats";
import type { AtsId } from "@shared/types";
import { documents, evalProfile, savedAnswers } from "./eval-candidate";
import { resolveProfileValue } from "@shared/profile-values";
import type { CanonicalKey } from "@shared/canonical-fields";
import { REAL_SETS, loadPage, readMeta, realFixtures, type RealGolden } from "./real-pages";
import { basename } from "node:path";

interface Score {
  fields: number;
  answerable: number;
  detected: number;
  filled: number;
  correct: number;
  /** correct fills among the answerable fields */
  covered: number;
  mistakes: string[];
}

const PROFILE = evalProfile();
function canAnswer(key: string): boolean {
  if (key === "none") return false;
  if (key === "attachments.resume") return documents.some((d) => d.role === "resume");
  if (key === "attachments.coverLetter") return documents.some((d) => d.role === "coverLetter");
  try {
    return resolveProfileValue(key as CanonicalKey, PROFILE) !== null;
  } catch {
    return false;
  }
}

function valueOf(key: string): string | undefined {
  try {
    return resolveProfileValue(key as CanonicalKey, PROFILE)?.text;
  } catch {
    return undefined;
  }
}

function score(dir: string, name: string, golden: RealGolden, ats: AtsId): Score {
  const doc = loadPage(name, dir);
  const { signals, registry } = scanDocument(doc, { ats, framePath: "top", assumeLayout: true });
  const decisions = new Map(
    mapFields(signals, { ats, profile: evalProfile(), savedAnswers, documents, dateFormatHint: "MM/DD/YYYY" }).map((d) => [d.ref, d]),
  );
  const find = (selector: string) => {
    let el: Element | null = null;
    try {
      el = doc.querySelector(selector);
    } catch {
      return undefined;
    }
    if (!el) return undefined;
    const same = (ms: string) => {
      try {
        return doc.querySelector(ms) === el;
      } catch {
        return false;
      }
    };
    return signals.find((s) => registry.get(s.ref) === el || s.memberSelectors?.some(same));
  };
  const s: Score = { fields: 0, answerable: 0, detected: 0, filled: 0, correct: 0, covered: 0, mistakes: [] };
  for (const g of golden.fields) {
    if (g.canonical === "?") throw new Error(`${name}: ${g.selector} is still "?" in a reviewed golden`);
    s.fields++;
    if (canAnswer(g.canonical)) s.answerable++;
    const sig = find(g.selector);
    if (!sig) {
      s.mistakes.push(`MISSED ${g.selector} (${g.label})`);
      continue;
    }
    s.detected++;
    const d = decisions.get(sig.ref);
    if (d?.action !== "fill" && d?.action !== "fill-amber") continue;
    s.filled++;
    // right key, or a sibling key that puts the same answer in the box
    // ("Other website" as links.other or links.website: the same URL)
    const sameAnswer = !!d.value && valueOf(g.canonical) === d.value;
    if (d.canonical === g.canonical || sameAnswer) {
      s.correct++;
      if (canAnswer(g.canonical)) s.covered++;
    }
    else s.mistakes.push(`WRONG ${g.selector} "${g.label.slice(0, 50)}": filled ${d.canonical} = "${(d.value ?? "").slice(0, 30)}", wanted ${g.canonical}`);
  }
  return s;
}

const pct = (a: number, b: number) => (b > 0 ? (a / b).toFixed(3) : "-");

// Gates, per set. Precision is the promise ("never put a wrong answer in a
// box"); coverage and detection ratchet upward only. Measured 2026-11-28:
// tuned set 1.000 / 0.994 / 1.000, held-out set 1.000 / 0.966 / 1.000
// (held-out before any fix for it: precision 0.976, coverage 0.947).
const GATES = { precision: 0.98, coverage: 0.94, detection: 0.98 };

describe.each(REAL_SETS.map((dir) => [basename(dir), dir]))("real forms eval: %s", (_set, dir) => {
  const reviewed: { name: string; golden: RealGolden; ats: AtsId }[] = [];
  const pending: string[] = [];
  for (const name of realFixtures(dir)) {
    const file = join(dir, name, "golden.json");
    const golden = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as RealGolden) : null;
    if (golden?.reviewed) reviewed.push({ name, golden, ats: detectAts(readMeta(name, dir).url) });
    else pending.push(name);
  }
  const totals = { adapter: [] as Score[], generic: [] as Score[] };
  const sum = (list: Score[], k: keyof Omit<Score, "mistakes">) => list.reduce((n, x) => n + x[k], 0);

  it("prints the report: per page, with adapter vs generic only", () => {
    if (pending.length) console.log(`real forms awaiting review (golden.draft.json -> golden.json): ${pending.join(", ")}`);
    const rows = [];
    for (const r of reviewed) {
      const a = score(dir, r.name, r.golden, r.ats);
      const g = r.ats === "generic" ? a : score(dir, r.name, r.golden, "generic");
      totals.adapter.push(a);
      totals.generic.push(g);
      rows.push({
        page: r.name,
        platform: r.golden.platform,
        fields: a.fields,
        detection: pct(a.detected, a.fields),
        precision: pct(a.correct, a.filled),
        coverage: pct(a.covered, a.answerable),
        "generic precision": pct(g.correct, g.filled),
        "generic coverage": pct(g.covered, g.answerable),
      });
      for (const m of a.mistakes) console.log(`  [${r.name}] ${m}`);
      if (g !== a) for (const m of g.mistakes.filter((x) => !a.mistakes.includes(x))) console.log(`  [${r.name}] generic only: ${m}`);
    }
    if (rows.length) {
      console.table(rows);
      for (const [mode, list] of Object.entries(totals)) {
        console.log(
          `${mode.padEnd(8)} ALL: detection ${pct(sum(list, "detected"), sum(list, "fields"))}  precision ${pct(sum(list, "correct"), sum(list, "filled"))}  coverage ${pct(sum(list, "covered"), sum(list, "answerable"))}  (${list.length} pages)`,
        );
      }
    }
    expect(reviewed.length + pending.length).toBeGreaterThan(0);
    // scans every captured page under jsdom: 3.5–5.2 s measured on one
    // machine, so vitest's 5 s default made it flaky (same budget as the
    // other corpus evals)
  }, 120000);

  for (const mode of ["adapter", "generic"] as const) {
    it(`gates (${mode}): precision >= ${GATES.precision}, coverage >= ${GATES.coverage}, detection >= ${GATES.detection}`, () => {
      const list = totals[mode];
      if (list.length === 0) return;
      expect(sum(list, "correct") / sum(list, "filled")).toBeGreaterThanOrEqual(GATES.precision);
      expect(sum(list, "covered") / sum(list, "answerable")).toBeGreaterThanOrEqual(GATES.coverage);
      expect(sum(list, "detected") / sum(list, "fields")).toBeGreaterThanOrEqual(GATES.detection);
    });
  }
});
