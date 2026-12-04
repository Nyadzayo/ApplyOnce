# Real application forms

Captured from public job postings (`SOURCES.json`; `../real-heldout/` is a
second set from other companies) (no account needed) by
`npm run capture:forms`, which reads `SOURCES.json`. Scripts, styles and images
are stripped, hidden inputs are emptied (they carry session tokens) and query
strings are dropped from `meta.json`. Postings expire, so the captures are the
record; recapture only to add pages.

## Reviewing a page (about 15 minutes)

1. Open `golden.draft.json` (written by `npm run golden:draft`). Each field has
   the question `label`, what ApplyOnce did (`draft`) and a `canonical` key.
2. For every field:
   - `"<key>"`: ApplyOnce filled it with this key. Keep it if that's right,
     otherwise change it to the right key or `"none"`.
   - `"?"`: ApplyOnce didn't fill it. Set the key a profile answers it with
     (see `src/shared/canonical-fields.ts`), or `"none"` when nothing in a
     profile answers it: custom questions, consent boxes, honeypots, page tabs.
   - Not sure what a field is? Open the posting from `meta.json` `source`.
3. Set `"reviewed": true` and save as `golden.json`. Or record decisions in
   `REVIEW.json` (overrides keyed by the start of a field's label: the key a
   person would give it) and run
   `npm run golden:review -- fixtures/real fixtures/real/REVIEW.json`, which
   turns every draft into a golden: unfilled fields become `"none"`, filled
   fields keep their key, overrides win. Re-run it after redrafting.
4. `npx vitest run evals/real-forms-eval.test.ts` scores this set and
   `../real-heldout/` (pages kept out of fixing, so their score is the honest
   one; don't tune code against them, add new pages instead), with the platform
   rules on and off ("generic only" is how ApplyOnce does on a site it has
   never seen).

Pages behind a login (Workday, iCIMS) or bot protection (SmartRecruiters)
can't be captured automatically: save them with the SingleFile extension into
`<platform>-<company>/page.html`, write `meta.json` by hand, then run
`npm run golden:draft`.
