import type { AtsId, FieldSignal, FillOutcome } from "@shared/types";
import { AutoDecisionsResponse, RepeaterPlanResponse, type Msg } from "@shared/messages";
import { decisionToInstruction } from "@shared/instructions";
import { scanDocument } from "../scan/scanner";
import { collectFields } from "../scan/traverse";
import { composedText, HEADING_SELECTOR } from "../scan/labels";
import { executeInstructions, type FillerDeps } from "./filler";
import { clickWithoutSubmit } from "./native";

// Repeated work/education entries (PLAN.md §2.7). Many forms show no entry
// fields until "+ Add" is clicked (SmartRecruiters, Greenhouse "Add another").
// For each profile entry not already on the page: reuse a blank open entry or
// click Add, fill only that entry's work.* / education.* fields, then, where the
// form uses an entry editor, click its Save, but only when every fill in the
// entry verified and no required entry field is left empty. Anything less stops
// that section and leaves the open entry for the user. Never the form submit.

export type RepeatKind = "work" | "education";

export interface Repeater {
  kind: RepeatKind;
  /** the clickable element (inner <button> for web-component buttons) */
  button: HTMLElement;
  /** composed-tree container holding the section heading, button and entries */
  section: Element;
}

export interface RepeaterResult {
  added: number;
  filled: number;
  failed: number;
  /** entries left open for the user, with the reason */
  stopped: { kind: RepeatKind; reason: string }[];
}

const WORK_RE = /\b(experiences?|work|employment|employers?|jobs?|positions?|career)\b/i;
const EDU_RE = /\b(education|schools?|degrees?|universit\w*|academic|qualifications?)\b/i;
const ADD_RE = /^\s*\+?\s*add\b/i;
const BARE_ADD_RE = /^\s*\+?\s*add(\s+(another|more|new|one|entry|item))?\s*\+?\s*$/i;
const SAVE_RE = /^\s*save\b/i;
const MAX_ENTRIES = 10;
const WAIT_MS = 3000;

function clean(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** parentElement, crossing a shadow boundary to the host. */
function composedParent(n: Node): Element | null {
  if (n.parentElement) return n.parentElement;
  const root = n.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

export function composedContains(ancestor: Element, node: Node): boolean {
  for (let cur: Node | null = node; cur; cur = composedParent(cur)) if (cur === ancestor) return true;
  return false;
}

/** Every element under `root` in composed order (light DOM + open shadow roots). */
function* deepElements(root: Element | Document | ShadowRoot): Generator<Element> {
  const doc = root instanceof Document ? root : root.ownerDocument!;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let n = walker.nextNode() as Element | null;
  while (n) {
    yield n;
    const sr = (n as HTMLElement).shadowRoot;
    if (sr) yield* deepElements(sr);
    n = walker.nextNode() as Element | null;
  }
}

function deepText(el: Element): string {
  const parts: string[] = [];
  const walk = (n: Node): void => {
    if (n.nodeType === Node.TEXT_NODE) parts.push(n.textContent ?? "");
    if (n instanceof Element) {
      if (n.matches("script,style,template,[data-fastapply-ui]")) return;
      const sr = (n as HTMLElement).shadowRoot;
      if (sr) sr.childNodes.forEach(walk);
    }
    n.childNodes.forEach(walk);
  };
  walk(el);
  return clean(parts.join(" "));
}

interface Heading {
  /** the heading as placed on the page: the host when it lives in a shadow root */
  el: Element;
  text: string;
  /** "tag[variant]": section titles share one; entry-card titles usually differ */
  style: string;
}

function headingsIn(el: Element): Heading[] {
  const out: Heading[] = [];
  for (const n of deepElements(el)) {
    if (!n.matches(HEADING_SELECTOR)) continue;
    const text = clean(composedText(n));
    if (!text) continue;
    const root = n.getRootNode();
    const placed = root instanceof ShadowRoot ? root.host : n;
    out.push({ el: placed, text, style: `${placed.localName}[${placed.getAttribute("variant") ?? ""}]` });
  }
  return out;
}

function firstHeading(el: Element): string | undefined {
  return headingsIn(el)[0]?.text;
}

/** A button's accessible name; a web component's host label wins (more specific). */
function buttonName(btn: Element): string {
  const own = btn.getAttribute("aria-label") || clean(composedText(btn));
  const root = btn.getRootNode();
  const hostLabel = root instanceof ShadowRoot ? root.host.getAttribute("aria-label") : null;
  return clean(hostLabel || own);
}

function visible(el: Element): boolean {
  const c = el as Element & { checkVisibility?: (o?: object) => boolean };
  return typeof c.checkVisibility === "function"
    ? c.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true })
    : true;
}

