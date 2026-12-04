import { parseMsg, type Msg } from "@shared/messages";
import { getSettings } from "@storage/vault";
import { ensureOffscreen, offscreenRequest } from "./offscreen-bridge";
import { createJob, updateJob } from "./jobs";
import { computeDecisions, prepareFiles, repeaterPlan } from "./mapping";
import { appendFillLog } from "@storage/filllog";
import { getJob, setStatusByUrl, upsertJob } from "@storage/history";
import { pageContextFrom } from "@shared/job-posting";
import {
  HEARTBEAT_ALARM,
  getHoursSinceInstall,
  installGlobalErrorHandlers,
  markInstalledAt,
  sendHeartbeat,
  trackError,
  trackEvent,
  trackOnce,
} from "./telemetry";
import { hasOffscreen, hasSidePanel, openPanel } from "@shared/platform";

installGlobalErrorHandlers("sw");

// Stateless orchestrator (PLAN.md Part 1): message routing, job ids,
// content-script injection, offscreen lifecycle. No long-lived state here —
// the worker may be killed at any time.

// The classifier is on by default: fetch and cache its model right after
// install/update so the first fill does not wait for a download. Best-effort;
// the mapping path loads it lazily anyway.
async function warmClassifier(): Promise<void> {
  try {
    const settings = await getSettings();
    if (!settings.classifierEnabled) return;
    const resp = (await offscreenRequest({ kind: "CLASSIFIER_WARMUP" }, 10)) as { ok?: boolean; error?: string } | undefined;
    if (resp && !resp.ok) console.warn("classifier warmup failed:", resp.error);
  } catch (e) {
    console.warn("classifier warmup failed", e);
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  if (hasSidePanel()) {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  }
  void warmClassifier();
  void chrome.alarms?.create(HEARTBEAT_ALARM, {
    periodInMinutes: 60 * 24,
    delayInMinutes: 5,
  });
  const version = chrome.runtime.getManifest().version;
  if (details.reason === "install") {
    void markInstalledAt().then(() =>
      trackEvent("extension_installed", { version }),
    );
  } else if (details.reason === "update") {
    void trackEvent("extension_updated", { version });
  }
});

// Firefox has no openPanelOnActionClick: the toolbar click is a user gesture,
// so open the sidebar from action.onClicked. On Chrome the panel behaviour
// above handles the click and this listener never fires.
if (!hasSidePanel()) {
  chrome.action?.onClicked.addListener((tab) => {
    void openPanel(tab.id);
  });
}

// ---------------------------------------------------------------------------
// follow-up reminders: alarm fires → local notification → click opens the job
// ---------------------------------------------------------------------------

const REMIND_PREFIX = "fa.remind.";

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT_ALARM) {
    void sendHeartbeat();
    return;
  }
  if (!alarm.name.startsWith(REMIND_PREFIX)) return;
  void (async () => {
    const job = await getJob(alarm.name.slice(REMIND_PREFIX.length));
    if (!job) return;
    chrome.notifications.create(job.id, {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "Time to follow up",
      message: `${job.title || job.domain}. You planned to follow up on this application today.`,
      priority: 1,
    });
    void trackEvent("followup_notification_sent", {});
  })();
});

chrome.notifications?.onClicked.addListener((notificationId) => {
  void (async () => {
    const job = await getJob(notificationId);
    if (job) {
      void chrome.tabs.create({ url: job.url });
      void trackEvent("followup_notification_clicked", {});
    }
    chrome.notifications.clear(notificationId);
  })();
});

// keyboard shortcut → fill via the in-page widget
chrome.commands?.onCommand.addListener((command) => {
  if (command !== "fill-page") return;
  void (async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined) {
      chrome.tabs.sendMessage(tab.id, { kind: "SHORTCUT_FILL" } satisfies Msg).catch(() => {});
      void trackEvent("shortcut_used", { command });
    }
  })();
});

// ---------------------------------------------------------------------------
// content-script injection (activeTab + optional host permissions)
// ---------------------------------------------------------------------------

async function injectContent(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["content.js"],
  });
}

