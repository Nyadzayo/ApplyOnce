import type { AtsId, FieldKind, FieldOption, FieldSignal, WidgetHint } from "@shared/types";
import { collectFields, querySelectorDeep } from "./traverse";
import { collectHeadings, extractLabel, isRequired, sectionHeadingFor } from "./labels";
import { byId, cssEscape, idScope } from "../dom-utils";

// The scanner (PLAN.md Phase 2): DOM in, FieldSignal[] out. Also maintains a
// ref → element registry so the filler doesn't depend on selector stability
// within the same page session.

export interface ScanOptions {
  ats: AtsId;
  framePath: string;
  /** eval runner (jsdom) has no layout — skip rect-based visibility checks */
  assumeLayout?: boolean;
}

export interface ScanOutput {
  signals: FieldSignal[];
  closedShadowRoots: number;
  registry: Map<string, Element>;
}

let scanCounter = 0;

export function scanDocument(doc: Document, opts: ScanOptions): ScanOutput {
  const { fields, closedShadowHosts } = collectFields(doc);
  const headings = collectHeadings(doc);
  const registry = new Map<string, Element>();
  const signals: FieldSignal[] = [];
  const scanId = ++scanCounter;

  // group radios by (form, name): one logical field per group (PLAN.md §2.6).
  // checkboxes sharing a name are a pick-many group (multiselect); a checkbox
  // with a unique name stays an individual field (consent boxes etc.)
  const radioGroups = new Map<string, HTMLInputElement[]>();
  const checkGroups = new Map<string, HTMLInputElement[]>();
  const singles: Element[] = [];
  for (const el of fields) {
    // name-less radios (Gem): siblings in one list answer one question
    if (el instanceof HTMLInputElement && el.type === "radio" && !el.name) {
      const key = `${formKeyOf(el)}::anon::${nodeKey(el.parentElement?.parentElement ?? el)}`;
      radioGroups.set(key, [...(radioGroups.get(key) ?? []), el]);
      continue;
    }
    if (el instanceof HTMLInputElement && el.type === "radio" && el.name) {
      const key = `${formKeyOf(el)}::${el.name}`;
      radioGroups.set(key, [...(radioGroups.get(key) ?? []), el]);
    } else if (el instanceof HTMLInputElement && el.type === "checkbox" && el.name) {
      const key = `${formKeyOf(el)}::cb::${el.name}`;
      checkGroups.set(key, [...(checkGroups.get(key) ?? []), el]);
    } else {
      singles.push(el);
    }
  }
  for (const [key, boxes] of [...checkGroups]) {
    if (boxes.length < 2) {
      singles.push(...boxes); // lone checkbox: not a group
      checkGroups.delete(key);
    }
  }
  // checkboxes answering one question without sharing a name (Ashby: no
  // name, or each named after its option): group them by their fieldset
  const loose = singles.filter((el): el is HTMLInputElement => el instanceof HTMLInputElement && el.type === "checkbox" && !!el.closest("fieldset"));
  const byFieldset = new Map<Element, HTMLInputElement[]>();
  for (const box of loose) {
    const fs = box.closest("fieldset")!;
    byFieldset.set(fs, [...(byFieldset.get(fs) ?? []), box]);
  }
  let fsN = 0;
  for (const boxes of byFieldset.values()) {
    if (boxes.length < 2) continue;
    checkGroups.set(`fieldset${fsN++}::cb`, boxes);
    for (const b of boxes) singles.splice(singles.indexOf(b), 1);
  }

  let n = 0;
  const nextRef = () => `${opts.framePath}:s${scanId}f${n++}`;

  for (const el of singles) {
    const sig = signalForElement(el, opts, headings, nextRef());
    if (!sig) continue;
    registry.set(sig.ref, el);
    signals.push(sig);
  }

  for (const [key, radios] of radioGroups) {
    const first = radios[0];
    if (!first) continue;
    const ref = nextRef();
    const sig = signalForGroup(radios, key, "radio_group", opts, headings, ref);
    registry.set(ref, first);
    signals.push(sig);
  }

  for (const [key, boxes] of checkGroups) {
    const first = boxes[0];
    if (!first) continue;
    const ref = nextRef();
    const sig = signalForGroup(boxes, key, "multiselect", opts, headings, ref);
    registry.set(ref, first);
    signals.push(sig);
  }

  // stable order: by document position
  signals.sort((a, b) => {
    const ea = registry.get(a.ref);
    const eb = registry.get(b.ref);
    if (!ea || !eb) return 0;
    return ea.compareDocumentPosition(eb) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });

  return { signals, closedShadowRoots: closedShadowHosts, registry };
}

