import type { LabelSource } from "@shared/types";
import { cssEscape } from "../dom-utils";

// Accessible-name extraction (PLAN.md §2.3). Priority:
// el.labels/<label for> → aria-labelledby → aria-label → placeholder →
// geometric fallback (nearest preceding text in the form-row container).

const MAX_LABEL = 120;

function clean(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL * 2);
}

function stripRequiredMarkers(s: string): string {
  return s.replace(/\(required\)|\(optional\)/gi, "").replace(/[*✱]\s*$/, "").trim();
}

/** A label's text without the text of controls inside it (a <select>'s options). */
function labelText(l: Element | null | undefined): string {
  if (!l) return "";
  if (!l.querySelector("input,textarea,select")) return clean(l.textContent);
  const clone = l.cloneNode(true) as Element;
  clone.querySelectorAll("input,textarea,select").forEach((n) => n.remove());
  return clean(clone.textContent);
}

export interface LabelResult {
  label: string;
  source: LabelSource;
}

/** Upload buttons' own text: says how, not what ("Attach", "Choose file"). */
const GENERIC_UPLOAD = /^(attach|upload|browse|choose|select|add)( (a )?files?| from (device|computer))?$|^(drag|drop)|^total \d+ files? selected$/i;

export function extractLabel(el: Element): LabelResult {
  const found = extractLabelCore(el);
  // a file input labelled only "Attach": the question ("Resume/CV") names
  // the group around it (Greenhouse's upload groups)
  if (el instanceof HTMLInputElement && el.type === "file" && (!found.label || GENERIC_UPLOAD.test(found.label))) {
    const group = groupName(el);
    if (group) return { label: group, source: "aria-labelledby" };
    // the wrapping <label aria-labelledby> names the field (Rippling)
    const by = el.closest("label")?.getAttribute("aria-labelledby");
    const named = by ? by.split(/\s+/).map((id) => clean(el.ownerDocument.getElementById(id)?.textContent)).filter(Boolean).join(" ") : "";
    if (named && !GENERIC_UPLOAD.test(named)) return { label: stripRequiredMarkers(named), source: "aria-labelledby" };
    const near = geometricLabel(el.closest("label") ?? el);
    if (near && !GENERIC_UPLOAD.test(near)) return { label: near, source: "geometric" };
  }
  return found;
}

/** Name of the nearest enclosing [role=group]/fieldset, within 6 levels. */
function groupName(el: Element): string {
  let cur: Element | null = el.parentElement;
  for (let i = 0; cur && i < 6; i++, cur = cur.parentElement) {
    if (!cur.matches("[role=group], fieldset")) continue;
    const by = cur.getAttribute("aria-labelledby");
    const t = by
      ? by.split(/\s+/).map((id) => clean(el.ownerDocument.getElementById(id)?.textContent)).filter(Boolean).join(" ")
      : clean(cur.getAttribute("aria-label")) || clean(cur.querySelector(":scope > legend")?.textContent);
    if (t) return stripRequiredMarkers(t);
  }
  return "";
}

function extractLabelCore(el: Element): LabelResult {
  // 1. associated <label>
  const labels = (el as HTMLInputElement).labels;
  if (labels && labels.length > 0) {
    const t = stripRequiredMarkers(labelText(labels[0]));
    if (t) return { label: t, source: "label-for" };
  }
  const id = el.getAttribute("id");
  if (id) {
    const forLabel = el.ownerDocument.querySelector(`label[for="${cssEscape(id)}"]`);
    const t = stripRequiredMarkers(labelText(forLabel));
    if (t) return { label: t, source: "label-for" };
  }

  // 1b. <label for> naming the control by its name attribute (Ashby's yes/no)
  const name = el.getAttribute("name");
  if (name) {
    const t = stripRequiredMarkers(clean(el.ownerDocument.querySelector(`label[for="${cssEscape(name)}"]`)?.textContent));
    if (t) return { label: t, source: "label-for" };
  }
  // 2. aria-labelledby
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((ref) => clean(el.ownerDocument.getElementById(ref)?.textContent))
      .filter(Boolean)
      .join(" ");
    const t = stripRequiredMarkers(text);
    if (t) return { label: t, source: "aria-labelledby" };
  }

  // 3. aria-label
  const ariaLabel = stripRequiredMarkers(clean(el.getAttribute("aria-label")));
  if (ariaLabel) return { label: ariaLabel, source: "aria-label" };

  // 4. wrapping <label>
  const wrapping = el.closest("label");
  if (wrapping) {
    const clone = wrapping.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("input,textarea,select").forEach((n) => n.remove());
    const t = stripRequiredMarkers(clean(clone.textContent));
    if (t) return { label: t, source: "label-for" };
  }

  // 4b. a label whose `for` points nowhere, alone in this control's field
  // container (React forms that drop the id: Ashby's location and dates)
  const orphan = orphanLabel(el);
  if (orphan) return { label: orphan, source: "label-for" };

  // 5. placeholder, unless it's an instruction ("Type your response",
  // "Start typing...") rather than the question: then the nearby text wins
  const placeholder = stripRequiredMarkers(clean(el.getAttribute("placeholder")));
  if (placeholder && !GENERIC_PLACEHOLDER.test(placeholder)) return { label: placeholder, source: "placeholder" };

  // 6. geometric fallback
  const geo = geometricLabel(el);
  if (geo) return { label: geo, source: "geometric" };
  if (placeholder) return { label: placeholder, source: "placeholder" };

  // 7. humanized name attribute
  if (name) {
    const humanized = name
      .replace(/[[\]_-]+/g, " ")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .trim();
    if (humanized) return { label: humanized, source: "name-attr" };
  }

  return { label: "", source: "none" };
}

