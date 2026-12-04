// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entryKeys, entryPresent, findRepeaters, runRepeaters } from "../src/content/fill/repeaters";
import { mapFields } from "@shared/mapper";
import { emptyProfile, type CandidateProfile, type FieldSignal } from "@shared/types";
import type { Msg } from "@shared/messages";

// SmartRecruiters-style section: <spl-typography-title> (h3 in shadow, slotted
// text) + <spl-button aria-label="Add … entry"> (real <button> in shadow).
// "Add" opens an editor with Save; Save turns it into a text card.
function title(text: string): HTMLElement {
  const t = document.createElement("spl-typography-title");
  t.attachShadow({ mode: "open" }).innerHTML = "<h3><slot></slot></h3>";
  t.textContent = text;
  return t;
}
function splButton(label: string, text: string, onClick: () => void): HTMLElement {
  const b = document.createElement("spl-button");
  b.setAttribute("aria-label", label);
  b.attachShadow({ mode: "open" }).innerHTML = `<button type="button"><slot></slot></button>`;
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}
let editorSeq = 0;
function srSection(kind: "Experience" | "Education", opts: { requiredFrom?: boolean } = {}): HTMLElement {
  const sec = document.createElement("div");
  sec.className = "form-section";
  const list = document.createElement("div");
  const isWork = kind === "Experience";
  const add = splButton(`Add ${kind.toLowerCase()} entry`, "Add", () => {
    const n = ++editorSeq;
    const ed = document.createElement("form-editor");
    const [a, b] = isWork ? ["Title", "Company"] : ["School", "Degree"];
    ed.innerHTML = `
      <label for="a${n}">${a} *</label><input id="a${n}" required>
      <label for="b${n}">${b}</label><input id="b${n}">
      ${opts.requiredFrom ? `<label for="f${n}">Favourite colour *</label><input id="f${n}" required>` : ""}`;
    ed.append(splButton(`Save ${kind.toLowerCase()} entry`, "Save", () => {
      const card = document.createElement("p");
      card.textContent = `${(ed.querySelector(`#a${n}`) as HTMLInputElement).value} · ${(ed.querySelector(`#b${n}`) as HTMLInputElement).value}`;
      ed.replaceWith(card);
    }));
    list.append(ed);
  });
  const header = document.createElement("div");
  header.append(title(kind), add);
  sec.append(header, list);
  return sec;
}

function profile(): CandidateProfile {
  const p = emptyProfile();
  p.basics.firstName = "Test";
  p.basics.email = "t@example.com";
  p.work = [
    { company: "Globex", title: "Staff Engineer", start: "2022-01", end: "", current: true, location: "", description: "" },
    { company: "Initech", title: "Software Engineer", start: "2019-03", end: "2021-12", current: false, location: "", description: "" },
  ];
  p.education = [{ school: "State University", degree: "BSc", field: "", start: "", end: "", gpa: "" }];
  return p;
}

function sender(p: CandidateProfile) {
  const calls: string[] = [];
  const send = async (m: Msg): Promise<unknown> => {
    calls.push(m.kind);
    if (m.kind === "REPEATER_PLAN") {
      return {
        enabled: true,
        work: p.work.map((w) => ({ title: w.title, company: w.company })),
        education: p.education.map((e) => ({ school: e.school, degree: e.degree })),
      };
    }
    if (m.kind === "MAP_SIGNALS") {
      const decisions = mapFields(m.signals as FieldSignal[], {
        ats: "generic", profile: p, savedAnswers: [], documents: [], dateFormatHint: "MM/DD/YYYY",
      });
      return { enabled: true, locked: false, decisions };
    }
    throw new Error(`unexpected ${m.kind}`);
  };
  return { send, calls };
}
const base = { registry: new Map<string, Element>(), pauseObserver() {}, resumeObserver() {} };
const deps = (send: (m: Msg) => Promise<unknown>) => ({ ats: "generic" as const, framePath: "top", base, send });

let rectSpy: ReturnType<typeof vi.spyOn>;
let rectsSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  rectsSpy = vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  rectSpy = vi
    .spyOn(Element.prototype, "getBoundingClientRect")
    .mockReturnValue({ x: 10, y: 10, left: 10, top: 10, width: 200, height: 30, right: 210, bottom: 40, toJSON() {} } as DOMRect);
  document.body.innerHTML = "";
});
afterEach(() => {
  rectSpy.mockRestore();
  rectsSpy.mockRestore();
});