function kindOf(text: string): RepeatKind | undefined {
  const w = WORK_RE.test(text);
  const e = EDU_RE.test(text);
  if (w === e) return undefined; // neither, or both: ambiguous
  return w ? "work" : "education";
}

function sectionFor(btn: Element, kind: RepeatKind): Element | null {
  const otherKind: RepeatKind = kind === "work" ? "education" : "work";
  let section: Element | null = null;
  let own: Heading | undefined;
  for (let cur = composedParent(btn), depth = 0; cur && depth < 14; cur = composedParent(cur), depth++) {
    if (cur === cur.ownerDocument.body || cur === cur.ownerDocument.documentElement) break;
    const hs = headingsIn(cur);
    if (!section) {
      if (hs[0]) {
        section = cur;
        own = hs[0];
      }
      continue;
    }
    // grow while the container starts with our heading and holds no other
    // section title (same heading style) and nothing of the other kind
    const sec: Element = section;
    const rival = hs.some(
      (h) => kindOf(h.text) === otherKind || (h.el !== own!.el && h.style === own!.style && !composedContains(sec, h.el)),
    );
    if (hs[0]?.el !== own!.el || rival) break;
    section = cur;
  }
  return section;
}

/** "+ Add" buttons of work/education sections, one per section. */
export function findRepeaters(doc: Document): Repeater[] {
  const found: Repeater[] = [];
  for (const el of deepElements(doc)) {
    if (!el.matches('button, [role="button"]')) continue;
    if ((el as HTMLButtonElement).disabled || el.closest("[data-fastapply-ui]")) continue;
    const name = buttonName(el);
    if (!ADD_RE.test(name) || name.length > 60 || !visible(el)) continue;
    let kind = kindOf(name.replace(ADD_RE, ""));
    let section: Element | null = null;
    if (kind) section = sectionFor(el, kind);
    else if (BARE_ADD_RE.test(name)) {
      // a bare "Add" / "Add another": the section heading names the kind
      for (const k of ["work", "education"] as const) {
        const s = sectionFor(el, k);
        const h = s ? firstHeading(s) : undefined;
        if (s && h && kindOf(h) === k) {
          kind = k;
          section = s;
          break;
        }
      }
    }
    if (!kind || !section) continue;
    if (found.some((r) => r.section === section || composedContains(r.section, section!) || composedContains(section!, r.section))) continue;
    found.push({ kind, button: el as HTMLElement, section });
  }
  return found;
}

const norm = (s: string): string => clean(s).toLowerCase();

/** Keys that identify an entry on the page; empty = nothing to fill. */
export function entryKeys(kind: RepeatKind, e: RepeaterPlanResponse["work"][number] | RepeaterPlanResponse["education"][number]): string[] {
  const raw = kind === "work"
    ? [(e as { title: string }).title, (e as { company: string }).company]
    : [(e as { school: string }).school, (e as { degree: string }).degree];
  return raw.map(norm).filter(Boolean);
}

/** Already on the page as a saved card or typed into the section's fields. */
export function entryPresent(keys: string[], sectionText: string, values: string[]): boolean {
  const hay = norm([sectionText, ...values].join(" "));
  return keys.length > 0 && keys.every((k) => hay.includes(k));
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = WAIT_MS): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await wait(100);
  }
}

function fieldsIn(section: Element): Element[] {
  return collectFields(section.ownerDocument).fields.filter((f) => composedContains(section, f));
}

const TEXTLIKE = new Set(["text", "textarea", "email", "tel", "url", "number", "date", "month", "select", "aria_combobox", "contenteditable"]);

function isBlank(signals: FieldSignal[]): boolean {
  const text = signals.filter((s) => TEXTLIKE.has(s.kind));
  return text.length > 0 && text.every((s) => !s.currentValue?.trim());
}

function findSave(section: Element): HTMLElement | null {
  for (const el of deepElements(section)) {
    if (el.matches('button, [role="button"]') && SAVE_RE.test(buttonName(el)) && visible(el)) return el as HTMLElement;
  }
  return null;
}

export interface RepeaterDeps {
  ats: AtsId;
  framePath: string;
  base: FillerDeps;
  send: (msg: Msg) => Promise<unknown>;
}

