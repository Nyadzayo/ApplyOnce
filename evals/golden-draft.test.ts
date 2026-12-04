// @vitest-environment jsdom
//
// Drafts the answer key for each captured real form (fixtures/real/<page>/)
// that has none yet: npm run golden:draft. Lists every control on the page
// (independently of the scanner), records what ApplyOnce would put in it, and
// writes golden.draft.json. A person then checks every field, fixes the
// canonical keys, sets "reviewed": true and renames it golden.json. Only
// reviewed goldens are scored (eval.test.ts); a draft scores itself 100%.
//
// canonical values in a draft:
//   "<key>"  ApplyOnce filled it with this key: confirm or correct
//   "?"      ApplyOnce did not fill it (or never saw it): set the key, or
//            "none" when nothing in a profile answers it (custom questions,
//            consent boxes): those must never be filled

import { describe, expect, it } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scanDocument } from "../src/content/scan/scanner";
import { mapFields } from "@shared/mapper";
import { detectAts } from "@shared/ats";
import { documents, evalProfile, savedAnswers } from "./eval-candidate";
import { REAL_DIR, loadPage, rawControls, readMeta, realFixtures, uniqueSelector, type RealGolden } from "./real-pages";

const RUN = process.env.APPLYONCE_DRAFT_GOLDEN === "1";
const OVERWRITE = process.env.APPLYONCE_DRAFT_OVERWRITE === "1";

describe.skipIf(!RUN)("draft goldens for captured real forms", () => {
  it("writes golden.draft.json beside each page without a golden", () => {
    const rows: Record<string, string | number>[] = [];
    for (const name of realFixtures()) {
      const dir = join(REAL_DIR, name);
      if (existsSync(join(dir, "golden.json")) && !OVERWRITE) continue;
      const meta = readMeta(name);
      const doc = loadPage(name);
      const ats = detectAts(meta.url);
      const { signals, registry } = scanDocument(doc, { ats, framePath: "top", assumeLayout: true });
      const decisions = new Map(
        mapFields(signals, { ats, profile: evalProfile(), savedAnswers, documents, dateFormatHint: "MM/DD/YYYY" }).map((d) => [d.ref, d]),
      );
      const signalFor = (el: Element) =>
        signals.find((s) => {
          if (registry.get(s.ref) === el) return true;
          const root = el.getRootNode() as ParentNode;
          return s.memberSelectors?.some((ms) => {
            try {
              return root.querySelector(ms) === el;
            } catch {
              return false;
            }
          });
        });

      const golden: RealGolden = { url: meta.url, platform: meta.platform, reviewed: false, fields: [] };
      let missed = 0, filled = 0, unsure = 0;
      for (const el of rawControls(doc)) {
        const sig = signalFor(el);
        const d = sig ? decisions.get(sig.ref) : undefined;
        const isFill = d?.action === "fill" || d?.action === "fill-amber";
        if (!sig) missed++;
        else if (isFill) filled++;
        else unsure++;
        golden.fields.push({
          selector: uniqueSelector(el),
          canonical: isFill && d?.canonical ? d.canonical : "?",
          kind: sig?.kind ?? el.tagName.toLowerCase(),
          label: (sig?.label ?? el.getAttribute("aria-label") ?? el.getAttribute("name") ?? "").slice(0, 160),
          ...(sig?.required ? { required: true } : {}),
          draft: !sig
            ? "scanner missed this control"
            : `${d?.action ?? "none"}${d?.canonical ? ` as ${d.canonical}` : ""}${d?.value ? ` = "${d.value.slice(0, 40)}"` : ""}`,
        });
      }
      writeFileSync(join(dir, "golden.draft.json"), JSON.stringify(golden, null, 2) + "\n");
      rows.push({ page: name, ats, controls: golden.fields.length, "scanner saw": golden.fields.length - missed, filled, "left for review": unsure, missed });
    }
    console.table(rows);
    expect(rows.length).toBeGreaterThanOrEqual(0);
  });
});
