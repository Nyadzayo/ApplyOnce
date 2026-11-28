import { describe, expect, it } from "vitest";
import { fieldIssues } from "@shared/field-checks";
import { dateSpellings, findSourceWord } from "@shared/ocr-items";
import { emptyProfile, type CandidateProfile } from "@shared/types";

const NOW = new Date(2026, 10, 28); // 2026-11

function profile(patch: (p: CandidateProfile) => void): CandidateProfile {
  const p = emptyProfile();
  patch(p);
  return p;
}

const work = { company: "", title: "", start: "", end: "", current: false, location: "", description: "" };

describe("fieldIssues", () => {
  it("passes a clean profile", () => {
    const p = profile((p) => {
      p.basics.firstName = "Sofía";
      p.basics.lastName = "Álvarez-Ruiz";
      p.basics.email = "sofia.alvarez@gmail.com";
      p.basics.phone = "+34 612 345 678";
      p.work.push({ ...work, title: "Recruiter", company: "Amazon Spain", start: "2020-09" });
    });
    expect(fieldIssues(p, NOW)).toEqual({});
  });

  it("flags OCR-shaped mistakes", () => {
    const p = profile((p) => {
      p.basics.firstName = "Amazon Spain 2";
      p.basics.email = "priya.r@outiook";
      p.basics.phone = "434612345 678 99 123"; // 17 digits
      p.work.push({ ...work, title: "Senior PM «", company: "Micr0soft", start: "2027-01", end: "2026-02" });
    });
    expect(Object.keys(fieldIssues(p, NOW)).sort()).toEqual([
      "basics.email", "basics.firstName", "basics.phone",
      "work[0].company", "work[0].end", "work[0].start", "work[0].title",
    ]);
  });

  it("flags bad date formats and never flags empty values", () => {
    const p = profile((p) => {
      p.work.push({ ...work, start: "03/2021" });
      p.work.push({ ...work });
    });
    expect(fieldIssues(p, NOW)).toEqual({ "work[0].start": "Use YYYY-MM, e.g. 2021-03" });
  });

  it("does not flag real names with digits in words that are not 0/1 misreads", () => {
    const p = profile((p) => { p.work.push({ ...work, company: "3M", title: "Web3 Engineer" }); });
    expect(fieldIssues(p, NOW)).toEqual({});
  });
});

describe("findSourceWord", () => {
  const words = [
    { text: "El Celler Restaurant, Giröna, Spain", confidence: 98, bbox: { x0: 0, y0: 0, x1: 10, y1: 2 } },
    { text: "Sommelier", confidence: 99, bbox: { x0: 0, y0: 3, x1: 4, y1: 5 } },
    { text: "Sommelier and wine buyer", confidence: 99, bbox: { x0: 0, y0: 6, x1: 9, y1: 8 } },
  ];
  it("prefers the shortest item that contains the value", () => {
    expect(findSourceWord("sommelier", words)?.text).toBe("Sommelier");
    expect(findSourceWord("El Celler Restaurant", words)?.text).toBe("El Celler Restaurant, Giröna, Spain");
  });
  it("returns nothing for short or missing values", () => {
    expect(findSourceWord("E", words)).toBeUndefined();
    expect(findSourceWord("Deloitte", words)).toBeUndefined();
  });
});

describe("dateSpellings", () => {
  it("lists the ways a resume prints a month", () => {
    expect(dateSpellings("2020-09")).toEqual(expect.arrayContaining(["09/2020", "sep 2020", "september 2020", "sept 2020"]));
  });
  it("adds the bare year only for January (year-only dates)", () => {
    expect(dateSpellings("2016-01")).toContain("2016");
    expect(dateSpellings("2016-05")).not.toContain("2016");
  });
  it("finds the scanned date line", () => {
    const words = [
      { text: "Sommelier", confidence: 99, bbox: { x0: 0, y0: 0, x1: 4, y1: 2 } },
      { text: "05/2016 – 08/2020", confidence: 95, bbox: { x0: 0, y0: 3, x1: 8, y1: 5 } },
    ];
    const hit = dateSpellings("2016-05").map((c) => findSourceWord(c, words)).find(Boolean);
    expect(hit?.text).toBe("05/2016 – 08/2020");
  });
  it("ignores empty and malformed values", () => {
    expect(dateSpellings("")).toEqual([]);
    expect(dateSpellings("2016-13")).toEqual([]);
  });
});