describe("findRepeaters", () => {
  it("finds web-component Add buttons and scopes each to its own section", () => {
    const work = srSection("Experience");
    const edu = srSection("Education");
    document.body.append(work, edu);
    const reps = findRepeaters(document);
    expect(reps.map((r) => r.kind)).toEqual(["work", "education"]);
    expect(reps[0]!.section).toBe(work);
    expect(reps[1]!.section).toBe(edu);
    expect(reps[0]!.button.tagName).toBe("BUTTON"); // the real button inside the shadow root
  });

  it("a bare '+ Add another' takes its kind from the section heading", () => {
    document.body.innerHTML = `<form>
      <fieldset><legend>Education</legend><label>School <input></label><button type="button">+ Add another</button></fieldset>
      <fieldset><legend>Links</legend><button type="button">Add another</button></fieldset></form>`;
    const reps = findRepeaters(document);
    expect(reps.map((r) => [r.kind, r.section.tagName])).toEqual([["education", "FIELDSET"]]);
  });

  it("ignores Add buttons of unrelated or mixed sections", () => {
    document.body.innerHTML = `<div><h3>Skills</h3><button>Add skill</button></div>
      <div><h3>Work and education</h3><button>Add</button></div>`;
    expect(findRepeaters(document)).toEqual([]);
  });
});

describe("entry presence", () => {
  it("needs every key of the entry on the page", () => {
    const keys = entryKeys("work", { title: "Staff Engineer", company: "Globex" });
    expect(entryPresent(keys, "Staff Engineer · Globex", [])).toBe(true);
    expect(entryPresent(keys, "Staff Engineer", [])).toBe(false);
    expect(entryPresent(keys, "", ["staff engineer", "globex"])).toBe(true);
    expect(entryPresent(entryKeys("work", { title: "", company: "" }), "anything", [])).toBe(false);
  });
});

describe("runRepeaters (editor entries, SmartRecruiters-style)", () => {
  it("adds, fills and saves each profile entry in order, most recent first", async () => {
    document.body.append(srSection("Experience"), srSection("Education"));
    const p = profile();
    const { send } = sender(p);
    const res = await runRepeaters(deps(send));
    expect(res.stopped).toEqual([]);
    expect(res.added).toBe(3);
    const cards = [...document.querySelectorAll("p")].map((c) => c.textContent);
    expect(cards).toEqual(["Staff Engineer · Globex", "Software Engineer · Initech", "State University · BSc"]);
  });

  it("running again adds nothing: entries already on the page are skipped", async () => {
    document.body.append(srSection("Experience"), srSection("Education"));
    const { send } = sender(profile());
    await runRepeaters(deps(send));
    const again = await runRepeaters(deps(send));
    expect(again.added).toBe(0);
    expect(document.querySelectorAll("p")).toHaveLength(3);
  });

  it("never saves an entry with a required field it couldn't fill", async () => {
    document.body.append(srSection("Experience", { requiredFrom: true }));
    const { send } = sender(profile());
    const res = await runRepeaters(deps(send));
    expect(res.added).toBe(1);
    expect(res.stopped).toEqual([{ kind: "work", reason: "an entry needs your review before it can be saved" }]);
    expect(document.querySelectorAll("p")).toHaveLength(0); // left open for the user
    expect((document.querySelector("form-editor input") as HTMLInputElement).value).toBe("Staff Engineer");
  });

  it("does nothing when the profile has no entries", async () => {
    document.body.append(srSection("Experience"));
    const p = profile();
    p.work = [];
    const { send, calls } = sender(p);
    const res = await runRepeaters(deps(send));
    expect(res.added).toBe(0);
    expect(calls).toEqual(["REPEATER_PLAN"]);
  });
});

describe("runRepeaters (inline entries, 'Add another')", () => {
  it("fills the blank default entry, then adds one per remaining entry", async () => {
    document.body.innerHTML = `<fieldset id="w"><legend>Work experience</legend><div class="rows">
      <div class="row"><label>Company <input name="c0"></label><label>Job title <input name="t0"></label></div></div>
      <button type="button" id="add">+ Add another</button></fieldset>`;
    let n = 0;
    document.getElementById("add")!.addEventListener("click", () => {
      n++;
      document.querySelector(".rows")!.insertAdjacentHTML("beforeend",
        `<div class="row"><label>Company <input name="c${n}"></label><label>Job title <input name="t${n}"></label></div>`);
    });
    const { send } = sender(profile());
    const res = await runRepeaters(deps(send));
    expect(res.stopped).toEqual([]);
    expect(res.added).toBe(1);
    const v = (name: string) => (document.querySelector(`[name=${name}]`) as HTMLInputElement).value;
    expect([v("c0"), v("t0"), v("c1"), v("t1")]).toEqual(["Globex", "Staff Engineer", "Initech", "Software Engineer"]);
  });
});
