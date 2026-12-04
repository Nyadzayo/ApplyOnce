// The standard eval candidate: one profile, saved answers and documents
// shared by the form eval (eval.test.ts) and the golden drafter
// (golden-draft.test.ts), so a draft and the score agree on what can fill.

import { emptyProfile, type SavedAnswer } from "@shared/types";
import { normalizeLabel } from "@shared/normalize";

export function evalProfile() {
  const p = emptyProfile();
  p.basics = { firstName: "Ada", lastName: "Lovelace", email: "ada@example.com", phone: "+44 20 7946 0958", pronouns: "she/her" };
  p.location = { street: "221B Baker Street", city: "London", region: "Greater London", country: "United Kingdom", postalCode: "SW1A 1AA" };
  p.links = { linkedin: "https://linkedin.com/in/ada", github: "https://github.com/ada", portfolio: "https://ada.dev", website: "https://ada.dev" };
  p.work = [{ company: "Analytical Engines Ltd", title: "Staff Engineer", start: "2021-03", end: "", current: true, location: "London", description: "Compilers." }];
  p.education = [{ school: "University of London", degree: "BSc", field: "Mathematics", start: "2012-09", end: "2016-06", gpa: "3.9" }];
  p.skills = ["TypeScript", "Rust"];
  p.explicit = {
    workAuth: "Yes",
    requiresSponsorship: "No",
    salary: "$150,000",
    salaryMin: "$140,000",
    salaryMax: "$160,000",
    startDate: "2026-08-01",
    relocation: "Yes",
    remote: "Remote",
    noticePeriod: "1 month",
    gender: "Prefer not to say",
    race: "Decline to self-identify",
    hispanic: "No",
    veteran: "I am not a protected veteran",
    disability: "No, I do not have a disability",
  };
  return p;
}

export const savedAnswers: SavedAnswer[] = [
  {
    id: "sa1",
    questionText: "Why do you want to work here?",
    normalizedKey: normalizeLabel("Why do you want to work here?"),
    aliasKeys: [],
    answer: "Because I love building precise tools.",
    timesUsed: 3,
    lastUsedAt: 0,
    createdAt: 0,
  },
];

export const documents = [
  { id: "doc-r", role: "resume" as const, fileName: "ada-lovelace.pdf", mime: "application/pdf", size: 100_000, addedAt: 0 },
  { id: "doc-c", role: "coverLetter" as const, fileName: "cover.pdf", mime: "application/pdf", size: 50_000, addedAt: 0 },
];
