import { describe, expect, it } from "vitest";
import { htmlToText, jobFromJsonLd, pageContextFrom, resolveJobPosting, type JobPageInputs } from "@shared/job-posting";
import { extractJobPosting } from "../src/content/extract/job-posting";

const inputs = (over: Partial<JobPageInputs>): JobPageInputs => ({
  url: "https://example.com/careers/123",
  ats: "generic",
  title: "",
  headings: [],
  h1s: [],
  jsonLd: [],
  ...over,
});

const page = (head: string, body: string): Document =>
  new DOMParser().parseFromString(`<!doctype html><html><head>${head}</head><body>${body}</body></html>`, "text/html");

describe("jobFromJsonLd", () => {
  it("reads a plain JobPosting", () => {
    const ld = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "JobPosting",
      title: "Staff Engineer",
      hiringOrganization: { "@type": "Organization", name: "Acme &amp; Co" },
      jobLocation: { "@type": "Place", address: { addressLocality: "Berlin", addressCountry: "DE" } },
      description: "<p>Build things.</p><ul><li>Rust</li><li>Go</li></ul>",
    });
    expect(jobFromJsonLd([ld])).toEqual({
      role: "Staff Engineer",
      company: "Acme & Co",
      location: "Berlin, DE",
      description: "Build things.\n\n- Rust\n\n- Go",
    });
  });

  it("finds the posting inside @graph, top-level arrays and mainEntity", () => {
    const graph = JSON.stringify({ "@graph": [{ "@type": "WebPage" }, { "@type": "JobPosting", title: "A" }] });
    const arr = JSON.stringify([{ "@type": "Organization" }, { "@type": ["Thing", "JobPosting"], title: "B" }]);
    const main = JSON.stringify({ "@type": "WebPage", mainEntity: { "@type": "http://schema.org/JobPosting", title: "C" } });
    expect(jobFromJsonLd([graph])?.role).toBe("A");
    expect(jobFromJsonLd([arr])?.role).toBe("B");
    expect(jobFromJsonLd([main])?.role).toBe("C");
  });

  it("skips malformed scripts and non-postings, never throws", () => {
    expect(jobFromJsonLd(["{not json", JSON.stringify({ "@type": "Organization", name: "X" })])).toBeUndefined();
    expect(jobFromJsonLd(["{bad", JSON.stringify({ "@type": "JobPosting", title: "Later" })])?.role).toBe("Later");
  });

  it("remote postings without an address read as Remote", () => {
    expect(jobFromJsonLd([JSON.stringify({ "@type": "JobPosting", title: "X", jobLocationType: "TELECOMMUTE" })])?.location).toBe("Remote");
  });
});

describe("htmlToText", () => {
  it("keeps block breaks, decodes entities, drops script/style", () => {
    expect(htmlToText("<h2>About</h2><p>We&#39;re &quot;hiring&quot;</p><script>alert(1)</script><style>p{}</style>"))
      .toBe("About\nWe're \"hiring\"");
  });
});

