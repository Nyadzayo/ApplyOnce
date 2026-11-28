// Helpers for the captured real application forms in fixtures/real/
// (scripts/capture-forms.mjs): load a page into a Document, list the controls
// a person would fill independently of the scanner (so the scanner's misses
// show up), and name each control by a selector unique in the page.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** fixtures/real (tuned against) or another capture set, e.g. APPLYONCE_REAL_DIR=fixtures/real-heldout */
export const REAL_DIR = process.env.APPLYONCE_REAL_DIR
  ? join(__dirname, "..", process.env.APPLYONCE_REAL_DIR)
  : join(__dirname, "..", "fixtures", "real");

export interface RealMeta {
  url: string;
  source: string;
  platform: string;
  capturedAt: string;
}

/** Golden for a real page. canonical "none" = nothing in a profile answers it: must not be filled. */
export interface RealGoldenField {
  selector: string;
  canonical: string;
  kind: string;
  label: string;
  required?: boolean;
  /** what ApplyOnce did when the draft was made; reviewer context only */
  draft?: string;
}
export interface RealGolden {
  url: string;
  platform: string;
  reviewed: boolean;
  fields: RealGoldenField[];
}

/** Both capture sets: tuned against while fixing, and held out from fixing. */
export const REAL_SETS = ["real", "real-heldout"].map((d) => join(__dirname, "..", "fixtures", d));

export function realFixtures(dir = REAL_DIR): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "page.html")))
    .map((d) => d.name)
    .sort();
}

export function readMeta(name: string, dir = REAL_DIR): RealMeta {
  return JSON.parse(readFileSync(join(dir, name, "meta.json"), "utf8")) as RealMeta;
}

/** Parse a captured page, attaching declarative shadow roots (<template shadowrootmode>) as real ones. */
export function loadPage(name: string, dir = REAL_DIR): Document {
  const html = readFileSync(join(dir, name, "page.html"), "utf8");
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const t of [...doc.querySelectorAll("template[shadowrootmode]")] as HTMLTemplateElement[]) {
    const host = t.parentElement;
    if (!host || host.shadowRoot) continue;
    try {
      const root = host.attachShadow({ mode: (t.getAttribute("shadowrootmode") as ShadowRootMode) ?? "open" });
      root.append(t.content.cloneNode(true));
      t.remove();
    } catch {
      // not a valid shadow host: leave the template inert
    }
  }
  return doc;
}

const CONTROL =
  "select, textarea, [role=combobox], input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]):not([type=search])";

/**
 * Every control a person would fill, in document order. Radios and checkboxes
 * sharing a name are one control (the first member stands for the group).
 */
const ids = new WeakMap<Element, number>();
let idN = 0;
function idOf(el: Element): number {
  let k = ids.get(el);
  if (k === undefined) ids.set(el, (k = idN++));
  return k;
}

export function rawControls(doc: Document): Element[] {
  const out: Element[] = [];
  const seenGroups = new Set<string>();
  const walk = (root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (!el.matches(CONTROL)) continue;
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      // widget internals nobody types into: react-select's hidden "required"
      // mirror input and search boxes inside pickers (phone country lists).
      // Custom radios/checkboxes are aria-hidden too but are real questions.
      if (type === "search") continue;
      if (/^(g-recaptcha|h-captcha|cf-turnstile)-response/.test(el.getAttribute("name") ?? el.id)) continue;
      if (el.getAttribute("aria-hidden") === "true" && el.getAttribute("tabindex") === "-1" && type !== "radio" && type !== "checkbox") continue;
      // a combobox wrapper around an input: count the input only
      if (el.getAttribute("role") === "combobox" && el.tagName !== "INPUT" && el.querySelector("input")) continue;
      // one question = one control: radios/checkboxes sharing a name, option
      // checkboxes inside one fieldset, name-less radios in one list
      const name = el.getAttribute("name");
      let key = "";
      const fieldset = el.closest("fieldset");
      if (type === "checkbox" && fieldset && fieldset.querySelectorAll("input[type=checkbox]").length > 1) key = `fs:${idOf(fieldset)}`;
      else if ((type === "radio" || type === "checkbox") && name) key = `${type}:${name}`;
      else if (type === "radio") key = `anon:${idOf(el.parentElement?.parentElement ?? el)}`;
      if (key) {
        if (seenGroups.has(key)) continue;
        seenGroups.add(key);
      }
      out.push(el);
    }
  };
  walk(doc);
  return out;
}

function cssString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\a ")}"`;
}

function isUnique(root: ParentNode, sel: string, el: Element): boolean {
  try {
    const hits = root.querySelectorAll(sel);
    return hits.length === 1 && hits[0] === el;
  } catch {
    return false;
  }
}

/** A selector unique in the element's own root (document or shadow root). */
export function uniqueSelector(el: Element): string {
  const root = el.getRootNode() as ParentNode;
  const tag = el.tagName.toLowerCase();
  const id = el.getAttribute("id");
  if (id && isUnique(root, `[id=${cssString(id)}]`, el)) return /^[A-Za-z][\w-]*$/.test(id) ? `#${id}` : `[id=${cssString(id)}]`;
  const name = el.getAttribute("name");
  const type = (el.getAttribute("type") ?? "").toLowerCase();
  if (name) {
    const byName = `${tag}[name=${cssString(name)}]`;
    if (isUnique(root, byName, el)) return byName;
    // radio / checkbox group: the eval resolves any member to its group
    if ((type === "radio" || type === "checkbox") && root.querySelector(byName) === el) return byName;
  }
  // fall back to a structural path
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.parentElement) {
    const parent: Element = cur.parentElement;
    const same = [...parent.children].filter((c) => c.tagName === cur!.tagName);
    parts.unshift(same.length > 1 ? `${cur.tagName.toLowerCase()}:nth-of-type(${same.indexOf(cur) + 1})` : cur.tagName.toLowerCase());
    const sel = parts.join(" > ");
    if (isUnique(root, sel, el)) return sel;
    cur = parent;
  }
  return parts.join(" > ");
}
