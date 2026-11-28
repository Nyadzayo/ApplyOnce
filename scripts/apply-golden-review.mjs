// Apply a first-pass review to golden.draft.json files: unfilled fields
// become "none" and filled ones keep their key, unless the field's label
// starts with one of the overrides below (the key a person would give it).
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
const [, , root, reviewFile] = process.argv;
const { note, overrides } = JSON.parse(readFileSync(reviewFile, "utf8"));
for (const page of readdirSync(root)) {
  const f = `${root}/${page}/golden.draft.json`;
  if (!existsSync(f)) continue;
  const g = JSON.parse(readFileSync(f, "utf8"));
  const rules = overrides[page] ?? {};
  const used = new Set();
  g.fields = g.fields.map((x) => {
    const hit = Object.keys(rules).find((p) => x.label.toLowerCase().startsWith(p.toLowerCase()));
    if (hit) used.add(hit);
    return { ...x, canonical: hit ? rules[hit] : x.canonical === "?" ? "none" : x.canonical };
  });
  for (const r of Object.keys(rules)) if (!used.has(r)) console.error(`${page}: override "${r}" matched no field`);
  g.reviewed = true;
  g.reviewedBy = note;
  writeFileSync(`${root}/${page}/golden.json`, JSON.stringify(g, null, 2) + "\n");
}
