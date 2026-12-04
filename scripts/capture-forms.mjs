// Capture real job application forms for the form eval (PLAN.md Phase 0:
// "SingleFile captures of real postings"). Opens each URL in Chromium, clicks
// through to the application form when the posting page doesn't show it,
// picks the frame that holds the form (career sites embed Greenhouse in an
// iframe), strips scripts (keeping JSON-LD data)/styles/images and saves the DOM, shadow roots
// included, to fixtures/real/<slug>/page.html with a meta.json beside it.
//
//   node scripts/capture-forms.mjs fixtures/real/SOURCES.json [slug...]
//
// Draft the answer key afterwards: npm run golden:draft. Only public postings
// that need no account are captured; nothing about the user is sent anywhere.

import { chromium } from "playwright";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , sourcesPath = "fixtures/real/SOURCES.json", ...only] = process.argv;
const sources = JSON.parse(readFileSync(sourcesPath, "utf8")).filter((s) => only.length === 0 || only.includes(s.slug));
const outRoot = dirname(sourcesPath);

const APPLY_RE = /^\s*(apply( now| for this (job|position|role))?|i[’']?m interested|start (your )?application)\s*$/i;

/** Form controls a person would fill, counted in one frame (shadow roots included). */
function countControls() {
  let n = 0;
  const walk = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (el.matches("select, textarea, [role=combobox], [role=listbox], input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=search])")) n++;
    }
  };
  walk(document);
  return n;
}

async function bestFrame(page) {
  let best = { frame: page.mainFrame(), n: -1 };
  for (const frame of page.frames()) {
    const n = await frame.evaluate(countControls).catch(() => -1);
    if (n > best.n) best = { frame, n };
  }
  return best;
}

/** Serialize the frame's DOM with open shadow roots as declarative <template shadowrootmode>. */
function serialize() {
  const roots = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) {
        roots.push(el.shadowRoot);
        walk(el.shadowRoot);
      }
    }
  };
  walk(document);
  for (const r of [document, ...roots]) {
    // JSON-LD stays: inert structured data (schema.org JobPosting), never
    // executed, and the job-posting extractor's strongest source
    for (const el of r.querySelectorAll('script:not([type="application/ld+json"]), style, link, noscript, img, picture, video, source, svg, meta[http-equiv]')) el.remove();
    // hidden inputs carry CSRF and session tokens; the scanner never fills them
    for (const el of r.querySelectorAll("input[type=hidden]")) el.setAttribute("value", "");
    for (const el of r.querySelectorAll("meta[name*=token i], meta[name*=csrf i]")) el.remove();
    // one-time tokens also ride in form actions and links (embedded boards)
    for (const el of r.querySelectorAll("[action*=token i], [href*=token i]")) {
      const attr = el.hasAttribute("action") ? "action" : "href";
      el.setAttribute(attr, el.getAttribute(attr).split("?")[0]);
    }
  }
  const html = document.documentElement.getHTML
    ? document.documentElement.getHTML({ shadowRoots: roots })
    : document.documentElement.innerHTML;
  return `<!doctype html>\n<html lang="${document.documentElement.lang}">${html}</html>\n`;
}

const browser = await chromium.launch();
const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 1800 } });
const results = [];
for (const s of sources) {
  const page = await context.newPage();
  try {
    await page.goto(s.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    let { frame, n } = await bestFrame(page);
    if (n < 4) {
      // a posting page: follow its Apply button
      const button = page.getByRole("link", { name: APPLY_RE }).or(page.getByRole("button", { name: APPLY_RE })).first();
      if (await button.count()) {
        // follow links by URL: some open the form in a new tab
        const href = await button.getAttribute("href").catch(() => null);
        if (href && !href.startsWith("#")) await page.goto(new URL(href, page.url()).href, { waitUntil: "domcontentloaded", timeout: 45_000 });
        else await button.click({ timeout: 10_000 }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(1500);
        ({ frame, n } = await bestFrame(page));
      }
    }
    if (n < 2) throw new Error(`no application form found (${n} controls)`);
    const html = await frame.evaluate(serialize);
    const dir = join(outRoot, s.slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "page.html"), html);
    // keep the address but drop query strings: embeds carry one-time tokens
    const clean = new URL(frame.url());
    for (const k of [...clean.searchParams.keys()]) if (!["for", "gh_jid"].includes(k)) clean.searchParams.delete(k);
    const meta = { url: clean.href, source: s.url, platform: s.platform, capturedAt: new Date().toISOString().slice(0, 10), controls: n };
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
    results.push(`${s.slug.padEnd(28)} ${String(n).padStart(3)} controls  ${(html.length / 1024).toFixed(0)} KB  ${frame.url().slice(0, 70)}`);
  } catch (e) {
    results.push(`${s.slug.padEnd(28)} FAILED: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
  } finally {
    await page.close();
  }
}
await browser.close();
console.log(results.join("\n"));