async function startScan(tabId: number): Promise<void> {
  const job = await createJob("SCAN", tabId);
  let url = "";
  let title = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    url = tab.url ?? "";
    title = tab.title ?? "";
  } catch {
    // url stays unknown without host access — cosmetic only
  }
  // announce the job BEFORE injection: if injection fails, the panel must
  // already know this jobId or it can't show the failure (it would hang)
  void chrome.runtime.sendMessage({
    kind: "SCAN_STARTED",
    jobId: job.id,
    tabId,
    url,
    title,
  } satisfies Msg);
  try {
    await injectContent(tabId);
    await updateJob(job.id, { state: "running" });
    await chrome.tabs.sendMessage(tabId, { kind: "SCAN_REQUEST", jobId: job.id } satisfies Msg);
  } catch (e) {
    let error = e instanceof Error ? e.message : String(e);
    if (/cannot access|must request permission|cannot be scripted|showErrorDialog/i.test(error)) {
      error =
        "ApplyOnce can't access this page. Click the ApplyOnce toolbar icon while on this tab " +
        "(that grants one-time access), or use “Allow this site”, then scan again.";
    }
    await updateJob(job.id, { state: "failed", error });
    void chrome.runtime.sendMessage({ kind: "JOB_FAILED", jobId: job.id, error } satisfies Msg);
    void trackError("scan", e);
  }
}

async function startFill(
  tabId: number,
  jobId: string,
  instructions: Extract<Msg, { kind: "START_FILL" }>["instructions"],
): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, {
      kind: "FILL_REQUEST",
      jobId,
      instructions,
    } satisfies Msg);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    void chrome.runtime.sendMessage({ kind: "JOB_FAILED", jobId, error } satisfies Msg);
    void trackError("fill", e);
  }
}

// ---------------------------------------------------------------------------
// offscreen document (single instance; created on demand for CV parsing)
// ---------------------------------------------------------------------------

// ensureOffscreen/offscreenRequest live in ./offscreen-bridge (shared with mapping.ts)

