// @vitest-environment jsdom
//
// End-to-end (headless) test of the auto-detect → widget flow: fixture DOM in,
// mocked chrome APIs, real scanner/classifier/mapper — asserts the widget host
// actually lands in the page. If this passes, "no widget" in the field is an
// injection/permission problem, not a code problem.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { emptyProfile } from "@shared/types";
import { mapFields } from "@shared/mapper";
import { scanDocument } from "../src/content/scan/scanner";

const fixtureHtml = readFileSync(
  join(__dirname, "..", "fixtures", "generic-basic", "page.html"),
  "utf8",
);

function installChromeMock(sentMessages: unknown[]) {
  const profile = emptyProfile();
  profile.basics = { firstName: "Ada", lastName: "L", email: "a@b.c", phone: "1", pronouns: "" };

  (globalThis as Record<string, unknown>).chrome = {
    runtime: {
      sendMessage: vi.fn(async (msg: { kind?: string; signals?: never[]; ats?: never }) => {
        sentMessages.push(msg);
        if (msg?.kind === "AUTO_DETECTED") {
          // behave like the SW: run the real mapper on the reported signals
          const decisions = mapFields((msg.signals ?? []) as never[], {
            ats: (msg.ats ?? "generic") as never,
            profile,
            savedAnswers: [],
            documents: [],
            dateFormatHint: "MM/DD/YYYY",
          });
          return { enabled: true, locked: false, decisions };
        }
        return { ok: true };
      }),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
      },
    },
  };
}

describe("widget auto-detect flow (headless)", () => {
  let getClientRectsSpy: ReturnType<typeof vi.spyOn>;
  let rectSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    document.documentElement.innerHTML = fixtureHtml;
    sessionStorage.clear();
    // jsdom has no layout — pretend everything has a box
    getClientRectsSpy = vi
      .spyOn(Element.prototype, "getClientRects")
      .mockReturnValue([{}] as unknown as DOMRectList);
    // …and a real-looking box: the visibility gate rejects 0×0 text boxes
    rectSpy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue({ x: 10, y: 10, left: 10, top: 10, width: 200, height: 30, right: 210, bottom: 40, toJSON() {} } as DOMRect);
    vi.useFakeTimers();
  });

  afterEach(() => {
    getClientRectsSpy.mockRestore();
    rectSpy.mockRestore();
    delete (globalThis as { navigation?: unknown }).navigation;
    history.replaceState(null, "", "/");
    vi.useRealTimers();
    vi.resetModules();
    document.querySelector("[data-fastapply-ui]")?.remove();
  });

  it("renders the widget host on the generic fixture", async () => {
    const sent: unknown[] = [];
    installChromeMock(sent);
    const { initAutoDetect } = await import("../src/content/widget");

    const { registry } = scanDocument(document, { ats: "generic", framePath: "top" });
    await initAutoDetect({
      ats: "generic",
      framePath: "top",
      fillerDeps: {
        registry,
        pauseObserver: () => {},
        resumeObserver: () => {},
      },
      setRegistry: () => {},
    });

    // detection is delayed ~900ms for SPAs
    await vi.advanceTimersByTimeAsync(1200);

    const detected = sent.find(
      (m) => (m as { kind?: string }).kind === "AUTO_DETECTED",
    ) as { isApplication?: boolean } | undefined;
    expect(detected, "AUTO_DETECTED was never sent — detection failed").toBeDefined();
    expect(detected?.isApplication).toBe(true);

    const host = document.querySelector("[data-fastapply-ui]");
    expect(host, "widget host element missing from the page").not.toBeNull();
    expect(sessionStorage.getItem("fa.peeked")).toBe("1");
  });

  // ---- same-document (SPA) navigations ------------------------------------

  const detections = (sent: unknown[]) => sent.filter((m) => (m as { kind?: string }).kind === "AUTO_DETECTED").length;
  const LIST_PAGE = "<head><title>Jobs</title></head><body><main><h1>Open roles</h1><a href='/apply'>Engineer</a></main></body>";

  async function startWidget(sent: unknown[]) {
    installChromeMock(sent);
    const { initAutoDetect } = await import("../src/content/widget");
    let registry = new Map<string, Element>();
    await initAutoDetect({
      ats: "generic",
      framePath: "top",
      fillerDeps: { get registry() { return registry; }, pauseObserver: () => {}, resumeObserver: () => {} },
      setRegistry: (r) => { registry = r; },
    });
  }

  it("detects the application form after a pushState from a job list, even with the redetect budget spent", async () => {
    document.documentElement.innerHTML = LIST_PAGE;
    const sent: unknown[] = [];
    await startWidget(sent);
    // the list page churns: burn the mutation-redetect budget (5 rounds)
    for (let i = 0; i < 6; i++) {
      document.body.appendChild(document.createElement("div"));
      await vi.advanceTimersByTimeAsync(1600);
    }
    expect(detections(sent)).toBe(0);
    // the SPA swaps in the application form without a reload
    document.documentElement.innerHTML = fixtureHtml;
    history.pushState(null, "", "/jobs/1/apply");
    await vi.advanceTimersByTimeAsync(2000); // 1s URL check (no Navigation API in jsdom) + 900ms render wait
    expect(detections(sent)).toBe(1);
    expect(document.querySelector("[data-fastapply-ui]")).not.toBeNull();
  });

  it("uses the Navigation API's navigate event when present", async () => {
    const nav = new EventTarget();
    (globalThis as { navigation?: unknown }).navigation = nav;
    document.documentElement.innerHTML = LIST_PAGE;
    const sent: unknown[] = [];
    await startWidget(sent);
    await vi.advanceTimersByTimeAsync(1200);
    document.documentElement.innerHTML = fixtureHtml;
    history.pushState(null, "", "/jobs/2/apply");
    nav.dispatchEvent(new Event("navigate"));
    await vi.advanceTimersByTimeAsync(950); // no 1s polling on this path
    expect(detections(sent)).toBe(1);
  });

  it("keeps the widget when only the query changes and the form is still there", async () => {
    const sent: unknown[] = [];
    await startWidget(sent);
    await vi.advanceTimersByTimeAsync(1200);
    const host = document.querySelector("[data-fastapply-ui]");
    expect(host).not.toBeNull();
    history.replaceState(null, "", "/?step=2");
    await vi.advanceTimersByTimeAsync(2000);
    expect(detections(sent)).toBe(1);
    expect(document.querySelector("[data-fastapply-ui]")).toBe(host);
  });

  it("forgets the old form and detects the new one when the SPA replaces it", async () => {
    const sent: unknown[] = [];
    await startWidget(sent);
    await vi.advanceTimersByTimeAsync(1200);
    expect(detections(sent)).toBe(1);
    // next job: the router unmounts the old form and mounts a new one
    document.querySelector("form")!.replaceWith(document.querySelector("form")!.cloneNode(true));
    history.pushState(null, "", "/jobs/3/apply");
    await vi.advanceTimersByTimeAsync(2000);
    expect(detections(sent)).toBe(2);
    expect(document.querySelectorAll("[data-fastapply-ui]")).toHaveLength(1);
  });
});
