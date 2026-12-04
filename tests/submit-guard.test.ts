// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { clickWithoutSubmit } from "../src/content/fill/native";
import { fillAriaListbox } from "../src/content/fill/widgets";

// CLAUDE.md rule 1: the filler never submits a form. A <button> without a
// type is a submit button (all 22 Ashby yes/no buttons in fixtures/real*),
// and click() fires `submit` synchronously. Same cases verified in Chromium.

function siteForm(root: Document | ShadowRoot, inner: string) {
  const form = document.createElement("form");
  form.innerHTML = inner;
  (root instanceof Document ? root.body : root).appendChild(form);
  const seen: string[] = [];
  form.addEventListener("submit", (e) => {
    seen.push("submit");
    e.preventDefault(); // keep jsdom from attempting navigation if the guard failed
  });
  return { form, seen };
}

describe("clickWithoutSubmit", () => {
  it("presses a typeless button without the form ever seeing a submit", () => {
    document.body.innerHTML = "";
    const { form, seen } = siteForm(document, `<button data-option="yes" aria-pressed="false">Yes</button>`);
    const btn = form.querySelector("button")!;
    let clicked = 0;
    btn.addEventListener("click", () => {
      clicked++;
      btn.setAttribute("aria-pressed", "true");
    });
    expect(clickWithoutSubmit(btn)).toBe(true);
    expect(clicked).toBe(1); // the site's own click handling still runs
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(seen).toEqual([]);
  });

  it("works inside a shadow root", () => {
    document.body.innerHTML = `<div id="h"></div>`;
    const root = document.getElementById("h")!.attachShadow({ mode: "open" });
    const { form, seen } = siteForm(root, `<button>No</button>`);
    expect(clickWithoutSubmit(form.querySelector("button")!)).toBe(true);
    expect(seen).toEqual([]);
  });

  it("only guards its own click: a later user submit goes through", () => {
    document.body.innerHTML = "";
    const { form, seen } = siteForm(document, `<button>Submit application</button>`);
    clickWithoutSubmit(form.querySelector("button")!);
    form.requestSubmit();
    expect(seen).toEqual(["submit"]);
  });

  it("a custom select whose trigger is a typeless button is filled without submitting", async () => {
    document.body.innerHTML = "";
    const { form, seen } = siteForm(document, `<button role="listbox" id="t">Choose</button>`);
    const trigger = form.querySelector<HTMLElement>("#t")!;
    trigger.addEventListener("click", () => {
      if (document.querySelector("[role=option]")) return;
      const o = document.createElement("button"); // options rendered as typeless buttons too
      o.setAttribute("role", "option");
      o.textContent = "Remote";
      o.addEventListener("click", () => (trigger.textContent = "Remote"));
      form.appendChild(o);
    });
    const r = await fillAriaListbox(trigger, "Remote");
    expect(r.ok).toBe(true);
    expect(trigger.textContent).toBe("Remote");
    expect(seen).toEqual([]);
  });
});
