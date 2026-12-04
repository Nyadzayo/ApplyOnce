// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { scanDocument } from "../src/content/scan/scanner";
import { mapField, type MapperContext } from "@shared/mapper";
import { emptyProfile } from "@shared/types";

// Structure reduced from a real SmartRecruiters "oneclick" form (2026-12-04):
// section titles are <spl-typography-title> with the <h3> in its shadow root
// and the text slotted from light DOM; each upload is an <spl-dropzone> whose
// file input lives in its own shadow root and is labelled only with dropzone
// text. No personal data.
function title(text: string): HTMLElement {
  const t = document.createElement("spl-typography-title");
  t.attachShadow({ mode: "open" }).innerHTML = "<h3><slot></slot></h3>";
  t.textContent = ` ${text} `;
  return t;
}
function dropzone(n: number): HTMLElement {
  const d = document.createElement("spl-dropzone");
  d.attachShadow({ mode: "open" }).innerHTML = `
    <label for="spl-dropzone-file-input-${n}"><span>Choose a file</span> <span>or drop it here</span></label>
    <input type="file" id="spl-dropzone-file-input-${n}" accept=".pdf, .docx">`;
  return d;
}
function build(): void {
  document.body.innerHTML = "";
  const easy = document.createElement("div");
  easy.append(title("Easy Apply"), dropzone(2));
  const resume = document.createElement("div");
  resume.append(title("Resume"), dropzone(1));
  document.body.append(easy, resume);
}

const ctx: MapperContext = {
  ats: "generic",
  profile: emptyProfile(),
  savedAnswers: [],
  documents: [],
  dateFormatHint: "MM/DD/YYYY",
};

describe("SmartRecruiters shadow-DOM résumé upload", () => {
  it("finds slotted section titles across shadow roots", () => {
    build();
    const { signals } = scanDocument(document, { ats: "generic", framePath: "top", assumeLayout: true });
    const files = signals.filter((s) => s.kind === "file");
    expect(Object.fromEntries(files.map((s) => [s.idAttr, [s.label, s.sectionHeading]]))).toEqual({
      "spl-dropzone-file-input-2": ["Choose a file or drop it here", "Easy Apply"],
      "spl-dropzone-file-input-1": ["Choose a file or drop it here", "Resume"],
    });
  });

  it("maps only the Resume dropzone to the résumé, never the Easy Apply parse upload", () => {
    build();
    const { signals } = scanDocument(document, { ats: "generic", framePath: "top", assumeLayout: true });
    const byId = Object.fromEntries(signals.map((s) => [s.idAttr, mapField(s, ctx)]));
    expect(byId["spl-dropzone-file-input-1"]?.canonical).toBe("attachments.resume");
    expect(byId["spl-dropzone-file-input-2"]?.canonical).toBeUndefined();
  });

  it("a specific label still wins over the heading", () => {
    build();
    const { signals } = scanDocument(document, { ats: "generic", framePath: "top", assumeLayout: true });
    const s = signals.find((x) => x.idAttr === "spl-dropzone-file-input-1")!;
    expect(mapField({ ...s, label: "Portfolio" }, ctx).canonical).not.toBe("attachments.resume");
    expect(mapField({ ...s, sectionHeading: "Resume and cover letter" }, ctx).canonical).toBeUndefined();
  });
});