describe("resolveJobPosting: precision guards", () => {
  it("structured data beats the title", () => {
    const job = resolveJobPosting(inputs({
      title: "Careers | Something else",
      jsonLd: [JSON.stringify({ "@type": "JobPosting", title: "Data Engineer", hiringOrganization: "Initech" })],
    }));
    expect(job).toMatchObject({ role: "Data Engineer", company: "Initech", source: { role: "jsonld", company: "jsonld" } });
  });

  it("a heading only counts as the role when the title contains it", () => {
    const job = resolveJobPosting(inputs({ title: "Initech Careers", headings: ["Welcome to our team"], h1s: [] }));
    expect(job.role).toBeUndefined();
  });

  it("a heading that is the company (matches the URL slug) is not the role", () => {
    const job = resolveJobPosting(inputs({
      url: "https://jobs.lever.co/acme/123/apply",
      ats: "lever",
      title: "Acme - Frontend Engineer - Platform",
      headings: ["Acme", "Frontend Engineer - Platform"],
      h1s: ["Acme"],
    }));
    expect(job).toMatchObject({ role: "Frontend Engineer - Platform", company: "Acme" });
  });

  it('"Apply - <role>" titles: the noise word is never the role or the company the role', () => {
    const job = resolveJobPosting(inputs({ title: "Apply - Account Executive, Channel", headings: [], h1s: [] }));
    expect(job.role).not.toBe("Apply");
    expect(job.company).toBeUndefined();
  });

  it('"<Company> Careers" yields the company only when the URL agrees', () => {
    expect(resolveJobPosting(inputs({ url: "https://careers.initech.com/jobs/1", title: "Initech Careers" })).company).toBe("Initech");
    expect(resolveJobPosting(inputs({ url: "https://example.org/jobs/1", title: "Initech Careers" })).company).toBeUndefined();
  });

  it("an ATS-branded site name is never the company", () => {
    const job = resolveJobPosting(inputs({ url: "https://ats.rippling.com/rippling/jobs/1", ogSiteName: "Rippling Recruiting" }));
    expect(job.company).toBeUndefined();
  });

  it("short descriptions are dropped (under 200 chars is not a JD)", () => {
    expect(resolveJobPosting(inputs({ domDescription: "short" })).description).toBeUndefined();
  });
});

describe("extractJobPosting (DOM)", () => {
  it("reads JSON-LD from the page", () => {
    const doc = page(
      `<title>Jobs</title><script type="application/ld+json">${JSON.stringify({ "@graph": [{ "@type": "JobPosting", title: "QA Lead", hiringOrganization: { name: "Globex" } }] })}</script>`,
      "<h1>Something</h1>",
    );
    expect(extractJobPosting(doc, "https://globex.example/jobs/9", "generic")).toMatchObject({ role: "QA Lead", company: "Globex" });
  });

  it("reads Microdata", () => {
    const doc = page(
      "<title>Jobs</title>",
      `<div itemscope itemtype="https://schema.org/JobPosting">
         <h1 itemprop="title">Site Reliability Engineer</h1>
         <div itemprop="hiringOrganization" itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Umbrella</span></div>
         <div itemprop="jobLocation" itemscope><span itemprop="addressLocality">Lisbon</span><span itemprop="addressCountry">PT</span></div>
       </div>`,
    );
    expect(extractJobPosting(doc, "https://umbrella.example/jobs/1", "generic")).toMatchObject({
      role: "Site Reliability Engineer",
      company: "Umbrella",
      location: "Lisbon, PT",
      source: { role: "microdata", company: "microdata", location: "microdata" },
    });
  });

  it("reads headings inside open shadow roots and behind an aria-hidden modal backdrop", () => {
    const doc = page("<title>Platform Engineer at Hooli | Hooli Careers</title>", '<div id="app" aria-hidden="true" inert></div>');
    const host = doc.getElementById("app")!;
    host.attachShadow({ mode: "open" }).innerHTML = "<h1>Platform Engineer</h1>";
    expect(extractJobPosting(doc, "https://careers.hooli.example/p/1", "generic")).toMatchObject({ role: "Platform Engineer", company: "Hooli" });
  });

  it("ignores our own widget's headings", () => {
    const doc = page("<title>Hooli Careers</title>", '<div data-fastapply-ui><h1>Platform Engineer</h1></div>');
    expect(extractJobPosting(doc, "https://example.org/x", "generic").role).toBeUndefined();
  });
});

describe("pageContextFrom", () => {
  it("prefers the structured posting, falls back to the title parse", () => {
    expect(pageContextFrom({ role: "R", company: "C", source: {} }, "Job Application for X at Y", "greenhouse")).toEqual({ role: "R", company: "C" });
    expect(pageContextFrom(undefined, "Job Application for X at Y", "greenhouse")).toEqual({ role: "X", company: "Y" });
    expect(pageContextFrom({ role: "R", source: {} }, "Job Application for X at Y", "greenhouse")).toEqual({ role: "R", company: "Y" });
  });
});