// ---------------------------------------------------------------------------
// router — zod-parsed, reject-by-default
// ---------------------------------------------------------------------------

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
  const msg = parseMsg(raw);
  if (!msg) return false;

  switch (msg.kind) {
    case "START_SCAN": {
      void (async () => {
        const tabId =
          msg.tabId ??
          (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
        if (tabId !== undefined) await startScan(tabId);
        sendResponse({ ok: true });
      })();
      return true;
    }
    case "START_FILL": {
      void startFill(msg.tabId, msg.jobId, msg.instructions).then(() =>
        sendResponse({ ok: true }),
      );
      return true;
    }
    case "CLASSIFY_REQUEST":
    case "CLASSIFIER_STATUS":
    case "CLASSIFIER_WARMUP": {
      // panel -> SW -> offscreen; the offscreen answer is relayed verbatim
      void offscreenRequest(msg)
        .then((resp) =>
          sendResponse(
            resp ?? (msg.kind === "CLASSIFIER_STATUS"
              ? { available: false, cached: false, error: "offscreen unavailable" }
              : { ok: false, hints: [], error: "offscreen unavailable" }),
          ),
        )
        .catch((e: unknown) =>
          sendResponse({ ok: false, available: false, cached: false, hints: [], error: e instanceof Error ? e.message : String(e) }),
        );
      return true;
    }
    case "PARSE_CV_REQUEST": {
      // ensure the offscreen parser exists, then re-forward until it acks —
      // right after createDocument the module may still be evaluating and a
      // single fire-and-forget send would be lost
      if (!hasOffscreen()) {
        // Firefox: no offscreen API, but the background is an event page with
        // DOM + workers, so the parser runs here (PLAN.md Part 1 deviation)
        void import("../offscreen/parse")
          .then(({ handleParse }) => handleParse(msg))
          .then(() => sendResponse({ ok: true }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }
      void (async () => {
        let acked = false;
        try {
          await ensureOffscreen();
          for (let i = 0; i < 15 && !acked; i++) {
            try {
              const resp: unknown = await chrome.runtime.sendMessage(msg);
              acked = Boolean(resp);
            } catch {
              // "receiving end does not exist" — listener not registered yet
            }
            if (!acked) await new Promise((r) => setTimeout(r, 200));
          }
        } catch {
          acked = false;
        }
        sendResponse({ ok: acked });
      })();
      return true;
    }
    case "SCAN_RESULT":
    case "FILL_RESULT": {
      void updateJob(msg.jobId, { state: "done" });
      return false; // panel receives the broadcast directly
    }

    // ---- widget / auto-detect flow ---------------------------------------
    case "AUTO_DETECTED": {
      void (async () => {
        try {
          if (!msg.isApplication) {
            sendResponse({ enabled: false, locked: false, decisions: [] });
            return;
          }
          const result = await computeDecisions(
            msg.ats,
            msg.signals,
            pageContextFrom(msg.job, msg.title, msg.ats),
          );
          if (result.enabled && msg.framePath === "top") {
            await upsertJob(msg.url, msg.ats, msg.title, undefined, msg.jdText, msg.job);
            void trackEvent("application_page_detected", { ats: msg.ats });
            void getHoursSinceInstall().then((h) =>
              trackOnce("first_application_detected", {
                ats: msg.ats,
                ...(h === null ? {} : { hours_since_install: h }),
              }),
            );
          }
          sendResponse(result);
        } catch {
          sendResponse({ enabled: false, locked: false, decisions: [] });
        }
      })();
      return true;
    }
    case "REPEATER_PLAN": {
      void repeaterPlan()
        .then(sendResponse)
        .catch(() => sendResponse({ enabled: false, work: [], education: [] }));
      return true;
    }
    case "MAP_SIGNALS": {
      void computeDecisions(msg.ats, msg.signals)
        .then(sendResponse)
        .catch(() => sendResponse({ enabled: false, locked: false, decisions: [] }));
      return true;
    }
    case "WIDGET_FILL_PREP": {
      void prepareFiles(msg.requests)
        .then(sendResponse)
        .catch(() => sendResponse({ files: [] }));
      return true;
    }
    case "WIDGET_FILLED": {
      void (async () => {
        await upsertJob(msg.url, msg.ats, msg.title, {
          fieldCount: msg.fieldCount,
          filled: msg.filled,
          reviewed: msg.reviewed,
          failed: msg.failed,
        });
        await appendFillLog({
          id: crypto.randomUUID(),
          at: Date.now(),
          domain: safeHost(msg.url),
          ats: msg.ats,
          fieldCount: msg.fieldCount,
          filled: msg.filled,
          reviewed: msg.reviewed,
          abstained: msg.abstained,
          failed: msg.failed,
          durationMs: msg.durationMs,
          outcomes: [],
        });
        void trackEvent("fill_completed", {
          ats: msg.ats,
          via: "widget",
          field_count: msg.fieldCount,
          filled: msg.filled,
          reviewed: msg.reviewed,
          abstained: msg.abstained,
          failed: msg.failed,
          duration_ms: msg.durationMs,
        });
        void getHoursSinceInstall().then((h) =>
          trackOnce("first_fill_completed", {
            ats: msg.ats,
            ...(h === null ? {} : { hours_since_install: h }),
          }),
        );
      })();
      return false;
    }
    case "OPEN_PANEL": {
      const tabId = _sender.tab?.id;
      if (tabId !== undefined) {
        // Chrome: valid within the user-gesture window of the widget click.
        // Firefox: message handlers aren't gestures, so this opens a tab.
        void openPanel(tabId);
      }
      return false;
    }
    case "MARK_APPLIED": {
      void (async () => {
        await upsertJob(msg.url, msg.ats, msg.title);
        await setStatusByUrl(msg.url, "applied");
        void trackEvent("application_marked_applied", { ats: msg.ats });
        void getHoursSinceInstall().then((h) =>
          trackOnce("first_application_marked", {
            ...(h === null ? {} : { hours_since_install: h }),
          }),
        );
      })();
      return false;
    }
    case "TELEMETRY_EVENT": {
      // sanitizeParams in trackEvent re-validates against the allowlist;
      // unknown events/params from any surface are dropped there. Errors go
      // through trackError so forwarded crashes share its daily rate limit.
      if (msg.event === "extension_error") {
        void trackError(String(msg.params.context ?? "panel"), msg.params.message);
      } else if (msg.once) {
        void trackOnce(msg.event, msg.params);
      } else {
        void trackEvent(msg.event, msg.params);
      }
      return false;
    }
    case "SETTINGS_CHANGED": {
      // auto-detect on/off is read per-request in computeDecisions
      return false;
    }
    case "PING": {
      sendResponse({ kind: "PONG" } satisfies Msg);
      return false;
    }
    default:
      return false;
  }
});