/** Placeholders that say how to answer, not what is asked. */
export const GENERIC_PLACEHOLDER =
  /^(type|write|enter|start typing|select|choose|pick|search|add|your answer|answer|response|e\.?g\.?|mm\/|dd\/|yyyy|\.\.\.)\b|^(type|write) (here|your)|\.\.\.$|…$/i;

const CONTROL_SELECTOR = "input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [role=combobox]";

/**
 * A field container (up to 4 levels up) holding this control and no other,
 * with one <label> whose `for` doesn't point at another element: that label
 * names this control.
 */
function orphanLabel(el: Element): string {
  let node: Element | null = el.parentElement;
  for (let depth = 0; depth < 4 && node; depth++, node = node.parentElement) {
    const controls = [...node.querySelectorAll(CONTROL_SELECTOR)].filter((c) => !(c.getAttribute("role") === "combobox" && c.tagName !== "INPUT" && c.contains(el)));
    if (controls.length > 1) return "";
    const labels = [...node.querySelectorAll("label")].filter((l) => {
      const target = l.getAttribute("for");
      const pointed = target ? el.ownerDocument.getElementById(target) : null;
      return (!pointed || pointed === el) && !l.querySelector(CONTROL_SELECTOR);
    });
    if (labels.length === 1) {
      const t = stripRequiredMarkers(clean(labels[0]!.textContent));
      if (t) return t;
    }
    if (labels.length > 1) return "";
  }
  return "";
}

/**
 * Nearest preceding text within the same form-row container: climb up to 4
 * ancestors; at each level look at preceding siblings' text and at text
 * inside the ancestor that precedes the field.
 */
export function geometricLabel(el: Element): string {
  let node: Element | null = el;
  for (let depth = 0; depth < 4 && node; depth++) {
    const parent: Element | null = node.parentElement;
    if (!parent) break;

    // text inside the parent that precedes the field
    let acc = "";
    for (const child of Array.from(parent.childNodes)) {
      if (child === node) break;
      if (child.nodeType === Node.TEXT_NODE) acc += ` ${child.textContent ?? ""}`;
      else if (child instanceof Element && !child.matches("input,textarea,select,option") && !child.querySelector("input,textarea,select")) {
        acc += ` ${child.textContent ?? ""}`;
      }
    }
    const inParent = stripRequiredMarkers(clean(acc));
    if (inParent.length >= 2 && inParent.length <= MAX_LABEL) return inParent;

    // preceding siblings of the container
    let sib: Element | null = parent.previousElementSibling;
    for (let s = 0; s < 3 && sib; s++) {
      if (!sib.querySelector("input,textarea,select")) {
        const t = stripRequiredMarkers(clean(sib.textContent));
        if (t.length >= 2 && t.length <= MAX_LABEL) return t;
      }
      sib = sib.previousElementSibling;
    }
    node = parent;
  }
  return "";
}

export function isRequired(el: Element, label: string): boolean {
  if (el.hasAttribute("required")) return true;
  if (el.getAttribute("aria-required") === "true") return true;
  const rawLabelText = rawLabelFor(el);
  return /[*✱]/.test(rawLabelText) || /\(required\)/i.test(rawLabelText) || /[*✱]$/.test(label);
}

function rawLabelFor(el: Element): string {
  const labels = (el as HTMLInputElement).labels;
  if (labels && labels.length > 0) return clean(labels[0]?.textContent);
  const id = el.getAttribute("id");
  if (id) {
    return clean(
      el.ownerDocument.querySelector(`label[for="${cssEscape(id)}"]`)?.textContent,
    );
  }
  return "";
}

/** Nearest preceding h1–h4/[role=heading] in document order (PLAN.md §2.3.6). */
export function sectionHeadingFor(
  el: Element,
  headings: { el: Element; text: string }[],
): string | undefined {
  let best: string | undefined;
  for (const h of headings) {
    const pos = h.el.compareDocumentPosition(el);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) best = h.text;
    else break;
  }
  return best;
}

export function collectHeadings(root: Document | ShadowRoot): { el: Element; text: string }[] {
  return Array.from(root.querySelectorAll("h1,h2,h3,h4,[role=heading],legend"))
    .map((el) => ({ el, text: clean(el.textContent).slice(0, MAX_LABEL) }))
    .filter((h) => h.text.length > 0);
}