// ---------------------------------------------------------------------------

function signalForElement(
  el: Element,
  opts: ScanOptions,
  headings: { el: Element; text: string }[],
  ref: string,
): FieldSignal | null {
  const kind = kindOf(el);
  if (!kind) return null;
  const { label, source } = extractLabel(el);
  const input = el as HTMLInputElement;

  return {
    ref,
    framePath: opts.framePath,
    selector: buildSelector(el),
    kind,
    label,
    labelSource: source,
    placeholder: el.getAttribute("placeholder") ?? undefined,
    nameAttr: el.getAttribute("name") ?? undefined,
    idAttr: el.getAttribute("id") ?? undefined,
    autocomplete: el.getAttribute("autocomplete") ?? undefined,
    required: isRequired(el, label),
    options: optionsOf(el, kind),
    currentValue: currentValueOf(el, kind),
    sectionHeading: sectionHeadingFor(el, headings),
    visible: isVisible(el, opts.assumeLayout ?? false),
    inShadow: el.getRootNode() instanceof ShadowRoot,
    widgetHint: widgetHintOf(el, kind, opts.ats),
    accept: kind === "file" ? (input.getAttribute("accept") ?? undefined) : undefined,
    maxLength:
      "maxLength" in input && typeof input.maxLength === "number" && input.maxLength > 0
        ? input.maxLength
        : undefined,
  };
}

function signalForGroup(
  radios: HTMLInputElement[],
  groupKey: string,
  kind: "radio_group" | "multiselect",
  opts: ScanOptions,
  headings: { el: Element; text: string }[],
  ref: string,
): FieldSignal {
  const first = radios[0]!;
  const options: FieldOption[] = radios.map((r) => {
    const text = extractLabel(r).label || r.value;
    // checkboxes without an explicit value submit "on" — the label IS the value
    const value = r.value && r.value !== "on" ? r.value : text;
    return { value, text };
  });

  const { label, fromLegend } = groupLabel(radios);

  return {
    ref,
    framePath: opts.framePath,
    selector: buildSelector(first),
    memberSelectors: radios.map((r) => buildSelector(r)),
    kind,
    label,
    labelSource: fromLegend ? "label-for" : "geometric",
    nameAttr: first.name || undefined,
    idAttr: first.id || undefined,
    required: radios.some((r) => isRequired(r, label)),
    options,
    currentValue:
      kind === "multiselect"
        ? radios.filter((r) => r.checked).map((r) => r.value).join(",") || undefined
        : radios.find((r) => r.checked)?.value,
    sectionHeading: sectionHeadingFor(first, headings),
    visible: radios.some((r) => isVisible(r, opts.assumeLayout ?? false)),
    inShadow: first.getRootNode() instanceof ShadowRoot,
    groupId: groupKey,
    widgetHint: "native",
  };
}

// ---------------------------------------------------------------------------

function kindOf(el: Element): FieldKind | null {
  if (el instanceof HTMLTextAreaElement) return "textarea";
  if (el instanceof HTMLSelectElement) return el.multiple ? "multiselect" : "select";
  if (el instanceof HTMLInputElement) {
    const role = el.getAttribute("role");
    if (role === "combobox") return "aria_combobox";
    const t = (el.type || "text").toLowerCase();
    switch (t) {
      case "email":
        return "email";
      case "tel":
        return "tel";
      case "url":
        return "url";
      case "number":
        return "number";
      case "date":
      case "month":
        return "date";
      case "checkbox":
        return "checkbox";
      case "radio":
        return "radio_group"; // grouped by the caller
      case "file":
        return "file";
      default:
        return "text";
    }
  }
  const role = el.getAttribute("role");
  if (role === "combobox") return "aria_combobox";
  if (role === "listbox") return "aria_listbox";
  const ce = el.getAttribute("contenteditable");
  if (ce === "" || ce === "true") return "contenteditable";
  return null;
}

