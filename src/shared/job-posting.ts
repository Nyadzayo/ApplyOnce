import { z } from "zod";
import type { AtsId } from "./types";
import { parseJobPageTitle, type PageContext } from "./page-context";

// Job posting extraction, the pure half (Phase 1, universal page extraction).
// The content script gathers raw page signals (JobPageInputs); this module
// resolves them into {role, company, location, description}, field by field,
// strongest source first:
//
//   JSON-LD JobPosting (incl. @graph) → Microdata → visible heading that the
//   page title agrees with → title / og:title parsing
//
// Precision beats recall (CLAUDE.md rule 3): weak sources only count when a
// second signal agrees (a heading must appear in the title; a site name or a
// bare "<Company> Careers" title must match the URL). Unsure → undefined.

export const JobSource = z.enum(["jsonld", "microdata", "heading", "title", "site"]);
export type JobSource = z.infer<typeof JobSource>;

export const JobPosting = z.object({
  role: z.string().max(300).optional(),
  company: z.string().max(200).optional(),
  location: z.string().max(300).optional(),
  description: z.string().max(6000).optional(),
  source: z
    .object({
      role: JobSource.optional(),
      company: JobSource.optional(),
      location: JobSource.optional(),
      description: z.enum(["jsonld", "microdata", "dom"]).optional(),
    })
    .default({}),
});
export type JobPosting = z.infer<typeof JobPosting>;

export interface StructuredJob {
  role?: string;
  company?: string;
  location?: string;
  /** plain text, tags already stripped */
  description?: string;
}

export interface JobPageInputs {
  url: string;
  ats: AtsId;
  title: string;
  ogTitle?: string;
  ogSiteName?: string;
  /** h1 texts, then h2 texts, in document order (a handful) */
  headings: string[];
  /** the h1 texts alone */
  h1s: string[];
  /** raw textContent of each <script type="application/ld+json"> */
  jsonLd: string[];
  microdata?: StructuredJob;
  /** DOM-heuristic description, used when no structured one exists */
  domDescription?: string;
}

const squash = (s: string | undefined | null): string => (s ?? "").replace(/\s+/g, " ").trim();
/** compare form: case, whitespace and HTML-entity-insensitive */
const norm = (s: string): string => decodeEntities(squash(s)).toLowerCase();

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * HTML (JSON-LD descriptions are HTML strings) → plain text with line breaks
 * kept at block boundaries. String-only on purpose: no DOM parsing of page
 * content, so no HTML sink is ever involved (Trusted Types-safe).
 */
export function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(withBreaks)
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== ""))
    .join("\n")
    .trim();
}

// ---------------------------------------------------------------------------
// JSON-LD

const isJobPostingType = (t: unknown): boolean =>
  typeof t === "string" ? /(^|\/)JobPosting$/i.test(t) : Array.isArray(t) && t.some(isJobPostingType);

/** Every object in a JSON-LD document: top-level arrays, @graph, mainEntity. */
function* ldNodes(v: unknown, depth = 0): Generator<Record<string, unknown>> {
  if (depth > 4 || v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) yield* ldNodes(x, depth + 1);
    return;
  }
  const o = v as Record<string, unknown>;
  yield o;
  if (o["@graph"]) yield* ldNodes(o["@graph"], depth + 1);
  if (o.mainEntity) yield* ldNodes(o.mainEntity, depth + 1);
}

const textOf = (v: unknown): string | undefined => {
  if (typeof v === "string") return squash(decodeEntities(v)) || undefined;
  if (Array.isArray(v)) return textOf(v[0]);
  if (v && typeof v === "object" && "name" in v) return textOf((v as { name: unknown }).name);
  return undefined;
};

function ldLocation(v: unknown): string | undefined {
  const places = Array.isArray(v) ? v : [v];
  const out: string[] = [];
  for (const p of places.slice(0, 3)) {
    if (!p || typeof p !== "object") continue;
    const addr = (p as Record<string, unknown>).address;
    if (typeof addr === "string") {
      out.push(squash(addr));
      continue;
    }
    if (addr && typeof addr === "object") {
      const a = addr as Record<string, unknown>;
      const parts = [a.addressLocality, a.addressRegion, textOf(a.addressCountry)]
        .map((x) => (typeof x === "string" ? squash(x) : ""))
        .filter(Boolean);
      if (parts.length) out.push(parts.join(", "));
    } else {
      const name = textOf(p);
      if (name) out.push(name);
    }
  }
  return out.length ? [...new Set(out)].join(" · ") : undefined;
}

