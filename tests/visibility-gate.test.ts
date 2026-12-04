// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { scanDocument } from "../src/content/scan/scanner";

// The scanner's visibility gate with layout (assumeLayout: false). jsdom has
// no layout, so each test gives every element a plain 200×30 box and then
// overrides the one property under test. Verified against real Chromium with
// the same cases (see the commit message).

type Box = { x?: number; y?: number; w?: number; h?: number; visible?: boolean };
function layout(boxes: Record<string, Box> = {}): void {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("*"))) {
    const b = { x: 10, y: 10, w: 200, h: 30, visible: true, ...(boxes[el.id] ?? {}) };
    el.getClientRects = () => [{}] as unknown as DOMRectList;
    el.getBoundingClientRect = () => ({ x: b.x, y: b.y, left: b.x, top: b.y, width: b.w, height: b.h, right: b.x + b.w, bottom: b.y + b.h, toJSON() {} }) as DOMRect;
    el.checkVisibility = () => b.visible;
  }
}
function visibility(html: string, boxes?: Record<string, Box>): Record<string, boolean> {
  document.body.innerHTML = html;
  layout(boxes);
  const { signals } = scanDocument(document, { ats: "generic", framePath: "top", assumeLayout: false });
  return Object.fromEntries(signals.map((s) => [s.idAttr ?? s.nameAttr ?? s.selector, s.visible]));
}

describe("visibility gate: bot traps are not fillable", () => {
  it("off the page (left:-9999px)", () => {
    expect(visibility(`<label for="w">Website</label><input id="w">`, { w: { x: -9999 } }).w).toBe(false);
  });
  it("transparent text box", () => {
    expect(visibility(`<label for="f">Fax</label><input id="f" style="opacity:0">`).f).toBe(false);
  });
  it("shrunk to nothing", () => {
    expect(visibility(`<label for="t">Company URL</label><input id="t">`, { t: { w: 1, h: 1 } }).t).toBe(false);
  });
  it("hidden by an ancestor more than 6 levels up, or content-visibility (checkVisibility)", () => {
    expect(visibility(`<label for="u">Nickname</label><input id="u">`, { u: { visible: false } }).u).toBe(false);
  });
  it("described to people as a trap", () => {
    const v = visibility(`
      <label for="a">Comment</label><input id="a" aria-describedby="h"><span id="h">If you are human, leave this field empty.</span>
      <label for="b">Leave this field blank, it is for bots</label><input id="b">
      <input id="c" placeholder="Do not fill this field">`);
    expect(v).toMatchObject({ a: false, b: false, c: false });
  });
});

describe("visibility gate: real answers behind styled widgets stay fillable", () => {
  it("ordinary fields", () => {
    expect(visibility(`<label for="n">First name</label><input id="n">`).n).toBe(true);
  });
  it("opacity:0 radios and native selects (recruitee-bunq), comboboxes, hidden file inputs", () => {
    const v = visibility(`
      <fieldset><legend>Authorized?</legend>
        <label><input type="radio" id="y" name="auth" value="y" style="opacity:0">Yes</label>
        <label><input type="radio" id="no" name="auth" value="n" style="opacity:0">No</label></fieldset>
      <label for="cty">Country</label><select id="cty" style="opacity:0"><option>UK</option></select>
      <div role="combobox"><label for="s">School</label><input id="s"></div>
      <label for="cv">Resume</label><input id="cv" type="file" style="opacity:0">`,
      { cty: { w: 0, h: 0 }, s: { w: 2 }, cv: { w: 0, h: 0, visible: false } });
    expect(v).toMatchObject({ cty: true, s: true, cv: true });
    expect(v.y).toBe(true); // the radio group, keyed by its first member's id
  });
  it("a text box inside an opacity:0 scroll-reveal section is not a trap", () => {
    expect(visibility(`<div style="opacity:0"><label for="l">Last name</label><input id="l"></div>`).l).toBe(true);
  });
  it('"leave blank if none" is a real instruction, not a trap', () => {
    expect(visibility(`<label for="m">Middle name (leave blank if none)</label><input id="m">`).m).toBe(true);
  });
});