function optionsOf(el: Element, kind: FieldKind): FieldOption[] | undefined {
  if (el instanceof HTMLSelectElement) {
    return Array.from(el.options)
      .filter((o) => o.value !== "" || o.text.trim() !== "")
      .map((o) => ({ value: o.value, text: o.text.trim() }));
  }
  if (kind === "aria_listbox" || kind === "aria_combobox") {
    // options may not be rendered until opened; capture what exists
    const listboxId = el.getAttribute("aria-controls") ?? el.getAttribute("aria-owns");
    const listbox = listboxId ? byId(el, listboxId) : el;
    const opts = listbox
      ? Array.from(listbox.querySelectorAll("[role=option]")).map((o) => ({
          value: o.getAttribute("data-value") ?? (o.textContent ?? "").trim(),
          text: (o.textContent ?? "").trim(),
        }))
      : [];
    return opts.length > 0 ? opts : undefined;
  }
  return undefined;
}

function currentValueOf(el: Element, kind: FieldKind): string | undefined {
  if (kind === "checkbox") return (el as HTMLInputElement).checked ? "true" : "false";
  if (kind === "file") return undefined;
  if (kind === "contenteditable") return (el.textContent ?? "").trim() || undefined;
  const v = (el as HTMLInputElement).value;
  return v ? v : undefined;
}

function widgetHintOf(el: Element, kind: FieldKind, ats: AtsId): WidgetHint {
  if (kind !== "aria_combobox" && kind !== "aria_listbox") {
    return "native";
  }
  const cls = `${el.className}`;
  const id = el.id ?? "";
  if (/react-select|select__input/i.test(cls) || /^react-select/.test(id)) {
    return "react_select";
  }
  if (ats === "ashby") return "ashby_combobox";
  if (ats === "greenhouse") return "greenhouse_select";
  if (ats === "lever") return "lever_native";
  return "unknown";
}

function isVisible(el: Element, assumeLayout: boolean): boolean {
  if ((el as HTMLElement).hidden) return false;
  if (isTrapField(el)) return false;
  // custom-styled radios/checkboxes hide the native input from assistive tech
  // and show a styled twin (Workable): the input still is the answer
  const choice = el instanceof HTMLInputElement && (el.type === "radio" || el.type === "checkbox");
  if (el.getAttribute("aria-hidden") === "true" && !choice) return false;
  // inline display:none / visibility:hidden, checked without layout so it
  // also holds where there is no window (the eval's parsed pages)
  for (let cur: Element | null = el, i = 0; cur && i < 6; cur = cur.parentElement, i++) {
    const st = (cur as HTMLElement).style;
    if (st && (st.display === "none" || st.visibility === "hidden") && !(cur === el && el instanceof HTMLInputElement && el.type === "file")) return false;
  }
  if (el instanceof HTMLInputElement && el.type === "hidden") return false;
  const win = el.ownerDocument.defaultView;
  if (win) {
    let cur: Element | null = el;
    for (let i = 0; cur && i < 6; i++) {
      const cs = win.getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") {
        // file inputs are routinely visually hidden behind styled dropzones —
        // still fillable via DataTransfer
        return el instanceof HTMLInputElement && el.type === "file" && cur === el;
      }
      cur = cur.parentElement;
    }
  }
  if (!assumeLayout && typeof el.getClientRects === "function") {
    if (el.getClientRects().length === 0) {
      return el instanceof HTMLInputElement && el.type === "file";
    }
  }
  if (!assumeLayout && win) {
    const file = el instanceof HTMLInputElement && el.type === "file";
    // every ancestor (not just 6 levels) and content-visibility:hidden
    // (hidden="until-found", closed <details>). Not opacity: real forms sit
    // in opacity:0 scroll-reveal sections and keep answers in opacity:0
    // native selects/radios behind styled twins (recruitee-bunq).
    const he = el as HTMLElement;
    if (!file && typeof he.checkVisibility === "function" && !he.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true })) {
      return false;
    }
    if (isPlainTextBox(el) && looksLikeHiddenTextTrap(el, win)) return false;
  }
  return true;
}