export function jobFromJsonLd(scripts: string[]): StructuredJob | undefined {
  for (const raw of scripts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue; // malformed JSON-LD is common; skip, never throw
    }
    for (const node of ldNodes(parsed)) {
      if (!isJobPostingType(node["@type"])) continue;
      const remote = /TELECOMMUTE/i.test(String(node.jobLocationType ?? ""));
      const location = ldLocation(node.jobLocation) ?? (remote ? "Remote" : undefined);
      const description = typeof node.description === "string" ? htmlToText(node.description) : undefined;
      return {
        role: textOf(node.title),
        company: textOf(node.hiringOrganization),
        location,
        description: description || undefined,
      };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Title / heading agreement

/** "Application: X", "Apply for X", "Job Application for X" → X */
const HEADING_PREFIX = /^(job application for|application(?: for)?:?|apply(?: now)? for:?)\s+/i;
const TITLE_NOISE = /^(careers?|jobs?|job board|apply|application|hiring|open positions?)$/i;
const SEPARATORS = /^[\s\-–—|·@:,]+|[\s\-–—|·@:,]+$/g;

/** Words that make a lone h1 read as a job title (wider than the title parser's list). */
const ROLE_HINT =
  /\b(engineer|developer|manager|director|analyst|designer|scientist|consultant|lead|intern|architect|specialist|officer|head|vp|president|recruiter|marketer|accountant|nurse|teacher|writer|associate|coordinator|administrator|executive|representative|strategist|technician|assistant|fellowship|graduate|apprentice)\b/i;

const cleanHeading = (h: string): string => squash(decodeEntities(h)).replace(HEADING_PREFIX, "");

/**
 * A heading the page title also contains: the title confirms it's the role.
 * Not the company's own name (Lever pages head with the logo text): a
 * heading that matches the URL's company slug is skipped.
 */
function headingRole(headings: string[], titles: string[], url: string): string | undefined {
  const haystacks = titles.map(norm).filter(Boolean);
  for (const h of headings) {
    const role = cleanHeading(h);
    if (role.length < 3 || role.length > 200) continue;
    if (agreesWithUrl(role, url)) continue;
    if (haystacks.some((t) => t.includes(role.toLowerCase()))) return role;
  }
  return undefined;
}

/** The page's only h1, when it reads as a job title and the title offered none. */
function loneH1Role(h1s: string[], url: string): string | undefined {
  const nonEmpty = h1s.map(cleanHeading).filter(Boolean);
  if (nonEmpty.length !== 1) return undefined;
  const role = nonEmpty[0]!;
  return role.length >= 3 && role.length <= 120 && ROLE_HINT.test(role) && !agreesWithUrl(role, url) ? role : undefined;
}

/** Title minus the role and the "Job Application for"/"at"/"@"/"| X Careers" glue. */
function companyFromTitleRemainder(title: string, role: string): string | undefined {
  const t = squash(decodeEntities(title));
  const i = t.toLowerCase().indexOf(role.toLowerCase());
  if (i < 0) return undefined;
  const rest = `${t.slice(0, i)} | ${t.slice(i + role.length)}`
    .replace(/^job application for\b/i, "")
    .replace(/(^|\s)(at|@)\s/gi, " | ");
  const segments = rest
    .split(/\s[-–—|·]\s|\s\|\s|\|/)
    .map((s) => s.replace(SEPARATORS, "").trim())
    .filter((s) => s && !TITLE_NOISE.test(s));
  const first = segments[0];
  return first && first.length <= 80 ? first : undefined;
}

/** Hostname labels + first path segment, compare form (no spaces/punctuation). */
function urlTokens(url: string): string[] {
  try {
    const u = new URL(url);
    const host = u.hostname.split(".").filter((l) => !/^(www|jobs?|careers?|apply|boards?|job-boards|ats|com|co|io|org|net)$/.test(l));
    const seg = u.pathname.split("/").filter(Boolean)[0] ?? "";
    return [...host, seg].map((x) => x.toLowerCase().replace(/[^a-z0-9]/g, "")).filter((x) => x.length >= 2);
  } catch {
    return [];
  }
}
const agreesWithUrl = (name: string, url: string): boolean => {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return n.length >= 2 && urlTokens(url).some((tok) => tok === n || tok.startsWith(n) || n.startsWith(tok));
};

const ATS_BRANDS = /\b(recruiting|greenhouse|lever|ashby|workable|recruitee|rippling|smartrecruiters|workday|icims|jobvite|teamtailor|personio|bamboohr)\b/i;

// ---------------------------------------------------------------------------

export function resolveJobPosting(inp: JobPageInputs): JobPosting {
  const ld = jobFromJsonLd(inp.jsonLd) ?? {};
  const md = inp.microdata ?? {};
  const out: JobPosting = { source: {} };
  const set = <K extends "role" | "company" | "location">(k: K, v: string | undefined, src: JobSource): boolean => {
    const val = squash(v);
    if (!val || out[k]) return !!out[k];
    out[k] = val.slice(0, k === "company" ? 200 : 300);
    out.source[k] = src;
    return true;
  };

  // role
  const parsed: PageContext = parseJobPageTitle(decodeEntities(inp.title || inp.ogTitle || ""), inp.ats);
  // "Apply - <role>": the parser can't tell glue from role, so a noise-word
  // role means the whole parse is unreliable (its "company" is the role)
  const fromTitle: PageContext = parsed.role && TITLE_NOISE.test(parsed.role) ? {} : parsed;
  set("role", ld.role, "jsonld") ||
    set("role", md.role, "microdata") ||
    set("role", headingRole(inp.headings, [inp.title, inp.ogTitle ?? ""], inp.url), "heading") ||
    set("role", fromTitle.role, "title") ||
    set("role", loneH1Role(inp.h1s, inp.url), "heading");

  // company
  set("company", ld.company, "jsonld") || set("company", md.company, "microdata");
  if (!out.company && out.role) {
    for (const t of [inp.title, inp.ogTitle]) {
      if (t && set("company", companyFromTitleRemainder(t, out.role), "title")) break;
    }
  }
  if (!out.company && fromTitle.company && out.source.role === "title") set("company", fromTitle.company, "title");
  if (!out.company && inp.ogSiteName && !ATS_BRANDS.test(inp.ogSiteName) && agreesWithUrl(inp.ogSiteName, inp.url)) {
    set("company", inp.ogSiteName, "site");
  }
  if (!out.company) {
    // "<Company> Careers" with no role in the title: only when the URL agrees
    const bare = squash(decodeEntities(inp.title)).replace(/\s*[-–—|·]?\s*(careers?|jobs?)$/i, "");
    if (bare && bare !== squash(inp.title) && agreesWithUrl(bare, inp.url)) set("company", bare, "site");
  }
  // a company that is just the role again is a parse error, not a company
  if (out.company && out.role && norm(out.company) === norm(out.role)) {
    delete out.company;
    delete out.source.company;
  }

  // location
  set("location", ld.location, "jsonld") || set("location", md.location, "microdata");

  // description
  const desc = ld.description ? { text: ld.description, src: "jsonld" as const }
    : md.description ? { text: md.description, src: "microdata" as const }
    : inp.domDescription ? { text: inp.domDescription, src: "dom" as const }
    : undefined;
  if (desc && desc.text.length >= 200) {
    out.description = desc.text.slice(0, 6000);
    out.source.description = desc.src;
  }
  return out;
}

/** The {company}/{role} template context: structured posting first, title parse as fallback. */
export function pageContextFrom(job: JobPosting | undefined, title: string, ats: AtsId): PageContext {
  const t = parseJobPageTitle(title, ats);
  return { role: job?.role ?? t.role, company: job?.company ?? t.company };
}
