// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fillAriaListbox } from "../src/content/fill/widgets";

describe("custom widgets inside a shadow root", () => {
  it("finds and clicks a listbox option rendered in the same shadow root", async () => {
    document.body.innerHTML = `<div id="host"></div>`;
    const root = document.getElementById("host")!.attachShadow({ mode: "open" });
    root.innerHTML = `<div role="listbox" id="lb" tabindex="0"></div>`;
    const trigger = root.getElementById("lb") as HTMLElement;
    // the menu renders on open, like most custom selects
    trigger.addEventListener("click", () => {
      if (root.querySelector("[role=option]")) return;
      for (const t of ["United Kingdom", "United States"]) {
        const o = document.createElement("div");
        o.setAttribute("role", "option");
        o.textContent = t;
        o.addEventListener("click", () => (trigger.textContent = t));
        root.appendChild(o);
      }
    });
    const r = await fillAriaListbox(trigger, "United States");
    expect(r.ok).toBe(true);
    expect(trigger.textContent).toBe("United States");
  });
});