const TEXT_BOX_TYPES = new Set(["text", "email", "tel", "url", "search", "number", ""]);

/** A box a person types into directly: never the store behind a custom widget. */
function isPlainTextBox(el: Element): boolean {
  const textBox = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_BOX_TYPES.has(el.type.toLowerCase()));
  if (!textBox) return false;
  if (el.hasAttribute("role") || el.hasAttribute("aria-autocomplete") || el.hasAttribute("aria-haspopup")) return false;
  return !el.closest("[role=combobox], [role=listbox], [role=searchbox], [role=spinbutton]");
}

/**
 * Bot traps a person can't see or reach: a transparent text box, a clipped
 * one (visually-hidden utility), one placed off the page (left:-9999px), or
 * one shrunk to nothing (1px / 0×0). Only
 * plain text boxes: those never legitimately hide (PLAN.md §2.4).
 */
function looksLikeHiddenTextTrap(el: Element, win: Window): boolean {
  const cs = win.getComputedStyle(el);
  if (cs.opacity === "0") return true;
  // the visually-hidden utility: clip-path: inset(50%), or legacy clip: rect(0 0 0 0)
  if (/inset\(\s*50%/.test(cs.clipPath) || /^rect\(\s*[01]px,?\s*[01]px,?\s*[01]px,?\s*[01]px\s*\)$/.test(cs.clip)) return true;
  const r = el.getBoundingClientRect();
  if (r.right + win.scrollX <= 0 || r.bottom + win.scrollY <= 0) return true;
  return r.width * r.height < 4;
}

function formKeyOf(el: HTMLInputElement): string {
  const form = el.form;
  if (!form) return "noform";
  return form.id || form.getAttribute("name") || "form0";
}

const squash = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/**
 * The question a radio/checkbox group answers. Never an option's own label:
 * labels that wrap or point at a member are options, so they're skipped.
 * Order: the group's aria-labelledby/aria-label (Workable), <legend>, a
 * question <label> in the group container (Ashby), the container's other
 * text, then the nearest text above the group (Lever's survey questions).
 */
function groupLabel(members: HTMLInputElement[]): { label: string; fromLegend: boolean } {
  const first = members[0]!;
  const doc = idScope(first);
  const group = first.closest("fieldset, [role=radiogroup], [role=group]");
  if (group && members.every((m) => group.contains(m))) {
    const by = group.getAttribute("aria-labelledby");
    const t = by ? squash(by.split(/\s+/).map((id) => doc.getElementById(id)?.textContent ?? "").join(" ")) : squash(group.getAttribute("aria-label"));
    if (t) return { label: t.slice(0, 200), fromLegend: true };
    const legend = group.querySelector("legend");
    if (squash(legend?.textContent)) return { label: squash(legend!.textContent).slice(0, 200), fromLegend: true };
  }
  const memberIds = new Set(members.map((m) => m.id).filter(Boolean));
  const memberSet = new Set<Element>(members);
  // a label pointing at some other control is that control's, not ours
  const labelsOther = (l: Element) => {
    const t = l.getAttribute("for");
    const target = t ? doc.getElementById(t) : null;
    return !!target && !memberSet.has(target) && target.matches("input,select,textarea");
  };
  const isOption = (l: Element) => members.some((m) => l.contains(m)) || memberIds.has(l.getAttribute("for") ?? "");
  let container = commonAncestor(members);
  for (let depth = 0; container && depth < 7; depth++, container = container.parentElement) {
    // a question <label> beside the options names them, even when the box
    // also holds a "self-describe" text field
    const question = [...container.querySelectorAll("label")].find((l) => !isOption(l) && !l.querySelector("input,select,textarea") && !labelsOther(l));
    if (question && squash(question.textContent)) return { label: squash(question.textContent).slice(0, 200), fromLegend: false };
    // past the question's own box: other fields' text would leak in
    if ([...container.querySelectorAll("input:not([type=hidden]),select,textarea")].some((c) => !memberSet.has(c))) break;
    const clone = container.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("input,label,select,textarea,button").forEach((x) => x.remove());
    const t = squash(clone.textContent).replace(/[*✱]\s*$/, "").trim();
    if (t.length >= 2) return { label: t.slice(0, 200), fromLegend: false };
  }
  return { label: extractLabel(first).label, fromLegend: false };
}

/**
 * Bot traps: fields hidden from people that only bots fill. Filling one gets
 * an application flagged as spam (Recruitee's "Website" honeypot).
 */
const TRAP_RE = /honey|hpot|bot[-_]?(trap|check|field)|leave[-_ ]?(this[-_ ]?)?(blank|empty)/i;
/**
 * What a trap tells people in words. Deliberately narrow: "leave blank if
 * none" is a real instruction on real questions, so it is not here.
 */
const TRAP_TEXT_RE =
  /\b(honey ?pot|bot (trap|check)|spam (trap|check|protection|prevention)|anti-?spam field|(if|unless) you are (a )?human|humans? (should|must|please)? ?(leave|do not|don.t)|do not (fill|complete|answer) (in )?this (field|box|question)|not a real (question|field)|leave this (field |box )?(blank|empty)(,|\.)? ?(it|this) is (for|a) (bots?|spam))\b/i;
export function isTrapField(el: Element): boolean {
  if (TRAP_RE.test(`${el.id} ${el.getAttribute("name") ?? ""} ${el.className}`)) return true;
  if (TRAP_TEXT_RE.test(trapText(el))) return true;
  const textLike = el instanceof HTMLInputElement && !["radio", "checkbox", "file"].includes(el.type);
  if (textLike && el.getAttribute("tabindex") === "-1") {
    // a text box nobody can tab to, inside something hidden from assistive tech
    let cur: Element | null = el.parentElement;
    for (let i = 0; cur && i < 3; i++, cur = cur.parentElement) if (cur.getAttribute("aria-hidden") === "true") return true;
  }
  return false;
}

/** The words a person would read about a field: its labels, aria-label, placeholder, description. */
function trapText(el: Element): string {
  const labels = (el as HTMLInputElement).labels;
  const describedBy = (el.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  return [
    ...(labels ? Array.from(labels, (l) => l.textContent ?? "") : []),
    el.getAttribute("aria-label") ?? "",
    el.getAttribute("placeholder") ?? "",
    ...describedBy.map((id) => byId(el, id)?.textContent ?? ""),
  ]
    .join(" ")
    .replace(/\s+/g, " ");
}

const nodeKeys = new WeakMap<Element, number>();
let nodeKeyN = 0;
/** A stable id for an element within this scan (grouping key). */
function nodeKey(el: Element): number {
  let k = nodeKeys.get(el);
  if (k === undefined) nodeKeys.set(el, (k = nodeKeyN++));
  return k;
}

function commonAncestor(els: Element[]): Element | null {
  let anc: Element | null = els[0]?.parentElement ?? null;
  while (anc) {
    if (els.every((e) => anc!.contains(e))) return anc;
    anc = anc.parentElement;
  }
  return null;
}

export function buildSelector(el: Element): string {
  const id = el.getAttribute("id");
  if (id) return `#${cssEscape(id)}`;
  const name = el.getAttribute("name");
  if (name) {
    const tag = el.tagName.toLowerCase();
    if (
      el instanceof HTMLInputElement &&
      (el.type === "radio" || el.type === "checkbox")
    ) {
      // grouped inputs share a name — the value attribute disambiguates.
      // Without one, fall through to the positional path (a bare
      // [name=...] selector would resolve every member to the first input).
      const val = el.getAttribute("value");
      if (val !== null) {
        return `${tag}[name="${cssAttrEscape(name)}"][value="${cssAttrEscape(val)}"]`;
      }
    } else {
      return `${tag}[name="${cssAttrEscape(name)}"]`;
    }
  }
  // positional path fallback
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.parentElement && parts.length < 8) {
    const parent: Element = cur.parentElement;
    const idx = Array.from(parent.children).indexOf(cur) + 1;
    parts.unshift(`${cur.tagName.toLowerCase()}:nth-child(${idx})`);
    if (parent.id) {
      parts.unshift(`#${cssEscape(parent.id)}`);
      break;
    }
    cur = parent;
  }
  return parts.join(" > ");
}

function cssAttrEscape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export { querySelectorDeep };
