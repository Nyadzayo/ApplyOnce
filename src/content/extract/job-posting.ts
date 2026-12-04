import type { AtsId } from "@shared/types";
import { resolveJobPosting, type JobPageInputs, type JobPosting, type StructuredJob } from "@shared/job-posting";

// Job posting extraction, the DOM half: gather raw signals from the page and
// hand them to the pure resolver in @shared/job-posting. Read-only; never
// parses page HTML into DOM (JSON-LD descriptions are stripped as strings).

const MAX_LD_SCRIPTS = 10;
const MAX_LD_BYTES = 512 * 1024;

const squash = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();
const meta = (doc: Document, prop: string): string | undefined =>
  squash(doc.querySelector(`meta[property="${prop}"], meta[name="${prop}"]`)?.getAttribute("content")) || undefined;

// Not aria-hidden/inert: SPAs set those on the whole page behind an open
// application modal (recruitee-bunq), and the job heading is still the page's.
const hiddenOrOurs = (el: Element): boolean => !!el.closest("[data-fastapply-ui], [hidden], template");

function jsonLdScripts(doc: Document): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).slice(0, MAX_LD_SCRIPTS)) {
    const text = s.textContent ?? "";
    bytes += text.length;
    if (bytes > MAX_LD_BYTES) break;
    out.push(text);
  }
  return out;
}

/** Schema.org Microdata: the first [itemtype=…JobPosting] scope. */
function microdata(doc: Document): StructuredJob | undefined {
  const scope = doc.querySelector('[itemscope][itemtype$="schema.org/JobPosting" i], [itemscope][itemtype$="schema.org/JobPosting/" i]');
  if (!scope) return undefined;
  const prop = (name: string, within: Element = scope): string | undefined => {
    const el = within.querySelector(`[itemprop~="${name}"]`);
    if (!el) return undefined;
    return squash(el.getAttribute("content") ?? (el instanceof HTMLMetaElement ? "" : el.textContent)) || undefined;
  };
  const org = scope.querySelector('[itemprop~="hiringOrganization"]');
  const loc = scope.querySelector('[itemprop~="jobLocation"]');
  const locText = loc
    ? [prop("addressLocality", loc), prop("addressRegion", loc), prop("addressCountry", loc)].filter(Boolean).join(", ") || squash(loc.textContent)
    : undefined;
  return {
    role: prop("title"),
    company: org ? (prop("name", org) ?? (squash(org.getAttribute("content") ?? org.textContent) || undefined)) : undefined,
    location: locText || undefined,
    description: prop("description")?.slice(0, 6000),
  };
}

/** querySelectorAll across the document and its open shadow roots, in tree order. */
function deepQueryAll(doc: Document, selector: string): Element[] {
  const out: Element[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let n = walker.nextNode() as Element | null; n; n = walker.nextNode() as Element | null) {
      if (n.matches(selector)) out.push(n);
      if (n.shadowRoot) visit(n.shadowRoot);
    }
  };
  visit(doc);
  return out;
}

function headingTexts(doc: Document, selector: string, limit: number): string[] {
  return deepQueryAll(doc, selector)
    .filter((h) => !hiddenOrOurs(h))
    .map((h) => squash(h.textContent))
    .filter(Boolean)
    .slice(0, limit);
}

/**
 * Description from the DOM when the page has no structured one: the longest
 * job-description-like block that isn't the form itself (behaviour carried
 * over unchanged from the v0.3 widget).
 */
export function domJobDescription(doc: Document): string | undefined {
  const candidates = doc.querySelectorAll(
    "main, article, [class*='description' i], [id*='description' i], [class*='job-detail' i]",
  );
  let best = "";
  for (const el of Array.from(candidates)) {
    if (el.closest("[data-fastapply-ui]") || el.querySelector("input,select,textarea")) continue;
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text.length > best.length) best = text;
  }
  if (best.length < 200) return undefined;
  return best.slice(0, 6000);
}

export function collectJobPageInputs(doc: Document, url: string, ats: AtsId): JobPageInputs {
  const h1s = headingTexts(doc, "h1", 3);
  return {
    url,
    ats,
    title: squash(doc.title),
    ogTitle: meta(doc, "og:title"),
    ogSiteName: meta(doc, "og:site_name"),
    headings: [...h1s, ...headingTexts(doc, "h2", 4)],
    h1s,
    jsonLd: jsonLdScripts(doc),
    microdata: microdata(doc),
    domDescription: domJobDescription(doc),
  };
}

export function extractJobPosting(doc: Document, url: string, ats: AtsId): JobPosting {
  return resolveJobPosting(collectJobPageInputs(doc, url, ats));
}