export async function runRepeaters(deps: RepeaterDeps, repeaters = findRepeaters(document)): Promise<RepeaterResult> {
  const result: RepeaterResult = { added: 0, filled: 0, failed: 0, stopped: [] };
  if (repeaters.length === 0) return result;
  let plan: RepeaterPlanResponse;
  try {
    plan = RepeaterPlanResponse.parse(await deps.send({ kind: "REPEATER_PLAN" }));
  } catch {
    return result;
  }
  if (!plan.enabled) return result;

  for (const rep of repeaters) {
    const entries = plan[rep.kind];
    const scan0 = scanDocument(document, { ats: deps.ats, framePath: deps.framePath });
    const inSection0 = scan0.signals.filter((s) => {
      const el = scan0.registry.get(s.ref);
      return el && composedContains(rep.section, el);
    });
    const text0 = deepText(rep.section);
    const values0 = inSection0.map((s) => s.currentValue ?? "");
    const missing = entries
      .map((e, i) => ({ i, keys: entryKeys(rep.kind, e) }))
      .filter((x) => x.keys.length > 0 && !entryPresent(x.keys, text0, values0))
      .slice(0, MAX_ENTRIES);

    for (const { i } of missing) {
      const outcome = await fillOneEntry(rep, i, deps, result);
      if (outcome !== "ok") {
        result.stopped.push({ kind: rep.kind, reason: outcome });
        break;
      }
    }
  }
  return result;
}

async function fillOneEntry(
  rep: Repeater,
  index: number,
  deps: RepeaterDeps,
  result: RepeaterResult,
): Promise<"ok" | string> {
  const prefix = rep.kind === "work" ? "work." : "education.";
  const scanSection = () => {
    const scan = scanDocument(document, { ats: deps.ats, framePath: deps.framePath });
    const sigs = scan.signals.filter((s) => {
      const el = scan.registry.get(s.ref);
      return el && composedContains(rep.section, el);
    });
    return { scan, sigs };
  };

  let { scan, sigs } = scanSection();
  let targets: FieldSignal[];
  if (sigs.length > 0 && isBlank(sigs)) {
    targets = sigs; // a blank entry is already open: use it
  } else {
    // an editor-style entry is open with someone's input in it: hands off
    if (findSave(rep.section)) return "an entry is open and partly filled. Finish or cancel it, then fill again";
    const before = new Set(fieldsIn(rep.section));
    const button = rep.button.isConnected ? rep.button : findRepeaters(document).find((r) => r.kind === rep.kind)?.button;
    if (!button) return "the Add button disappeared";
    clickWithoutSubmit(button);
    result.added++;
    const appeared = await waitFor(() => fieldsIn(rep.section).filter((f) => !before.has(f)).length > 0);
    if (!appeared) return "clicking Add showed no new fields";
    await wait(150); // let the framework finish rendering the entry
    ({ scan, sigs } = scanSection());
    targets = sigs.filter((s) => !before.has(scan.registry.get(s.ref)!));
  }
  if (targets.length === 0) return "no entry fields found";

  const indexed = targets.map((s) => ({ ...s, entryIndex: index }));
  let decisions: AutoDecisionsResponse["decisions"];
  try {
    const resp = AutoDecisionsResponse.parse(
      await deps.send({ kind: "MAP_SIGNALS", ats: deps.ats, signals: indexed }),
    );
    if (!resp.enabled || resp.locked) return "the vault is locked";
    decisions = resp.decisions;
  } catch {
    return "mapping failed";
  }
  const byRef = new Map(indexed.map((s) => [s.ref, s]));
  const instructions = decisions
    .filter((d) => (d.action === "fill" || d.action === "fill-amber") && d.canonical?.startsWith(prefix))
    .map((d) => decisionToInstruction(d, byRef.get(d.ref)!))
    .filter((x): x is NonNullable<typeof x> => x !== null);
  if (instructions.length === 0) return "nothing in the profile matched this entry's fields";

  const outcomes: FillOutcome[] = await executeInstructions(
    instructions,
    { ...deps.base, registry: scan.registry },
    { appendUndo: true },
  );
  const good = new Set(outcomes.filter((o) => o.ok && o.verified).map((o) => o.ref));
  result.filled += good.size;
  result.failed += outcomes.length - good.size;

  const save = findSave(rep.section);
  if (!save) return "ok"; // inline entries: nothing to commit

  const allGood = good.size === outcomes.length;
  // read the live state: ticking "I currently work here" can disable or
  // un-require the end date after the scan
  const requiredEmpty = indexed.some((s) => {
    if (!s.required || !TEXTLIKE.has(s.kind) || good.has(s.ref)) return false;
    const el = scan.registry.get(s.ref) as HTMLInputElement | undefined;
    if (!el?.isConnected || el.disabled || !visible(el)) return false;
    const stillRequired = el.required || el.getAttribute("aria-required") === "true";
    return stillRequired && !(el.value ?? el.textContent ?? "").trim();
  });
  if (!allGood || requiredEmpty) return "an entry needs your review before it can be saved";

  const entryEls = indexed.map((s) => scan.registry.get(s.ref)!).filter(Boolean);
  clickWithoutSubmit(save);
  const closed = await waitFor(() => entryEls.every((el) => !el.isConnected || !visible(el)));
  return closed ? "ok" : "the entry didn't save. Check it for errors";
}
