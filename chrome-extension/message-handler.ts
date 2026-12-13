import type { ServerMessageRequest } from "@foxpilot/common";
import { settleSnapshot } from "@foxpilot/common";
import {
  selectTabs,
  buildTabAccessMessage,
  classifyTabUrl,
  isPageAccessError,
  originOfTabUrl,
  redactAccessMessage,
} from "@foxpilot/common";
import { diagnoseChromeTabAccess, gateChromeTabUrl } from "./tab-access";
import { ExtensionTransport } from "./transport";
import {
  isCommandAllowed,
  isDomainInDenyList,
  COMMAND_TO_TOOL_ID,
  addAuditLogEntry,
  requiresAutomationMode,
  isAutomationModeEnabled,
  getInputRealismMode,
  getSidecarPort,
  getSecret,
  isConsoleCaptureEnabled,
  CONSOLE_CAPTURE_TOGGLE_LABEL,
} from "./extension-config";
import { applyUserAgentRule, clearUserAgentRule } from "./emulate";
import {
  getCookies,
  browserFetch,
  startStream,
  pollStream,
  closeStream,
  type BrowserFetchParams,
  type StreamStartParams,
} from "./browser-http";
import { NativeInputClient } from "./native-input-client";
import { NativeGesture, NativeWaypoint, NativeInputResponse } from "@foxpilot/common";
import {
  cropElementFromCapture,
  isValidCapture,
  mimeTypeForFormat,
  planFullPageSteps,
  stitchFullPage,
  stripDataUrlPrefix,
  type ImageFormat,
} from "./injected/screenshot-script";
import { getConsoleEntries } from "./console-capture";
import {
  getNetworkRequests,
  setBodyCaptureEnabled,
  attachDebugger,
  detachDebugger,
  isDebuggerAttached,
} from "./network-capture";
import { Point, mousePath, typingPlan } from "./humanize/motion-model";
import {
  runHumanInput,
  type HumanInputDeps,
  type StepResult,
} from "./humanize/run-human-input";
import { performPointAction, type PointElementDescriptor } from "./injected/point-action-script";
import {
  cdpInputClick,
  cdpInputType,
  cdpInputHover,
  cdpInputScroll,
  cdpInputFill,
  cdpInputKey,
} from "./cdp-input";
import { cdpEval } from "./cdp-eval";
import { runMainWorldEval } from "./main-world-eval";
import {
  buildDialogPageScript,
  buildEmulatePageScript,
} from "./injected/page-world";
import { allSitesRequestUrl, allSitesMissingMessage } from "./all-sites-access";
import { raceInputAgainstNavigation } from "./nav-race";
import { resolveTabFetchTarget, runFetchInTab } from "./tab-fetch";
import {
  pageTextProbe,
  deepMatchesProbed,
} from "./injected/page-text-script";
import { CAPTURE_MIN_GAP_MS, ViewportCapturer } from "./viewport-capture";
import {
  waitForTabReady,
  navigateAndSettle,
  plantDocumentToken,
  readDocumentToken,
  isAtTarget,
} from "./nav-ready";

type InputActionArgs =
  | { action: "click"; uid: string; doubleClick?: boolean; failIfIntercepted?: boolean }
  | { action: "hover"; uid: string }
  | { action: "fill"; uid: string; value: string; commit?: boolean }
  | { action: "fill-form"; fields: { uid: string; value: string }[]; commit?: boolean }
  | { action: "type"; text: string; submit?: boolean; commit?: boolean }
  | { action: "press-key"; key: string; modifiers?: string[] }
  | { action: "drag"; fromUid: string; toUid: string };

// The argument shape accepted by the injected `performPointAction` function.
type PointActionArgs = Parameters<typeof performPointAction>[1];

// @types/chrome on this version exposes the enum as chrome.tabGroups.Color and
// types color as a template-literal union rather than a `ColorEnum` alias, so we
// pin the accepted values with an explicit literal union here.
type TabGroupColor =
  | "grey" | "blue" | "red" | "yellow" | "green"
  | "pink" | "purple" | "cyan" | "orange";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

let evalKeyCounter = 0;
const EVAL_TIMEOUT_MS = 10000;
const VISIBILITY_READ_TIMEOUT_MS = 1500;
// Page.captureScreenshot never returns when the page produces no frames (a hidden
// or minimized window), so it must be bounded: the broker allows a screenshot 45 s.
const CDP_SCREENSHOT_TIMEOUT_MS = 6000;
// Full-page capture takes one captureVisibleTab per screen and Chrome allows only 2
// per second (>= ~0.8 s per tile with scroll + readback), while the broker gives
// take-screenshot 45 s. Past this many screens the capture would end in a timeout
// with no image, so return one viewport capture with a warning instead.
const MAX_FULL_PAGE_TILES = 30;
const UPLOAD_TIMEOUT_MS = 15000;
const PAGE_SETUP_TIMEOUT_MS = 5000;

/**
 * Turns a `runMainWorldEval` outcome for a handle-dialog/emulate page script
 * into the `{ ok, error }` the action-result carries. The builder IIFEs write
 * their verdict as JSON onto `documentElement[data-bcmcp-result-*]`; running
 * them through MAIN-world executeScript returns that write as the eval value
 * only when the page script's own try/catch captured it — actually it returns
 * `undefined` (the IIFE returns nothing), so the outcome's `value` is null.
 * The honest signal is therefore the outcome itself: a compiled-and-ran IIFE
 * yields `ok:true` (overrides installed, attribute written); a throw outside
 * the IIFE's guard, a CSP refusal, or a timeout yields `ok:false` with the
 * reason. The resultAttr argument is kept for signature stability with the
 * builders and future-proofing if they ever return a value.
 */
function pageSetupResult(
  outcome: { ok: boolean; value?: unknown; error?: string },
  _resultAttr: string
): { ok: boolean; error?: string } {
  if (outcome.ok) {
    return { ok: true };
  }
  return { ok: false, error: outcome.error ?? "page setup failed" };
}

/**
 * Wraps a builder IIFE (`(function () { ... })();`) as a function EXPRESSION
 * for `runMainWorldEval`, which compiles `"(" + source + ")"`. Feeding the
 * IIFE statement straight in yields `((function(){})();)` — a SyntaxError at
 * the trailing semicolon ("Unexpected token ';'", live-proven 2026-12-12:
 * handle-dialog/emulate would have failed on every page). As a function body
 * the IIFE is an ordinary expression statement and runs identically.
 */
function asMainWorldFunction(script: string): string {
  return "function () { " + script + "\n}";
}

function isNavigableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") {
    return true;
  }
  if (parsed.protocol === "http:") {
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  }
  return false;
}

// Ensure content script is loaded in a tab, then send a message. Exported for a
// focused unit test (send-message-to-tab.test.ts). On an injection OR permission
// failure — both of which appear right after a navigation / SPA route change,
// when the content script is gone AND the tab may have moved to a new origin
// before <all_urls> coverage is confirmed — self-heal ONCE: re-read the LIVE
// url, re-check host permission against the CURRENT origin (the pre-dispatch
// check may have validated a stale mid-nav url), wait for readiness, re-inject,
// and retry.
export async function sendMessageToTab(tabId: number, message: any): Promise<any> {
  const checkResult = (result: any): any => {
    if (result && typeof result === "object" && result.error && result.ok === false) {
      throw new Error(result.error);
    }
    return result;
  };
  try {
    const result = await browser.tabs.sendMessage(tabId, message);
    return checkResult(result);
  } catch (e: any) {
    const msg = (e && e.message) || "";
    const isConnErr =
      msg.includes("Receiving end does not exist") ||
      msg.includes("Could not establish connection");
    const isPermErr = isPageAccessError(msg);
    if (!isConnErr && !isPermErr) {
      throw e;
    }
    // Re-read the LIVE tab and say what is really wrong before spending 8 s on
    // waitForTabReady: an unloaded (discarded) tab has no page to wait for, and
    // a restricted page or an ungranted origin will not become scriptable.
    const live = await browser.tabs.get(tabId);
    const redactedRaw = redactAccessMessage(msg);
    if (live && (live.status === "unloaded" || (live.discarded === true && live.status !== "loading"))) {
      throw new Error(
        buildTabAccessMessage("discarded", {
          browser: "chrome",
          tabId,
          origin: originOfTabUrl(live.url),
          rawMessage: redactedRaw,
        })
      );
    }
    if (live && live.url) {
      const gate = await gateChromeTabUrl(live.url, tabId);
      if (gate) {
        throw new Error(gate);
      }
      // Re-check host permission for the CURRENT origin (an opaque origin has
      // none to check; an unreadable permission state means "proceed").
      const origin = originOfTabUrl(live.url);
      if (origin) {
        let granted: boolean | undefined;
        try {
          granted = await browser.permissions.contains({ origins: [`${origin}/*`] });
        } catch {
          granted = undefined;
        }
        if (granted === false) {
          throw new Error(
            buildTabAccessMessage("notGranted", {
              browser: "chrome",
              tabId,
              origin,
              rawMessage: redactedRaw,
            })
          );
        }
      }
    }
    // Wait for the tab to be ready, re-inject the content script, retry ONCE.
    await waitForTabReady(tabId, { timeoutMs: 8000 });
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["dist/content-script.js"],
    });
    const result = await browser.tabs.sendMessage(tabId, message);
    return checkResult(result);
  }
}

// Like sendMessageToTab but returns the raw content-script reply WITHOUT
// throwing on an {ok:false,error} payload — for tools whose ok:false is a
// legitimate result to report, not a thrown tool-error.
async function sendMessageToTabRaw(tabId: number, message: any): Promise<any> {
  try {
    return await browser.tabs.sendMessage(tabId, message);
  } catch (e: any) {
    if (
      e.message &&
      (e.message.includes("Receiving end does not exist") ||
        e.message.includes("Could not establish connection"))
    ) {
      await browser.scripting.executeScript({
        target: { tabId },
        files: ["dist/content-script.js"],
      });
      await sleep(100);
      return await browser.tabs.sendMessage(tabId, message);
    }
    throw e;
  }
}

// Offscreen document for screenshot canvas operations.
//
// MV3 service workers have no DOM, so canvas/Image compositing is delegated to
// an offscreen document. We gate creation on chrome.offscreen.hasDocument()
// (the supported way to avoid the "Only one document may be created" error).
// After a service-worker restart the document may be gone; recreation is handled
// transparently by the hasDocument() gate in ensureOffscreen() on the next call.
let creatingOffscreen: Promise<void> | null = null;

const OFFSCREEN_BLOBS_REASON: string =
  (chrome as any).offscreen?.Reason?.BLOBS ?? "BLOBS";

export async function ensureOffscreen(): Promise<void> {
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = (async () => {
    if (await (chrome as any).offscreen.hasDocument()) {
      return;
    }
    await (chrome as any).offscreen.createDocument({
      url: browser.runtime.getURL("offscreen.html"),
      reasons: [OFFSCREEN_BLOBS_REASON],
      justification:
        "Screenshot compositing requires canvas and Image DOM APIs not available in a service worker.",
    });
  })();
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

// Exported teardown helper. Safe to call at any time; it is a no-op when no
// offscreen document exists. This is NOT invoked automatically (MV3 service
// workers do not reliably fire onSuspend) — it is provided for callers that
// want to explicitly tear the document down, e.g. when automation is turned off.
export async function closeOffscreen(): Promise<void> {
  if (await (chrome as any).offscreen.hasDocument()) {
    await (chrome as any).offscreen.closeDocument();
  }
}

export class MessageHandler {
  private client: ExtensionTransport;
  private cursorByTab: Map<number, Point> = new Map();
  private nativeCursorByTab: Map<number, Point> = new Map();
  private nativeClient: NativeInputClient | null = null;
  // Paces captureVisibleTab (Chrome allows 2 calls/second), detects a hidden
  // window and reports a failed capture with its real cause. One instance so the
  // pacing is shared by every screenshot this handler serves.
  private readonly capturer: ViewportCapturer;

  constructor(client: ExtensionTransport) {
    this.client = client;
    this.capturer = new ViewportCapturer(
      {
        sleep,
        now: () => Date.now(),
        captureVisibleTab: (windowId, format) => this.captureWindow(windowId, format),
        readVisibility: (tabId) => this.readPageVisibility(tabId),
        readWindowState: (windowId) => this.readWindowState(windowId),
        cdpCapture: (tabId, format) => this.captureViewportCdp(tabId, format),
      },
      CAPTURE_MIN_GAP_MS
    );
  }

  public async handleDecodedMessage(req: ServerMessageRequest): Promise<void> {
    if (requiresAutomationMode(req.cmd) && !(await isAutomationModeEnabled())) {
      throw new Error(
        `Command '${req.cmd}' requires Automation Mode, which is currently disabled. ` +
          `Ask the user to enable Automation Mode in the FoxPilot extension's options page, then try again.`
      );
    }

    const isAllowed = await isCommandAllowed(req.cmd);
    if (!isAllowed) {
      throw new Error(`Command '${req.cmd}' is disabled in extension settings`);
    }

    this.addAuditLogForReq(req).catch((error) => {
      console.error("Failed to add audit log entry:", error);
    });

    // Opt-in: for a tab-scoped command with activateTab:true, foreground the
    // target tab for the duration of the command, then restore the user's
    // previous tab. Recovers background tabs frozen by Chrome Memory Saver /
    // Edge Sleeping Tabs (empty snapshots / timeouts) without stealing focus.
    try {
      if (
        "activateTab" in req &&
        (req as { activateTab?: boolean }).activateTab === true &&
        "tabId" in req
      ) {
        await this.withTabActivated((req as { tabId: number }).tabId, () =>
          this.routeCommand(req)
        );
      } else {
        await this.routeCommand(req);
      }
    } catch (error) {
      throw await this.explainPageAccessError(req, error);
    }
  }

  // The browser refuses to script a page with a few vague strings, and the vaguest
  // one ("Cannot access contents of the page. Extension manifest must request
  // permission ...") is what a DISCARDED tab produces even when site access is
  // granted. When a tab-scoped command fails with one of them, read the real state
  // of the tab and replace the message with one that names the cause, the place to
  // fix it and the recovery. Every other error is returned as the very same object.
  // Never throws, and never reloads or activates a tab.
  private async explainPageAccessError(
    req: ServerMessageRequest,
    error: unknown
  ): Promise<unknown> {
    try {
      const message = (error as { message?: unknown } | null | undefined)?.message;
      const tabId = (req as { tabId?: unknown }).tabId;
      if (typeof message !== "string" || typeof tabId !== "number" || !isPageAccessError(message)) {
        return error;
      }
      const activateTabRequested =
        (req as { activateTab?: boolean }).activateTab === true;
      return new Error(
        await diagnoseChromeTabAccess(tabId, message, activateTabRequested)
      );
    } catch {
      return error;
    }
  }

  // Foreground `tabId` for the duration of `fn`, then restore whatever tab was
  // active before (unless it was already the target). captureVisibleTab and
  // background-frozen tabs require the target tab to be foregrounded; this makes
  // that behavior opt-in and non-destructive to the user's current tab.
  // browser.tabs.update({active:true}) transiently throws "Tabs cannot be edited
  // right now (user may be dragging a tab)" when the tab strip is mid-mutation —
  // a spurious drag-detection false positive that an immediate retry clears. This
  // activation sits OUTSIDE captureWindowWithRetry (which wraps only
  // captureVisibleTab), so absorb that one transient here with the same backoff.
  // Any OTHER error (tab closed / invalid id) rethrows immediately so it still
  // fails fast.
  private async activateTabWithRetry(tabId: number): Promise<void> {
    const backoffs = [100, 300, 600];
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await sleep(backoffs[attempt - 1]);
      }
      try {
        await browser.tabs.update(tabId, { active: true });
        return;
      } catch (e) {
        lastErr = e;
        const msg = String((e as { message?: unknown })?.message ?? e);
        if (!/dragging a tab|Tabs cannot be edited/i.test(msg)) {
          throw e;
        }
      }
    }
    throw lastErr;
  }

  private async withTabActivated<T>(
    tabId: number,
    fn: () => Promise<T>
  ): Promise<T> {
    const tab = await browser.tabs.get(tabId);
    const [prevActive] = await browser.tabs.query({
      active: true,
      windowId: tab.windowId,
    });
    await this.activateTabWithRetry(tabId);
    try {
      return await fn();
    } finally {
      if (prevActive?.id != null && prevActive.id !== tabId) {
        // Best-effort restore: a transient failure to switch back must not
        // discard an already-successful capture/action.
        try {
          await this.activateTabWithRetry(prevActive.id);
        } catch (e) {
          /* restore is best-effort */
        }
      }
    }
  }

  private async routeCommand(req: ServerMessageRequest): Promise<void> {
    switch (req.cmd) {
      case "open-tab":
        await this.openUrl(req.correlationId, req.url, req.cookieStoreId);
        break;
      case "close-tabs":
        await this.closeTabs(req.correlationId, req.tabIds);
        break;
      case "get-tab-list":
        await this.sendTabs(req);
        break;
      case "get-browser-recent-history":
        await this.sendRecentHistory(req.correlationId, req.searchQuery);
        break;
      case "get-tab-content":
        await this.sendTabsContent(req.correlationId, req.tabId, req.offset);
        break;
      case "reorder-tabs":
        await this.reorderTabs(req.correlationId, req.tabOrder);
        break;
      case "find-highlight":
        await this.findAndHighlightText(req.correlationId, req.tabId, req.queryPhrase);
        break;
      case "group-tabs":
        await this.groupTabs(
          req.correlationId,
          req.tabIds,
          req.isCollapsed,
          req.groupColor as any,
          req.groupTitle
        );
        break;
      case "take-snapshot":
        await this.takeSnapshot(req.correlationId, req.tabId, {
          verbose: req.verbose,
          includePointer: req.includePointer,
          maxInteractive: req.maxInteractive,
          selector: req.selector,
          textContains: req.textContains,
          rootSelector: req.rootSelector,
          offset: req.offset,
          limit: req.limit,
        });
        break;
      case "navigate-tab":
        await this.navigateTab(req.correlationId, req.tabId, req.url, {
          waitUntil: req.waitUntil,
          waitForSelector: req.waitForSelector,
          waitForText: req.waitForText,
          waitForUrl: req.waitForUrl,
          forceLoad: req.forceLoad,
          timeoutMs: req.timeoutMs,
        });
        break;
      case "navigate-page-history":
        await this.navigatePageHistory(
          req.correlationId,
          req.tabId,
          req.direction,
          req.bypassCache
        );
        break;
      case "select-tab":
        await this.selectTab(req.correlationId, req.tabId, req.focusWindow);
        break;
      case "get-active-tab":
        await this.getActiveTab(req.correlationId);
        break;
      case "wait-for-text":
        await this.waitForText(
          req.correlationId,
          req.tabId,
          req.text,
          req.timeoutMs
        );
        break;
      case "click-element":
        await this.runInputAction(
          req.correlationId,
          req.tabId,
          {
            action: "click",
            uid: req.uid,
            doubleClick: req.doubleClick,
            failIfIntercepted: req.failIfIntercepted,
          },
          req.engine
        );
        break;
      case "hover-element":
        await this.runInputAction(
          req.correlationId,
          req.tabId,
          {
            action: "hover",
            uid: req.uid,
          },
          req.engine
        );
        break;
      case "fill-element":
        await this.runInputAction(
          req.correlationId,
          req.tabId,
          {
            action: "fill",
            uid: req.uid,
            value: req.value,
            commit: req.commit,
          },
          req.engine
        );
        break;
      case "fill-form":
        await this.runInputAction(
          req.correlationId,
          req.tabId,
          {
            action: "fill-form",
            fields: req.fields,
            commit: req.commit,
          },
          req.engine
        );
        break;
      case "type-text":
        await this.runInputAction(req.correlationId, req.tabId, {
          action: "type",
          text: req.text,
          submit: req.submit,
          commit: req.commit,
        });
        break;
      case "press-key":
        await this.runInputAction(
          req.correlationId,
          req.tabId,
          {
            action: "press-key",
            key: req.key,
            modifiers: req.modifiers,
          },
          req.engine
        );
        break;
      case "drag-element":
        await this.runInputAction(req.correlationId, req.tabId, {
          action: "drag",
          fromUid: req.fromUid,
          toUid: req.toUid,
        });
        break;
      case "select-option":
        await this.runSelectOption(req.correlationId, req.tabId, {
          uid: req.uid,
          option: req.option,
          exact: req.exact,
        });
        break;
      case "dismiss-overlays":
        await this.runDismissOverlays(req.correlationId, req.tabId);
        break;
      case "click-at":
        await this.runPointAction(
          req.correlationId,
          req.tabId,
          {
            action: "click-at",
            x: req.x,
            y: req.y,
            doubleClick: req.doubleClick,
            button: req.button,
          },
          req.engine
        );
        break;
      case "type-at":
        await this.runPointAction(
          req.correlationId,
          req.tabId,
          {
            action: "type-at",
            x: req.x,
            y: req.y,
            text: req.text,
            submit: req.submit,
            commit: req.commit,
          },
          req.engine
        );
        break;
      case "hover-at":
        await this.runPointAction(
          req.correlationId,
          req.tabId,
          {
            action: "hover-at",
            x: req.x,
            y: req.y,
          },
          req.engine
        );
        break;
      case "scroll-at":
        await this.runPointAction(
          req.correlationId,
          req.tabId,
          {
            action: "scroll-at",
            x: req.x,
            y: req.y,
            dx: req.dx,
            dy: req.dy,
          },
          req.engine
        );
        break;
      case "scroll-to":
        await this.scrollWindow(req.correlationId, req.tabId, req.x, req.y);
        break;
      case "scroll-into-view":
        await this.scrollIntoViewByUid(req.correlationId, req.tabId, req.uid);
        break;
      case "resize-window":
        await this.resizeWindow(
          req.correlationId,
          req.tabId,
          req.width,
          req.height
        );
        break;
      case "evaluate-script":
        await this.evaluateScript(
          req.correlationId,
          req.tabId,
          req.function,
          req.args,
          req.world,
          req.engine
        );
        break;
      case "upload-file":
        await this.uploadFile(
          req.correlationId,
          req.tabId,
          req.uid,
          req.filename,
          req.mimeType,
          req.base64
        );
        break;
      case "take-screenshot":
        await this.takeScreenshot(req.correlationId, req.tabId, {
          fullPage: req.fullPage,
          uid: req.uid,
          format: req.format,
        });
        break;
      case "handle-dialog":
        await this.handleDialog(
          req.correlationId,
          req.tabId,
          req.action,
          req.promptText
        );
        break;
      case "emulate":
        await this.emulate(req.correlationId, req.tabId, {
          geolocation: req.geolocation,
          userAgent: req.userAgent,
        });
        break;
      case "get-console-messages":
        await this.getConsoleMessages(req.correlationId, req.tabId, req.limit);
        break;
      case "get-network-requests":
        await this.getNetworkRequestsForTab(req.correlationId, req.tabId, {
          filter: req.filter,
          limit: req.limit,
          includeBody: req.includeBody,
        });
        break;
      case "get-cookies":
        await this.getCookiesForServer(req.correlationId, {
          url: req.url,
          domain: req.domain,
          name: req.name,
          names: req.names,
        });
        break;
      case "browser-fetch":
        await this.browserFetchForServer(req.correlationId, req);
        break;
      case "stream-start":
        await this.streamStartForServer(req.correlationId, req);
        break;
      case "stream-poll":
        await this.streamPollForServer(
          req.correlationId,
          req.streamId,
          req.sinceIndex
        );
        break;
      case "stream-close":
        await this.streamCloseForServer(req.correlationId, req.streamId);
        break;
      case "capture-response-bodies":
        await this.setResponseBodyCapture(req.correlationId, req);
        break;
      default:
        const _exhaustiveCheck: never = req;
        console.error("Invalid message received:", req);
    }
  }

  private async addAuditLogForReq(req: ServerMessageRequest) {
    let contextUrl: string | undefined;
    if ("url" in req && req.url) {
      contextUrl = req.url;
    }
    if ("tabId" in req && typeof req.tabId === "number") {
      try {
        const tab = await browser.tabs.get(req.tabId);
        contextUrl = tab.url;
      } catch (error) {
        console.error("Failed to get tab URL for audit log:", error);
      }
    }

    // browser-fetch with a tabId: the tab URL above replaced the fetched URL, so
    // record the fetched one too (a relative URL is resolved against the tab).
    let targetUrl: string | undefined;
    if (req.cmd === "browser-fetch" && typeof req.tabId === "number" && req.url) {
      try {
        targetUrl = new URL(req.url, contextUrl).href;
      } catch {
        targetUrl = req.url;
      }
    }

    const toolId = COMMAND_TO_TOOL_ID[req.cmd];
    const auditEntry = {
      toolId,
      command: req.cmd,
      timestamp: Date.now(),
      url: contextUrl,
      ...(targetUrl ? { targetUrl } : {}),
    };

    await addAuditLogEntry(auditEntry);
  }

  private async openUrl(
    correlationId: string,
    url: string,
    cookieStoreId?: string
  ): Promise<void> {
    // Firefox containers have no Chrome/Edge counterpart. Reject before opening
    // anything (as Firefox does for engine:"cdp") rather than silently opening
    // the tab with the default cookies.
    if (cookieStoreId !== undefined) {
      throw new Error(
        "cookieStoreId (Firefox containers) is only available on Firefox. Omit it on Chrome/Edge."
      );
    }

    // Same policy as navigate-tab (isNavigableUrl): https to any host, http only
    // for loopback. Previously https-only, which rejected http://localhost:PORT
    // dev/test servers that navigate-tab already allowed.
    if (!isNavigableUrl(url)) {
      console.error("Invalid URL:", url);
      throw new Error("Invalid URL (must be https, or http for localhost)");
    }

    if (await isDomainInDenyList(url)) {
      throw new Error("Domain in user defined deny list");
    }

    const tab = await browser.tabs.create({ url, active: false });
    await this.client.sendResourceToServer({
      resource: "opened-tab-id",
      correlationId,
      tabId: tab.id,
    });
  }

  private async closeTabs(
    correlationId: string,
    tabIds: number[]
  ): Promise<void> {
    await browser.tabs.remove(tabIds);
    await this.client.sendResourceToServer({
      resource: "tabs-closed",
      correlationId,
    });
  }

  private async sendTabs(
    req: Extract<ServerMessageRequest, { cmd: "get-tab-list" }>
  ): Promise<void> {
    // Narrow in the browser, then send only the fields the server reads. A whole
    // tabs.query() Tab also carries the favicon (often a data: URI), mutedInfo,
    // sizes, groupId... so with thousands of tabs the unfiltered reply is
    // megabytes the server drops straight away, and it can take the connection
    // down before the reply lands.
    const query: { windowId?: number; active?: boolean } = {};
    if (req.windowId !== undefined) {
      query.windowId = req.windowId;
    }
    if (req.activeOnly) {
      query.active = true;
    }
    let tabs = await browser.tabs.query(query);
    if (req.visibleOnly) {
      // Chrome has no hidden tabs; the tabs the user cannot see in the strip are
      // the ones inside a collapsed tab group.
      const collapsed = await this.collapsedGroupIds();
      if (collapsed.size > 0) {
        tabs = tabs.filter(
          (tab) => tab.groupId === undefined || !collapsed.has(tab.groupId)
        );
      }
    }
    // The text filters and URL redaction live in @foxpilot/common so the server
    // and both extensions share one definition. filtersApplied tells the server
    // every filter field above was honoured (an older extension omits it).
    await this.client.sendResourceToServer({
      resource: "tabs",
      correlationId: req.correlationId,
      tabs: selectTabs(tabs, {
        urlContains: req.urlContains,
        titleContains: req.titleContains,
        redactUrls: req.redactUrls === true,
      }),
      filtersApplied: true,
    });
  }

  /** Ids of the tab groups currently collapsed (empty when the API is absent). */
  private async collapsedGroupIds(): Promise<Set<number>> {
    if (!browser.tabGroups?.query) {
      return new Set();
    }
    const groups = await browser.tabGroups.query({ collapsed: true });
    return new Set(groups.map((group) => group.id));
  }

  private async sendRecentHistory(
    correlationId: string,
    searchQuery: string | null = null
  ): Promise<void> {
    const historyItems = await browser.history.search({
      text: searchQuery ?? "",
      maxResults: 200,
      startTime: 0,
    });
    const filteredHistoryItems = historyItems.filter((item) => !!item.url);
    await this.client.sendResourceToServer({
      resource: "history",
      correlationId,
      historyItems: filteredHistoryItems,
    });
  }

  // Gate before a command touches a tab (or, with nonTab, before a background
  // fetch / cookie / stream request to a URL). For a TAB the URL is classified
  // first: a restricted page, about:blank, or a file: tab while "Allow access to
  // file URLs" is off gets its tagged message at once, with no permissions.contains
  // call (it throws for an opaque origin), no options tab and no all-sites dialog
  // (none of those can help a page no grant can fix). A tab with no URL yet is let
  // through as before: a tab that is still opening reports url "" and the central
  // catch in handleDecodedMessage says what is wrong if the dispatch then fails.
  private async checkForUrlPermission(
    url: string | undefined,
    opts?: { nonTab?: boolean }
  ): Promise<void> {
    if (!url) {
      return;
    }
    if (!opts?.nonTab) {
      const blocked = await gateChromeTabUrl(url);
      if (blocked) {
        throw new Error(blocked);
      }
      // Only an http(s) / ftp / blob: page has an origin to ask for. A file: tab
      // with file access on, or a URL that does not parse, has nothing to request.
      if (classifyTabUrl(url) !== "web") {
        return;
      }
    }
    const origin = originOfTabUrl(url) ?? new URL(url).origin;
    const granted = await browser.permissions.contains({
      origins: [`${origin}/*`],
    });
    if (!granted) {
      const optionsUrl = browser.runtime.getURL("options.html");
      // Automation Mode promises access to every site. A missing per-origin
      // grant then means the browser never gave (or took back) the all-sites
      // grant, so ask for THAT once instead of prompting host by host.
      if (await isAutomationModeEnabled()) {
        await browser.tabs.create({ url: allSitesRequestUrl(optionsUrl) });
        throw new Error(allSitesMissingMessage(origin));
      }
      const urlWithParams = `${optionsUrl}?requestUrl=${encodeURIComponent(url)}`;
      await browser.tabs.create({ url: urlWithParams });
      throw new Error(
        buildTabAccessMessage("notGranted", {
          browser: "chrome",
          origin,
          dialog: "site",
        })
      );
    }
  }

  private async checkForGlobalPermission(permissions: string[]): Promise<void> {
    const granted = await browser.permissions.contains({ permissions });
    if (!granted) {
      const optionsUrl = browser.runtime.getURL("options.html");
      const urlWithParams = `${optionsUrl}?requestPermissions=${encodeURIComponent(
        JSON.stringify(permissions)
      )}`;
      await browser.tabs.create({ url: urlWithParams });
      throw new Error(
        `The user has not yet granted permission for the following operations: ${permissions.join(
          ", "
        )}. A dialog is now being opened to request permission. If the user grants permission, you can try the request again.`
      );
    }
  }

  private async sendTabsContent(
    correlationId: string,
    tabId: number,
    offset?: number
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const result = await sendMessageToTab(tabId, {
      type: "getTabContent",
      offset: Number(offset) || 0,
    });

    await this.client.sendResourceToServer({
      resource: "tab-content",
      tabId,
      correlationId,
      isTruncated: result.isTruncated,
      fullText: result.fullText,
      links: result.links,
      totalLength: result.totalLength,
    });
  }

  private async takeSnapshot(
    correlationId: string,
    tabId: number,
    opts: {
      verbose?: boolean;
      includePointer?: boolean;
      maxInteractive?: number;
      selector?: string;
      textContains?: string;
      rootSelector?: string;
      offset?: number;
      limit?: number;
    }
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const readSnapshot = () =>
      sendMessageToTab(tabId, {
        type: "buildSnapshot",
        options: opts,
      });
    const first = await readSnapshot();

    // A tab that is still loading (or an app that has not rendered yet) answers
    // with zero elements, which looks like an empty page. Wait for it, pacing
    // from this service worker, not the page (a hidden tab's timers are clamped).
    // Every re-read re-checks the deny list on the tab's CURRENT url, because a
    // just-opened tab has no url at all when the first check runs above.
    const { result, waitedMs, tabStatus } = await settleSnapshot(first, {
      read: readSnapshot,
      getTab: async () => {
        const live = await browser.tabs.get(tabId);
        if (live.url && (await isDomainInDenyList(live.url))) {
          throw new Error(`Domain in tab URL is in the deny list`);
        }
        return { status: live.status, discarded: live.discarded };
      },
      sleep,
      now: Date.now,
    });

    await this.client.sendResourceToServer({
      resource: "snapshot",
      correlationId,
      tabId,
      snapshot: result.tree,
      isTruncated: result.isTruncated,
      ...(result.total !== undefined ? { total: result.total } : {}),
      ...(result.hasMore !== undefined ? { hasMore: result.hasMore } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.docState !== undefined ? { docState: result.docState } : {}),
      ...(waitedMs !== undefined ? { waitedMs } : {}),
      ...(waitedMs !== undefined && tabStatus !== undefined ? { tabStatus } : {}),
    });
  }

  private async runInputAction(
    correlationId: string,
    tabId: number,
    args: InputActionArgs,
    engine?: "synthetic" | "cdp"
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    // engine:"cdp" (Chrome/Edge only): trusted input via chrome.debugger.
    // Resolve the uid(s) to viewport-center coords and dispatch Input.* from the
    // background. Branches BEFORE the synthetic/humanize mode dispatch so it is
    // engine, not realism-mode, that selects the trusted path. The CDP path
    // fires from the background (survives navigation) so it is NOT wrapped in
    // raceInputAgainstNavigation (mirrors the point CDP branch). A debugger-
    // attach failure is a reported ok:false, not a thrown tool-error.
    if (engine === "cdp") {
      const result = await this.dispatchCdpInputAction(tabId, args);
      await this.client.sendResourceToServer({
        resource: "action-result",
        correlationId,
        ok: result.ok,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.intercepted !== undefined
          ? { intercepted: result.intercepted }
          : {}),
        ...(result.disabled !== undefined ? { disabled: result.disabled } : {}),
      });
      return;
    }

    const mode = await getInputRealismMode();
    // Build the ONE dispatch promise for the active mode, then race it once
    // against tab navigation. A click whose handler navigates tears the
    // content-script world down before its ack can return — hanging the reply
    // even though the click WORKED — so the background nav watcher lets a nav
    // that wins report {ok:true,navigated:true} instead of timing out. The
    // native path is raced too: it FALLS BACK to the synthetic content-script
    // dispatch (fill/fill-form, a missing screen-rect, an unsupported action, or
    // an unreachable sidecar), and those fallbacks hang on a navigating click
    // just the same. A normally-resolving dispatch still wins the race unchanged.
    let dispatchPromise: Promise<{
      ok: boolean;
      error?: string;
      navigated?: boolean;
      intercepted?: {
        tag: string;
        id?: string;
        classes?: string;
        role?: string;
        name?: string;
      };
      dispatchedTo?: { tag: string; name?: string };
      disabled?: boolean;
    }>;
    if (mode === "off") {
      // Covert content-script dispatch. RAW sender: a legitimate ok:false
      // (stale-uid notFound, "no focused field", or an intercepted overlay with
      // its structured `intercepted` descriptor) must return as an
      // action-result{ok:false,...}, not a thrown tool-error that drops the
      // structured fields. Firefox already does this; this brings Chrome to parity.
      dispatchPromise = sendMessageToTabRaw(tabId, {
        type: "performInputAction",
        args,
      });
    } else if (mode === "native") {
      // Native OS input from the sidecar, with synthetic content-script fallbacks.
      dispatchPromise = this.runNativeInputAction(tabId, args);
    } else {
      // Synthetic (default) routes through the content-script world.
      dispatchPromise = this.runHumanInputAction(tabId, args);
    }
    const result: {
      ok: boolean;
      error?: string;
      navigated?: boolean;
      intercepted?: {
        tag: string;
        id?: string;
        classes?: string;
        role?: string;
        name?: string;
      };
      dispatchedTo?: { tag: string; name?: string };
      disabled?: boolean;
    } = await raceInputAgainstNavigation(tabId, dispatchPromise);

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: result.ok,
      error: result.error,
      ...((result as { navigated?: boolean }).navigated !== undefined
        ? { navigated: (result as { navigated?: boolean }).navigated }
        : {}),
      ...(result.intercepted !== undefined
        ? { intercepted: result.intercepted }
        : {}),
      ...(result.dispatchedTo !== undefined
        ? { dispatchedTo: result.dispatchedTo }
        : {}),
      ...(result.disabled !== undefined ? { disabled: result.disabled } : {}),
    });
  }

  // Leaves the focused field from the isolated world (performInputAction's
  // "commit"), after a trusted CDP or native fill/type that asked for commit.
  // Trusted typing makes the browser fire change on that blur itself, so none
  // is added. Best-effort reporting: a missing content script is ok:false.
  private async commitFocusedField(
    tabId: number
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const r = await sendMessageToTabRaw(tabId, {
        type: "performInputAction",
        args: { action: "commit", change: false },
      });
      return r && typeof r.ok === "boolean"
        ? r
        : { ok: false, error: "commit step returned no result" };
    } catch (e) {
      return { ok: false, error: "commit step failed: " + redactAccessMessage(String(e)) };
    }
  }

  // Resolve a snapshot uid to its VIEWPORT-CSS-px center via the isolated-world
  // readElementRect (which also scrolls it into view). readElementRect returns
  // getBoundingClientRect-style coords {x:left, y:top, width, height} — exactly
  // the space CDP Input.* expects (no DPR multiply). A missing uid (null) or an
  // unreachable content script is a legitimate ok:false ("take a fresh
  // snapshot"), never a thrown tool-error.
  private async resolveUidCenter(
    tabId: number,
    uid: string
  ): Promise<
    | { ok: true; x: number; y: number }
    | { ok: false; error: string }
  > {
    let rect:
      | { x: number; y: number; width: number; height: number }
      | null
      | undefined;
    try {
      rect = await sendMessageToTab(tabId, { type: "readElementRect", uid });
    } catch (e) {
      rect = null;
    }
    if (!rect) {
      return {
        ok: false,
        error: `Element uid '${uid}' not found — take a fresh snapshot (uids are reassigned each snapshot).`,
      };
    }
    return {
      ok: true,
      x: rect.x + rect.width / 2,
      y: rect.y + rect.height / 2,
    };
  }

  // engine:"cdp" uid-tool executor (Chrome/Edge only). Resolves the uid(s) to
  // viewport centers and dispatches TRUSTED Input.* via chrome.debugger — the
  // uid-tool analogue of dispatchCdpPointAction. press-key carries no uid and
  // dispatches to the focused element. fill-form resolves + fills each field in
  // order, stopping at the first that cannot be resolved (parity with the
  // synthetic fill-form). A debugger-attach failure is a reported ok:false.
  private async dispatchCdpInputAction(
    tabId: number,
    args: InputActionArgs
  ): Promise<{
    ok: boolean;
    error?: string;
    intercepted?: {
      tag: string;
      id?: string;
      classes?: string;
      role?: string;
      name?: string;
    };
    disabled?: boolean;
  }> {
    const attachError = (e: unknown): string =>
      "CDP input dispatch failed — could not attach the debugger (is DevTools open on this tab, or another debugger already attached?): " +
      String((e as { message?: unknown })?.message ?? e);

    // press-key: no uid — dispatch a trusted key event to the focused element.
    if (args.action === "press-key") {
      try {
        await cdpInputKey(tabId, args.key, args.modifiers);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: attachError(e) };
      }
    }

    // fill-form: resolve + fill each field in order; stop on the first miss.
    if (args.action === "fill-form") {
      for (const field of args.fields) {
        const center = await this.resolveUidCenter(tabId, field.uid);
        if (!center.ok) {
          return { ok: false, error: center.error };
        }
        try {
          await cdpInputFill(tabId, center.x, center.y, field.value);
        } catch (e) {
          return { ok: false, error: attachError(e) };
        }
        if (args.commit) {
          const left = await this.commitFocusedField(tabId);
          if (!left.ok) {
            return left;
          }
        }
      }
      return { ok: true };
    }

    // click / hover / fill: single uid → resolve its center, then dispatch.
    if (
      args.action === "click" ||
      args.action === "hover" ||
      args.action === "fill"
    ) {
      // Interception parity with the synthetic engine (issue #1): the CDP click
      // fires trusted events at a COORDINATE, so the renderer delivers them to
      // whatever hit-tests topmost there. A covering overlay/modal silently
      // swallows the click and the synthetic path's interception guard never
      // runs on this engine. Ask the isolated world to classify what covers the
      // target BEFORE dispatching, and surface it as `intercepted` (the server
      // already renders the "⚠ intercepted" warning). Best-effort: a classify
      // failure never blocks the click.
      let intercepted:
        | {
            tag: string;
            id?: string;
            classes?: string;
            role?: string;
            name?: string;
          }
        | undefined;
      // A disabled control ignores a trusted click too; the probe says so.
      let disabled = false;
      if (args.action === "click") {
        try {
          const cls = await sendMessageToTabRaw(tabId, {
            type: "performInputAction",
            args: { action: "classify-intercept", uid: args.uid },
          });
          if (cls && cls.intercepted) {
            intercepted = cls.intercepted;
          }
          disabled = !!(cls && cls.disabled);
        } catch (e) {
          /* best-effort — never block the click on a classify failure */
        }
        // Parity with the synthetic click arm: failIfIntercepted turns a covering
        // overlay into a hard stop — suppress the trusted click entirely (no
        // debugger attach, no dispatch) and report why, rather than clicking
        // through. The selector mirrors the server's intercepted renderer.
        if (intercepted && args.failIfIntercepted) {
          const sel = intercepted.id
            ? "#" + intercepted.id
            : intercepted.classes
              ? intercepted.tag + "." + intercepted.classes.split(" ")[0]
              : intercepted.tag;
          return {
            ok: false,
            intercepted,
            error: "click intercepted by " + sel,
          };
        }
      }
      const center = await this.resolveUidCenter(tabId, args.uid);
      if (!center.ok) {
        return { ok: false, error: center.error };
      }
      try {
        switch (args.action) {
          case "click":
            await cdpInputClick(
              tabId,
              center.x,
              center.y,
              "left",
              !!args.doubleClick
            );
            break;
          case "hover":
            await cdpInputHover(tabId, center.x, center.y);
            break;
          case "fill":
            await cdpInputFill(tabId, center.x, center.y, args.value);
            break;
        }
      } catch (e) {
        return { ok: false, error: attachError(e) };
      }
      if (args.action === "fill" && args.commit) {
        const left = await this.commitFocusedField(tabId);
        if (!left.ok) {
          return left;
        }
      }
      return {
        ok: true,
        ...(intercepted ? { intercepted } : {}),
        ...(disabled ? { disabled: true } : {}),
      };
    }

    // drag / type and anything else are not (yet) supported by the CDP engine —
    // those tools stay on the synthetic path (drag-element / type-text never
    // pass engine:"cdp"). Defensive: report rather than silently no-op.
    return {
      ok: false,
      error: `The CDP (trusted-input) engine does not support "${
        (args as { action: string }).action
      }" — use the default synthetic engine.`,
    };
  }

  // Coordinate (synthetic) executor. Forwards the {x,y} action to the ISOLATED
  // content-script world (performPointAction runs elementFromPoint → the click
  // event sequence) and replies with point-action-result. An off-point / stale
  // hit is a legitimate ok:false RESULT, not a thrown error — so it uses the raw
  // sender that does not throw on an {ok:false} payload.
  private async runPointAction(
    correlationId: string,
    tabId: number,
    args: PointActionArgs,
    engine?: "synthetic" | "cdp"
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const result =
      engine === "cdp"
        ? await this.dispatchCdpPointAction(tabId, args)
        : // Synthetic dispatch routes through the isolated content-script world,
          // which a navigating click tears down before the ack — race it against
          // tab navigation. The CDP path fires from the background (survives
          // navigation) and is left unwrapped.
          await raceInputAgainstNavigation(
            tabId,
            sendMessageToTabRaw(tabId, { type: "performPointAction", args })
          );

    await this.client.sendResourceToServer({
      resource: "point-action-result",
      correlationId,
      ok: !!(result && result.ok),
      ...(result && result.error !== undefined ? { error: result.error } : {}),
      ...(result && result.element !== undefined ? { element: result.element } : {}),
      ...(result && (result as { navigated?: boolean }).navigated !== undefined
        ? { navigated: (result as { navigated?: boolean }).navigated }
        : {}),
    });
  }

  // select-option executor. Forwards to the ISOLATED content-script world
  // (content-script.ts awaits selectOption) and races against tab navigation.
  private async runSelectOption(
    correlationId: string,
    tabId: number,
    args: { uid: string; option: string; exact?: boolean }
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const result =
      (await raceInputAgainstNavigation(
        tabId,
        sendMessageToTabRaw(tabId, { type: "selectOption", args })
      )) || { ok: false, error: "select-option produced no result." };

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!(result && result.ok),
      ...(result && result.error !== undefined ? { error: result.error } : {}),
      ...(result && (result as { selected?: string }).selected !== undefined
        ? { selected: (result as { selected?: string }).selected }
        : {}),
      ...(result && (result as { navigated?: boolean }).navigated !== undefined
        ? { navigated: (result as { navigated?: boolean }).navigated }
        : {}),
    });
  }

  // dismiss-overlays executor. Forwards to the ISOLATED content-script world
  // (content-script.ts calls dismissOverlays). No nav-race (synchronous; a
  // reject click stays on the page).
  private async runDismissOverlays(
    correlationId: string,
    tabId: number
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const result = (await sendMessageToTabRaw(tabId, {
      type: "dismissOverlays",
    })) || { ok: false, dismissed: [], error: "dismiss-overlays produced no result." };

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!(result && result.ok),
      ...(result && result.error !== undefined ? { error: result.error } : {}),
      ...(result && result.dismissed !== undefined
        ? { dismissed: result.dismissed }
        : {}),
      ...(result && result.method !== undefined ? { method: result.method } : {}),
    });
  }

  // engine:"cdp" (Chrome/Edge only): mirror the synthetic path's
  // resolve→act→describe order. FIRST describe the element under the point in
  // the isolated world — this both VALIDATES the point and captures the TRUE
  // target descriptor BEFORE the trusted Input.* dispatch mutates/navigates the
  // DOM. If nothing is under the point we return the off-point error and do NOT
  // fire a trusted event into empty space (mirrors the synthetic offPoint).
  // Reading the descriptor AFTER dispatch was wrong: a click/type that mutates
  // or navigates could leave a different (or no) element under the point, so a
  // post-dispatch describe-at MISS was reported as the action's own ok:false —
  // a FALSE failure for a trusted action that actually succeeded (double-submit
  // risk). We now report ok:true on a successful dispatch and hand back the
  // descriptor captured up front. A debugger-attach failure (DevTools already
  // open) is still a reported ok:false, not a thrown tool-error.
  private async dispatchCdpPointAction(
    tabId: number,
    args: PointActionArgs
  ): Promise<{ ok: boolean; error?: string; element?: PointElementDescriptor }> {
    // 1. Resolve + validate the point (read-only describe-at, isolated world),
    //    capturing the descriptor as it is BEFORE the trusted dispatch.
    const desc = await sendMessageToTabRaw(tabId, {
      type: "performPointAction",
      args: { action: "describe-at", x: args.x, y: args.y },
    });
    // 2. No element at the point → off-point: report ok:false and do NOT
    //    dispatch a trusted event into empty space (synthetic offPoint parity).
    if (desc && desc.ok === false) {
      return {
        ok: false,
        ...(desc.error !== undefined ? { error: desc.error } : {}),
      };
    }
    // 3. Dispatch the action as TRUSTED CDP Input events (refcounted "input"
    //    debugger attach — coexists with response-body capture).
    try {
      switch (args.action) {
        case "click-at":
          await cdpInputClick(
            tabId,
            args.x,
            args.y,
            args.button ?? "left",
            !!args.doubleClick
          );
          break;
        case "type-at":
          // C16: the CDP path must guard typability like the synthetic path
          // does. The describe-at descriptor captured in step 1 carries the
          // point-action-script `editable` flag; if the element under the point
          // is explicitly non-editable, don't insertText into nothing.
          if (desc && desc.element && desc.element.editable === false) {
            return {
              ok: false,
              error: "Point is not an editable field (CDP type).",
            };
          }
          await cdpInputType(tabId, args.x, args.y, args.text, !!args.submit);
          if (args.commit) {
            const left = await this.commitFocusedField(tabId);
            if (!left.ok) {
              return {
                ...left,
                ...(desc && desc.element !== undefined ? { element: desc.element } : {}),
              };
            }
          }
          break;
        case "hover-at":
          await cdpInputHover(tabId, args.x, args.y);
          break;
        case "scroll-at":
          await cdpInputScroll(tabId, args.x, args.y, args.dx, args.dy);
          break;
        default:
          return {
            ok: false,
            error: `The CDP engine does not support "${args.action}" yet.`,
          };
      }
    } catch (e) {
      return {
        ok: false,
        error:
          "CDP input dispatch failed — could not attach the debugger (is DevTools open on this tab, or another debugger already attached?): " +
          String((e as { message?: unknown })?.message ?? e),
      };
    }
    // 4. Trusted dispatch succeeded — return the descriptor captured in step 1
    //    (same shape the synthetic path returns), never a post-dispatch re-read.
    return {
      ok: true,
      ...(desc && desc.element !== undefined ? { element: desc.element } : {}),
    };
  }

  // Absolute page scroll (window.scrollTo). Routes to the ISOLATED content-script
  // world (scrollWindowTo) and replies with the shared action-result — there is
  // no element to describe. Omitting x/y leaves that axis unchanged.
  private async scrollWindow(
    correlationId: string,
    tabId: number,
    x?: number,
    y?: number
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);
    const result = await sendMessageToTabRaw(tabId, {
      type: "scrollWindowTo",
      x,
      y,
    });
    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!(result && result.ok),
      ...(result && result.error !== undefined ? { error: result.error } : {}),
    });
  }

  // Scroll a snapshot uid's element into view (centered) in the ISOLATED
  // content-script world. A stale/missing uid comes back as a legitimate
  // ok:false action-result (with the "take a fresh snapshot" hint), not a throw.
  private async scrollIntoViewByUid(
    correlationId: string,
    tabId: number,
    uid: string
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);
    const result = await sendMessageToTabRaw(tabId, {
      type: "scrollElementIntoView",
      uid,
    });
    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!(result && result.ok),
      ...(result && result.error !== undefined ? { error: result.error } : {}),
    });
  }

  // Runs the humanized orchestrator HERE, in the service worker, one content-
  // script message per step. The pacing (`sleep`) must not live in the page:
  // Chrome clamps every page timer in a hidden tab to one tick per second, so
  // an in-page loop made a click (8-40 cursor steps) take 8-40 s and a typed
  // character cost a second each in any background tab — past the 15 s broker
  // budget, with the action landing late. A service-worker timer does not care
  // whether the tab is visible. Same shape as Firefox's runHumanInputAction.
  //
  // RAW sender throughout: a covert-input ok:false (stale uid, intercepted
  // overlay, no focused field) is a legitimate action-result, not a thrown
  // tool-error — it preserves the structured {ok:false, intercepted, disabled,
  // dispatchedTo} that the real step (`instant`) hands back and runHumanInput
  // returns untouched.
  private async runHumanInputAction(tabId: number, args: InputActionArgs): Promise<any> {
    const stepFailed = (what: string): StepResult => ({
      ok: false,
      error: `${what} step returned no result`,
    });

    const deps: HumanInputDeps = {
      rng: Math.random,
      sleep,
      getCursor: () => this.cursorByTab.get(tabId) || { x: 100, y: 100 },
      setCursor: (p) => {
        this.cursorByTab.set(tabId, p);
      },
      readTargetInfo: async (uid) => {
        const info = await sendMessageToTabRaw(tabId, {
          type: "readElementRect",
          uid,
        });
        return info || null;
      },
      mouseMove: async (x, y) => {
        await sendMessageToTabRaw(tabId, { type: "dispatchMouseMoveStep", x, y });
      },
      typeChar: async (ch) => {
        const r = await sendMessageToTabRaw(tabId, {
          type: "typeCharStep",
          char: ch,
        });
        return r || stepFailed("type");
      },
      instant: async (a) => {
        const r = await sendMessageToTabRaw(tabId, {
          type: "performInputAction",
          args: a,
        });
        return r || stepFailed("instant");
      },
    };

    return runHumanInput(args, deps);
  }

  private async runNativeInputAction(tabId: number, args: InputActionArgs): Promise<any> {
    if (args.action === "fill" || args.action === "fill-form") {
      return this.runHumanInputAction(tabId, args);
    }

    const rng = Math.random;
    const screenRect = async (uid: string) => {
      const info = await sendMessageToTab(tabId, {
        type: "readElementScreenRect",
        uid,
      });
      return info;
    };
    const getCursor = (): Point => this.nativeCursorByTab.get(tabId) || { x: 200, y: 200 };
    const pathFrom = (from: Point, to: Point): NativeWaypoint[] =>
      mousePath(from, to, rng).map((s) => ({ x: s.x, y: s.y, delayMs: s.delayMs }));

    let gesture: NativeGesture;
    let landing: Point | null = null;

    if (args.action === "click" || args.action === "hover") {
      const info = await screenRect(args.uid);
      if (!info) return this.runHumanInputAction(tabId, args);
      const center: Point = {
        x: info.screenX + info.width / 2,
        y: info.screenY + info.height / 2,
      };
      const waypoints = pathFrom(getCursor(), center);
      landing = center;
      gesture =
        args.action === "click"
          ? { kind: "move-click", waypoints, button: "left", doubleClick: args.doubleClick }
          : { kind: "move", waypoints };
    } else if (args.action === "drag") {
      const fromInfo = await screenRect(args.fromUid);
      const toInfo = await screenRect(args.toUid);
      if (!fromInfo || !toInfo) return this.runHumanInputAction(tabId, args);
      const fromC: Point = {
        x: fromInfo.screenX + fromInfo.width / 2,
        y: fromInfo.screenY + fromInfo.height / 2,
      };
      const toC: Point = {
        x: toInfo.screenX + toInfo.width / 2,
        y: toInfo.screenY + toInfo.height / 2,
      };
      const from = pathFrom(getCursor(), fromC);
      const to = pathFrom(fromC, toC);
      landing = toC;
      gesture = { kind: "drag", from, to };
    } else if (args.action === "type") {
      const keys = typingPlan(args.text, rng).map((k) => ({
        char: k.char,
        delayMs: k.delayMs,
      }));
      gesture = { kind: "type", keys };
    } else if (args.action === "press-key") {
      gesture = { kind: "key", key: args.key, modifiers: args.modifiers };
    } else {
      return this.runHumanInputAction(tabId, args);
    }

    let res: NativeInputResponse;
    try {
      const client = await this.getNativeClient();
      res = await client.sendGesture(gesture);
    } catch (e) {
      res = { id: "", ok: false, error: String(e) };
    }

    if (!res.ok) {
      return this.runHumanInputAction(tabId, args);
    }

    if (landing) this.nativeCursorByTab.set(tabId, landing);

    if (args.action === "type" && args.submit) {
      try {
        const client = await this.getNativeClient();
        await client.sendGesture({ kind: "key", key: "Enter" });
      } catch (e) {
        /* submit best-effort */
      }
    }

    // type+commit: leave the field in the page (native keys are trusted, so
    // the browser fires change on that blur itself).
    if (args.action === "type" && args.commit) {
      return this.commitFocusedField(tabId);
    }

    return { ok: true };
  }

  private async getNativeClient(): Promise<NativeInputClient> {
    if (!this.nativeClient) {
      const port = await getSidecarPort();
      const secret = await getSecret();
      this.nativeClient = new NativeInputClient(port, secret);
    }
    return this.nativeClient;
  }

  private async evaluateScript(
    correlationId: string,
    tabId: number,
    functionSource: string,
    args?: unknown[],
    world?: "main" | "isolated" | "auto",
    engine?: "auto" | "cdp"
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const argv = args ?? [];
    let result: { ok: boolean; value?: unknown; error?: string };
    if (engine === "cdp") {
      // CSP-immune eval via chrome.debugger Runtime.evaluate (Chrome/Edge only).
      // Bypasses the page CSP entirely at the cost of the "started debugging this
      // browser" banner — opt-in, same tradeoff as capture-response-bodies.
      // engine:"cdp" overrides `world`.
      result = await cdpEval(tabId, functionSource, argv);
    } else if (world === "isolated") {
      // Isolated content-script world (CSP-immune DOM reads). Uses the raw
      // sender so a Chrome-CSP eval degrade comes back as eval-result ok:false
      // rather than a thrown tool-error. Guard the empty reply (no content
      // script in the tab) so it can never throw a raw TypeError reading
      // result.ok — mirrors the Firefox isolated branch.
      result = (await sendMessageToTabRaw(tabId, {
        type: "evaluateScriptIsolated",
        functionSource,
        args: argv,
      })) ?? { ok: false, error: "isolated evaluation produced no result." };
    } else {
      // "main", "auto" and an omitted world all run in the page's REAL world via
      // scripting.executeScript({world:"MAIN"}) — no <script> element, so the
      // extension's own CSP is not involved. Only the PAGE's CSP can refuse it
      // (script-src without 'unsafe-eval'); that comes back as an ok:false whose
      // text names the real cause and keeps engine:"cdp" as the last resort. On
      // Chrome the isolated world cannot eval either, so "auto" does NOT retry
      // there. executeScript rejections (no host access, a discarded or closed
      // tab) propagate untouched to the central handler.
      result = await runMainWorldEval(tabId, functionSource, argv, EVAL_TIMEOUT_MS);
    }

    await this.client.sendResourceToServer({
      resource: "eval-result",
      correlationId,
      ok: result.ok,
      value: result.value,
      error: result.error,
    });
  }

  private async uploadFile(
    correlationId: string,
    tabId: number,
    uid: string,
    filename: string,
    mimeType: string,
    base64: string
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const resultAttr = `data-bcmcp-result-${Date.now()}-${++evalKeyCounter}`;
    const result = await sendMessageToTab(tabId, {
      type: "uploadFile",
      uid,
      filename,
      mimeType,
      base64,
      resultAttr,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: result.ok,
      error: result.error,
    });
  }

  private async handleDialog(
    correlationId: string,
    tabId: number,
    action: "accept" | "dismiss",
    promptText?: string
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    // Run the dialog-arming IIFE in the page's MAIN world via
    // scripting.executeScript — the same route evaluate-script world:"main"
    // uses. The old route (content script appends an inline <script>) is
    // refused by Chromium on every page: a <script> element created from the
    // isolated world is governed by the EXTENSION's own CSP, so the script
    // never ran and the poll timed out. The builder still writes its result
    // onto a resultAttr; here the return value rides the executeScript
    // result instead, so parse that attribute out of the outcome.
    const resultAttr = `data-bcmcp-result-${Date.now()}-${++evalKeyCounter}`;
    const pageScript = buildDialogPageScript(action, promptText, resultAttr);
    const outcome = await runMainWorldEval(
      tabId,
      asMainWorldFunction(pageScript),
      [],
      PAGE_SETUP_TIMEOUT_MS
    );
    const result = pageSetupResult(outcome, resultAttr);

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: result.ok,
      error: result.error,
    });
  }

  private async emulate(
    correlationId: string,
    tabId: number,
    opts: {
      geolocation?: { latitude: number; longitude: number; accuracy?: number };
      userAgent?: string;
    }
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    if (opts.userAgent !== undefined) {
      if (opts.userAgent === "") {
        await clearUserAgentRule(tabId);
      } else {
        await applyUserAgentRule(tabId, opts.userAgent);
      }
    }

    // Same MAIN-world route as handleDialog (see there): the inline-<script>
    // route is refused by Chromium on every page.
    const resultAttr = `data-bcmcp-result-${Date.now()}-${++evalKeyCounter}`;
    const pageScript = buildEmulatePageScript(
      opts.geolocation,
      opts.userAgent,
      resultAttr
    );
    const outcome = await runMainWorldEval(
      tabId,
      asMainWorldFunction(pageScript),
      [],
      PAGE_SETUP_TIMEOUT_MS
    );
    const result = pageSetupResult(outcome, resultAttr);

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: result.ok,
      error: result.error,
    });
  }

  private async takeScreenshot(
    correlationId: string,
    tabId: number,
    opts: { fullPage?: boolean; uid?: string; format?: "png" | "jpeg" }
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const format: ImageFormat = opts.format === "jpeg" ? "jpeg" : "png";
    // captureVisibleTab only captures the active tab of the window, so activate
    // the target tab first and restore the user's foreground tab afterward (even
    // on throw) via the shared helper.
    const result = await this.withTabActivated<{
      mimeType: string;
      base64: string;
      warning?: string;
    }>(tabId, async () => {
      if (opts.uid) {
        return await this.captureElement(tabId, tab.windowId, opts.uid, format);
      } else if (opts.fullPage) {
        return await this.captureFullPage(tabId, tab.windowId, format);
      }
      return await this.captureViewport(tabId, tab.windowId, format);
    });

    await this.client.sendResourceToServer({
      resource: "screenshot",
      correlationId,
      mimeType: result.mimeType,
      base64: result.base64,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    });
  }

  private async captureViewport(
    tabId: number,
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<{ mimeType: string; base64: string; warning?: string }> {
    // Hidden window -> debugger capture at once; visible -> paced captureVisibleTab
    // with retries; a failure is reported with its real cause (viewport-capture.ts).
    return this.capturer.viewport(tabId, windowId, format);
  }

  // document.visibilityState of the page, read in the isolated world. A hidden
  // tab still answers this (one synchronous read). null = could not read (a
  // restricted page, no access, tab gone): callers then treat the page as visible.
  // The read queues behind the page's main thread, so a busy or hung page must not
  // be able to stall the screenshot: give up after a moment and treat it as unknown.
  private async readPageVisibility(tabId: number): Promise<string | null> {
    try {
      const read = browser.scripting
        .executeScript({
          target: { tabId },
          func: () => document.visibilityState,
        })
        .then((results) => {
          const value = results?.[0]?.result;
          return typeof value === "string" ? value : null;
        });
      return await Promise.race([
        read,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), VISIBILITY_READ_TIMEOUT_MS)),
      ]);
    } catch {
      return null;
    }
  }

  private async readWindowState(windowId: number | undefined): Promise<string | null> {
    if (windowId == null) return null;
    try {
      const w = await browser.windows.get(windowId);
      return typeof w?.state === "string" ? w.state : null;
    } catch {
      return null;
    }
  }

  // CDP viewport capture via the refcounted debugger. Uses its OWN "screenshot"
  // purpose (NOT "input") so a concurrent engine:"cdp" input action can't detach
  // the debugger mid-capture — and it still coexists with response-body capture
  // (the refcount only fully detaches when the last purpose releases). Returns
  // raw base64 (Page.captureScreenshot already returns bare base64, no prefix).
  private async captureViewportCdp(
    tabId: number,
    format: ImageFormat
  ): Promise<string> {
    const dbg = (chrome as any).debugger;
    if (!dbg) {
      throw new Error(
        "image readback failed and the CDP screenshot fallback is unavailable (chrome.debugger not present)."
      );
    }
    await attachDebugger(tabId, "screenshot");
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const res = (await Promise.race([
        dbg.sendCommand({ tabId }, "Page.captureScreenshot", {
          format,
          ...(format === "jpeg" ? { quality: 90 } : {}),
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `CDP Page.captureScreenshot produced no frame within ${CDP_SCREENSHOT_TIMEOUT_MS / 1000}s ` +
                    `(the page is not rendering, usually because its browser window is hidden or minimized)`
                )
              ),
            CDP_SCREENSHOT_TIMEOUT_MS
          );
        }),
      ]).finally(() => clearTimeout(timer))) as { data?: string };
      if (!res || !res.data) {
        throw new Error("CDP Page.captureScreenshot returned no data.");
      }
      return res.data;
    } finally {
      await detachDebugger(tabId, "screenshot");
    }
  }

  private async captureElement(
    tabId: number,
    windowId: number | undefined,
    uid: string,
    format: ImageFormat
  ): Promise<{ mimeType: string; base64: string }> {
    await this.capturer.requireVisible(tabId, windowId, "element");
    const rect = await sendMessageToTab(tabId, {
      type: "readElementRect",
      uid,
    });
    if (!rect) {
      throw new Error(
        `Element uid '${uid}' not found — take a fresh snapshot (uids are reassigned each snapshot).`
      );
    }
    await sleep(100);
    const dataUrl = await this.captureWindowWithRetry(windowId, format);
    await ensureOffscreen();
    const result = await browser.runtime.sendMessage({
      type: "cropElement",
      dataUrl,
      rect,
      format,
    });
    return result as { mimeType: string; base64: string };
  }

  // Capture the visible window: up to 3 paced attempts (a rejection or an empty
  // readback is a failure). Pacing, not backoff: Chrome allows 2 calls/second.
  private async captureWindowWithRetry(
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<string> {
    return this.capturer.captureWithRetry(windowId, format);
  }

  private async captureFullPage(
    tabId: number,
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<{ mimeType: string; base64: string; warning?: string }> {
    await this.capturer.requireVisible(tabId, windowId, "full-page");
    const dims = await sendMessageToTab(tabId, { type: "readPageDimensions" });
    const offsets = planFullPageSteps(dims);
    const captures: { offsetY: number; dataUrl: string }[] = [];
    const tooTall = offsets.length > MAX_FULL_PAGE_TILES;
    let tileError = tooTall;
    try {
      for (const y of tooTall ? [] : offsets) {
        await sendMessageToTab(tabId, { type: "scrollTo", y });
        await sleep(100);
        const dataUrl = await this.captureWindowWithRetry(windowId, format);
        captures.push({ offsetY: y, dataUrl });
      }
    } catch (e) {
      // A tile ultimately failed even after retries — abandon stitching and try
      // the single-viewport fallback below.
      tileError = true;
    } finally {
      await sendMessageToTab(tabId, { type: "scrollTo", y: dims.originalScrollY });
    }

    // Stitch on the offscreen document. Treat a throw OR an empty readback as a
    // stitch failure and fall through to the viewport fallback.
    let stitched: { mimeType: string; base64: string } | null = null;
    if (!tileError) {
      try {
        await ensureOffscreen();
        const result = (await browser.runtime.sendMessage({
          type: "stitchFullPage",
          captures,
          dims: {
            scrollWidth: dims.scrollWidth,
            scrollHeight: dims.scrollHeight,
            dpr: dims.dpr,
          },
          format,
        })) as { mimeType: string; base64: string };
        if (result && result.base64 && result.base64.length > 0) {
          stitched = result;
        }
      } catch (e) {
        stitched = null;
      }
    }
    if (stitched) {
      return stitched;
    }

    // Fallback: a single validated viewport capture, flagged with a warning.
    let fallbackUrl: string;
    try {
      fallbackUrl = await this.captureWindowWithRetry(windowId, format);
    } catch (e) {
      throw new Error(
        "image readback failed: " +
          ((e as { message?: string })?.message ?? String(e))
      );
    }
    const { base64 } = stripDataUrlPrefix(fallbackUrl);
    if (!base64) {
      throw new Error("image readback failed");
    }
    return {
      mimeType: mimeTypeForFormat(format),
      base64,
      warning: tooTall
        ? `The page is ${offsets.length} screens tall, over the ${MAX_FULL_PAGE_TILES}-screen limit for a full-page ` +
          `capture (Chrome allows 2 captures per second), so this is a single viewport capture. ` +
          `Use take-snapshot / get-tab-web-content to read the whole page as text.`
        : "Full-page stitch failed; returning a single viewport capture instead.",
    };
  }

  private async captureWindow(
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<string> {
    const options = { format, quality: 90 } as any;
    if (windowId != null) {
      return await browser.tabs.captureVisibleTab(windowId, options);
    }
    return await browser.tabs.captureVisibleTab(options);
  }

  private async navigateTab(
    correlationId: string,
    tabId: number,
    url: string,
    opts?: {
      waitUntil?: "complete" | "none";
      waitForSelector?: string;
      waitForText?: string;
      waitForUrl?: string;
      forceLoad?: boolean;
      timeoutMs?: number;
    }
  ): Promise<void> {
    if (!isNavigableUrl(url)) {
      throw new Error("Invalid URL (must be https, or http for localhost)");
    }
    if (await isDomainInDenyList(url)) {
      throw new Error("Domain in user defined deny list");
    }

    // Force a real document load to defeat in-app SPA routing (reload if the tab
    // is already at the target url, else navigate to it).
    let reload = false;
    if (opts?.forceLoad) {
      try {
        const current = await browser.tabs.get(tabId);
        reload = !!current && current.url === url;
      } catch {
        /* navigate normally */
      }
    }
    const start = () =>
      reload ? browser.tabs.reload(tabId, {}) : browser.tabs.update(tabId, { url });

    // waitUntil:"none" restores the old fire-and-forget echo.
    if (opts?.waitUntil === "none") {
      await start();
      await this.client.sendResourceToServer({
        resource: "navigated",
        correlationId,
        tabId,
        url,
      });
      return;
    }

    // Share ONE overall budget across settle-wait + condition-wait so their sum
    // stays under the 30s navigate-tab broker cap (mcp-server/timeouts.ts). They
    // used to run sequentially with independent budgets that ADD (≤8s + ≤29s =
    // ≤37s), which could time the request out even after the nav had settled.
    // Settle consumes ≤ settleBudget; conditions get the remainder of the cap.
    // Defaults are unchanged: any timeoutMs ≤ 20000 still yields the full
    // condition budget (only larger timeouts get clamped).
    const OVERALL_CAP_MS = 28000;
    const budget = Math.min(Math.max(opts?.timeoutMs ?? 15000, 0), 29000);
    const settleBudget = Math.min(budget, 8000);
    // Mark the document the tab shows before the navigation starts, for the
    // check before the reply. undefined when the page cannot be scripted.
    const leaving = await plantDocumentToken(tabId);
    // The navigation wait and the readiness probe share the settle budget.
    const settleDeadline = Date.now() + settleBudget;
    const nav = await navigateAndSettle(tabId, start, { timeoutMs: settleBudget });
    let mismatch: string | undefined;
    let finalTab: { url?: string; pendingUrl?: string; status?: string } | undefined;
    let committed = false;
    let replacedBy: number | undefined;
    try {
      if (!nav.gone()) {
        // The readiness probe waits for the document THIS navigation produced.
        // When nothing committed there is no such document, and probing the page
        // being left can only burn the budget: it may accept no content script at
        // all (a 204 from chrome://newtab/ waited out the full 8s here).
        if (nav.committed()) {
          await waitForTabReady(tabId, {
            timeoutMs: Math.max(0, settleDeadline - Date.now()),
          });
        }
        const conditionBudget = Math.min(
          budget,
          Math.max(0, OVERALL_CAP_MS - settleBudget)
        );
        mismatch = await this.awaitNavConditions(tabId, opts, conditionBudget);
      }
      try {
        finalTab = await browser.tabs.get(tabId);
      } catch {
        finalTab = undefined;
      }
      // Read while the watch is still listening: a commit that lands after the
      // settle window, during a waitFor* poll, still counts.
      committed = nav.committed();
      replacedBy = nav.replacedBy();
      // A url change the page being left makes while ours is in flight
      // (pushState, say) can be reported exactly like our commit once Chrome
      // drops pendingUrl (see navigateAndSettle). A commit replaces the
      // document, so if the tab still shows the one marked above, ours has not
      // committed, whatever url that document shows now; at the target itself
      // it has, since a same-document jump commits in place. A new document
      // (""), no answer, or a page that could not be marked leaves the events'
      // verdict as it is.
      if (committed && leaving !== undefined && finalTab && !isAtTarget(finalTab.url, url)) {
        if ((await readDocumentToken(tabId)) === leaving) committed = false;
      }
    } finally {
      nav.dispose();
    }

    if (!finalTab) {
      throw new Error(
        replacedBy !== undefined
          ? `Tab ${tabId} was replaced by tab ${replacedBy} while navigating to ${url}. Continue with tab ${replacedBy}.`
          : `Tab ${tabId} was closed while navigating to ${url}.`
      );
    }
    if (committed) {
      const finalUrl = finalTab.url || url;
      await this.client.sendResourceToServer({
        resource: "navigated",
        correlationId,
        tabId,
        url: mismatch ? `${finalUrl} — ${mismatch}` : finalUrl,
      });
      return;
    }
    // Until the navigation commits, tab.url is still the page being left and the
    // destination sits in pendingUrl. Reporting that url as where the tab
    // "navigated to" is exactly the old-url bug, so say it did not commit — and
    // only call it "still loading" while the tab really is.
    //
    // `url` stays readable to an OLDER server, which prints it verbatim after
    // "Navigated tab N to" (extensions update from the stores while npm
    // installs stay pinned): an unmet waitFor* condition is folded in as every
    // reply before `mismatch` existed did (a newer server strips it back off),
    // and a tab that has not committed any page yet — Chrome reports url "" for
    // it — is named for the initial empty document it shows, about:blank.
    const shown = finalTab.url || "about:blank";
    await this.client.sendResourceToServer({
      resource: "navigated",
      correlationId,
      tabId,
      url: mismatch ? `${shown} — ${mismatch}` : shown,
      committed: false,
      ...(finalTab.status === "loading" && finalTab.pendingUrl
        ? { pendingUrl: finalTab.pendingUrl }
        : {}),
      ...(mismatch ? { mismatch } : {}),
    });
  }

  // Poll the post-settle wait conditions until all hold or the budget elapses.
  // Returns a human-readable mismatch string for the first unmet condition, or
  // undefined when everything is satisfied (or nothing was requested). DOM
  // predicates run in the isolated world via scripting.executeScript (func) —
  // CSP-immune; waitForUrl is a pure background tabs.get substring match.
  private async awaitNavConditions(
    tabId: number,
    opts:
      | { waitForSelector?: string; waitForText?: string; waitForUrl?: string }
      | undefined,
    timeoutMs: number
  ): Promise<string | undefined> {
    if (!opts) return undefined;
    const { waitForSelector, waitForText, waitForUrl } = opts;
    if (!waitForSelector && !waitForText && !waitForUrl) return undefined;
    const deadline = Date.now() + timeoutMs;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    while (true) {
      let selOk = true;
      let textOk = true;
      let urlOk = true;
      if (waitForUrl) {
        try {
          const t = await browser.tabs.get(tabId);
          urlOk = !!(t && t.url && t.url.includes(waitForUrl));
        } catch {
          urlOk = false;
        }
      }
      if (waitForSelector) {
        try {
          // Shadow-aware: a selector matching only inside a shadow tree must
          // count (the old document.querySelector probe never saw it). The
          // selector still cannot cross a shadow boundary (standard CSS).
          // deepMatchesProbed adapts (doc, selector) to the (selector) shape
          // executeScript's func receives — injecting deepMatches directly
          // would pass the selector string as `doc`.
          const r = await chrome.scripting.executeScript({
            target: { tabId },
            func: deepMatchesProbed,
            args: [waitForSelector],
          });
          selOk = !!(r && r[0] && (r[0] as { result?: unknown }).result);
        } catch {
          selOk = false;
        }
      }
      if (waitForText) {
        try {
          // Shadow-aware text probe (see pageTextProbe): innerText alone
          // never sees shadow-tree text. The injected func must be the
          // self-contained probe itself — an arrow closure capturing
          // pageHasText would serialize to a reference to a binding that does
          // not exist in the page.
          const r = await chrome.scripting.executeScript({
            target: { tabId },
            func: pageTextProbe,
            args: [waitForText],
          });
          textOk = !!(r && r[0] && (r[0] as { result?: unknown }).result);
        } catch {
          textOk = false;
        }
      }
      if (selOk && textOk && urlOk) return undefined;
      if (Date.now() >= deadline) {
        if (!urlOk) return `expected url "${waitForUrl}" not found`;
        if (!selOk) return `expected selector "${waitForSelector}" not found`;
        return `expected text "${waitForText}" not found`;
      }
      await sleep(200);
    }
  }

  private async navigatePageHistory(
    correlationId: string,
    tabId: number,
    direction: "back" | "forward" | "reload",
    bypassCache?: boolean
  ): Promise<void> {
    switch (direction) {
      case "back":
        await browser.tabs.goBack(tabId);
        break;
      case "forward":
        await browser.tabs.goForward(tabId);
        break;
      case "reload":
        await browser.tabs.reload(tabId, { bypassCache: !!bypassCache });
        break;
    }
    await this.client.sendResourceToServer({
      resource: "navigated",
      correlationId,
      tabId,
    });
  }

  // Activates the tab in its window and, unless focusWindow is false, focuses
  // that window too: it comes to the front and takes the keyboard, so what the
  // user types into another app lands in this page until they switch back.
  // The reply says which happened.
  private async selectTab(
    correlationId: string,
    tabId: number,
    focusWindow?: boolean
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    await browser.tabs.update(tabId, { active: true });
    let windowFocused = false;
    if (focusWindow !== false && tab.windowId != null) {
      await browser.windows.update(tab.windowId, { focused: true });
      windowFocused = true;
    }
    await this.client.sendResourceToServer({
      resource: "tab-selected",
      correlationId,
      tabId,
      windowFocused,
    });
  }

  private async resizeWindow(
    correlationId: string,
    tabId: number,
    width: number,
    height: number
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.windowId != null) {
      await browser.windows.update(tab.windowId, { width, height });
    }
    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: true,
    });
  }

  private async getActiveTab(correlationId: string): Promise<void> {
    const tabs = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    await this.client.sendResourceToServer({
      resource: "active-tab",
      correlationId,
      tab: tabs[0] ?? null,
    });
  }

  // Reads the per-tab console ring buffer populated by the document_start
  // capture scripts. Those scripts are only registered when console capture is
  // opted into, and that opt-in is OFF by default — so when it is off the buffer
  // is empty for a reason, and returning an empty list would read as "the page
  // logged nothing". Fail loudly instead, and say exactly what to flip: the
  // toggle AND a reload, since registration is document_start and cannot
  // retroactively capture a page that is already loaded.
  private async getConsoleMessages(
    correlationId: string,
    tabId: number,
    limit?: number
  ): Promise<void> {
    if (!(await isConsoleCaptureEnabled())) {
      throw new Error(
        `Console capture is disabled — it is OFF by default, because capturing ` +
          `replaces the page's console methods, which some sites detect and ` +
          `treat as automation. No console output has been recorded. ` +
          `To enable it, ask the user to turn on "${CONSOLE_CAPTURE_TOGGLE_LABEL}" ` +
          `in the FoxPilot extension's options page (Automation section), then ` +
          `RELOAD the page: capture is installed at document_start, so pages ` +
          `already open when it is enabled are still not captured.`
      );
    }
    const entries = getConsoleEntries(tabId, limit);
    await this.client.sendResourceToServer({
      resource: "console-messages",
      correlationId,
      entries,
    });
  }

  private async getNetworkRequestsForTab(
    correlationId: string,
    tabId: number,
    opts: { filter?: string; limit?: number; includeBody?: boolean }
  ): Promise<void> {
    // `includeBody` toggles best-effort REQUEST-body capture (covert, via the
    // onBeforeRequest `requestBody` extraInfoSpec) FOR THIS TAB ONLY. Bodies are
    // captured at request time, so this only affects FUTURE requests.
    if (opts.includeBody !== undefined) {
      setBodyCaptureEnabled(tabId, opts.includeBody);
    }
    const requests = getNetworkRequests(tabId, {
      filter: opts.filter,
      limit: opts.limit,
    });
    await this.client.sendResourceToServer({
      resource: "network-requests",
      correlationId,
      requests,
      // RESPONSE-body capture needs the opt-in chrome.debugger path. When the
      // caller asked for bodies, report whether that tab is currently attached so
      // the tool can be honest about whether `body` will be populated (request
      // bodies ride along covertly regardless).
      ...(opts.includeBody
        ? { bodyCaptureSupported: isDebuggerAttached(tabId) }
        : {}),
    });
  }

  // Opt-in DEEP response-body capture via chrome.debugger (Chrome/Edge). Attaches
  // the debugger to the tab (shows the "started debugging" banner, detectable by
  // the site) so RESPONSE bodies land in the same per-tab buffer the covert
  // webRequest path uses; `enabled:false` detaches. The deny-list + host-permission
  // gate throws propagate (opening the grant UI); an attach/detach failure is
  // reported as ok:false rather than thrown.
  private async setResponseBodyCapture(
    correlationId: string,
    req: { tabId: number; enabled: boolean }
  ): Promise<void> {
    const tab = await browser.tabs.get(req.tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    // True only while an attach THIS call established has not yet been
    // successfully reported. A blanket `finally { detach }` would be wrong here
    // — a reported enable:true is a deliberate LONG-LIVED attach — so the
    // rollback is scoped to the failure path: if we cannot tell the caller the
    // capture is on, we must not leave the tab attached (banner up, debugger
    // held) while replying enabled:false, or the reported state contradicts the
    // real state and nothing will ever release it.
    let rollbackAttach = false;
    try {
      if (req.enabled) {
        // Purposes are a Set, not a counter: if the tab ALREADY held "network"
        // this attach is a no-op and a rollback would destroy the pre-existing
        // capture its original owner is still relying on. Only a hold this call
        // actually established may be rolled back.
        const alreadyHeld = isDebuggerAttached(req.tabId);
        await attachDebugger(req.tabId, "network");
        rollbackAttach = !alreadyHeld;
      } else {
        await detachDebugger(req.tabId, "network");
      }
      await this.client.sendResourceToServer({
        resource: "response-body-capture",
        correlationId,
        ok: true,
        enabled: req.enabled,
        supported: true,
      });
      // Reported successfully — the attach is now the caller's to hold.
      rollbackAttach = false;
    } catch (error) {
      if (rollbackAttach) {
        await detachDebugger(req.tabId, "network").catch(() => {});
      }
      await this.client.sendResourceToServer({
        resource: "response-body-capture",
        correlationId,
        ok: false,
        enabled: false,
        supported: true,
        error: String((error as any)?.message ?? error),
      });
    }
  }

  // --- Privileged background-context HTTP + cookie tools ---
  // These run in the service worker (not the page world), so they are immune to
  // the visited page's CSP and use the real cookie jar. They gate on a URL when
  // one is derivable (deny-list + host permission); the gate throws propagate so
  // the permission-grant UI opens. Operational failures from the browser-http
  // helper are reported as `ok:false` rather than thrown.

  private async getCookiesForServer(
    correlationId: string,
    opts: { url?: string; domain?: string; name?: string; names?: string[] }
  ): Promise<void> {
    const gateUrl =
      opts.url ?? (opts.domain ? `https://${opts.domain}/` : undefined);
    if (gateUrl) {
      if (await isDomainInDenyList(gateUrl)) {
        throw new Error("Domain in user defined deny list");
      }
      await this.checkForUrlPermission(gateUrl, { nonTab: true });
    }

    try {
      const cookies = await getCookies(opts);
      await this.client.sendResourceToServer({
        resource: "cookies",
        correlationId,
        ok: true,
        cookies,
      });
    } catch (error) {
      await this.client.sendResourceToServer({
        resource: "cookies",
        correlationId,
        ok: false,
        error: String((error as any)?.message ?? error),
      });
    }
  }

  private async browserFetchForServer(
    correlationId: string,
    params: BrowserFetchParams & { tabId?: number }
  ): Promise<void> {
    if (typeof params.tabId === "number") {
      await this.browserFetchInTab(correlationId, params.tabId, params);
      return;
    }
    if (await isDomainInDenyList(params.url)) {
      throw new Error("Domain in user defined deny list");
    }
    await this.checkForUrlPermission(params.url, { nonTab: true });

    try {
      const result = await browserFetch(params);
      await this.client.sendResourceToServer({
        resource: "browser-fetch-result",
        correlationId,
        ...result,
        context: "background",
      });
    } catch (error) {
      await this.client.sendResourceToServer({
        resource: "browser-fetch-result",
        correlationId,
        ok: false,
        error: String((error as any)?.message ?? error),
        context: "background",
      });
    }
  }

  // browser-fetch with a tabId: the request is made INSIDE the tab, as the page
  // (page Origin/Referer/cookies; the page's CORS applies), through the isolated
  // content-script world. Gating order: a tab the extension cannot script is
  // refused first (resolveTabFetchTarget: chrome://, about:, no URL), then the
  // deny list on the tab URL AND on the resolved target URL, then host
  // permission on the TAB URL (the injection needs it; the request itself is
  // made by the page, so the target needs none). The timeout is raced from the
  // service worker (tab-fetch.ts), never with a page timer.
  private async browserFetchInTab(
    correlationId: string,
    tabId: number,
    params: BrowserFetchParams
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    const { tabOrigin, targetUrl } = resolveTabFetchTarget(
      tabId,
      tab.url,
      params.url
    );
    if (await isDomainInDenyList(tab.url as string)) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    if (await isDomainInDenyList(targetUrl)) {
      throw new Error("Domain in user defined deny list");
    }
    await this.checkForUrlPermission(tab.url);

    const result = await runFetchInTab(
      tabId,
      {
        url: targetUrl,
        expectOrigin: tabOrigin,
        method: params.method,
        headers: params.headers,
        body: params.body,
        bodyBase64: params.bodyBase64,
        credentials: params.credentials,
        redirect: params.redirect,
        maxBytes: params.maxBytes,
      },
      params.timeoutMs
    );
    await this.client.sendResourceToServer({
      resource: "browser-fetch-result",
      correlationId,
      ...result,
      context: "tab",
      tabOrigin,
    });
  }

  private async streamStartForServer(
    correlationId: string,
    params: StreamStartParams
  ): Promise<void> {
    if (await isDomainInDenyList(params.url)) {
      throw new Error("Domain in user defined deny list");
    }
    await this.checkForUrlPermission(params.url, { nonTab: true });

    try {
      const result = await startStream(params);
      await this.client.sendResourceToServer({
        resource: "stream-started",
        correlationId,
        ...result,
      });
    } catch (error) {
      await this.client.sendResourceToServer({
        resource: "stream-started",
        correlationId,
        ok: false,
        error: String((error as any)?.message ?? error),
      });
    }
  }

  private async streamPollForServer(
    correlationId: string,
    streamId: string,
    sinceIndex?: number
  ): Promise<void> {
    try {
      const result = await pollStream(streamId, sinceIndex ?? 0);
      await this.client.sendResourceToServer({
        resource: "stream-frames",
        correlationId,
        ...result,
      });
    } catch (error) {
      await this.client.sendResourceToServer({
        resource: "stream-frames",
        correlationId,
        ok: false,
        streamId,
        frames: [],
        nextIndex: sinceIndex ?? 0,
        done: true,
        error: String((error as any)?.message ?? error),
      });
    }
  }

  private async streamCloseForServer(
    correlationId: string,
    streamId: string
  ): Promise<void> {
    await closeStream(streamId);
    await this.client.sendResourceToServer({
      resource: "stream-closed",
      correlationId,
      ok: true,
    });
  }

  private async waitForText(
    correlationId: string,
    tabId: number,
    text: string | string[],
    timeoutMs?: number
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    const deadline = Date.now() + (timeoutMs ?? 30000);
    let found = false;
    let matched: string | undefined;
    while (true) {
      const result = await sendMessageToTab(tabId, {
        type: "waitForText",
        text,
        // ONE immediate check per round. This loop owns the deadline and the
        // 300 ms spacing; an in-page wait would run on a page timer, which a
        // hidden tab clamps to 1/s (1/min after 5+ min hidden).
        timeoutMs: 0,
      });
      if (result.found) {
        found = true;
        if (Array.isArray(text)) {
          matched = result.matched;
        }
        break;
      }
      if (Date.now() >= deadline) {
        break;
      }
      await sleep(300);
    }
    await this.client.sendResourceToServer({
      resource: "wait-for-text-result",
      correlationId,
      found,
      ...(matched !== undefined ? { matched } : {}),
    });
  }

  private async reorderTabs(
    correlationId: string,
    tabOrder: number[]
  ): Promise<void> {
    for (let newIndex = 0; newIndex < tabOrder.length; newIndex++) {
      const tabId = tabOrder[newIndex];
      await browser.tabs.move(tabId, { index: newIndex });
    }
    await this.client.sendResourceToServer({
      resource: "tabs-reordered",
      correlationId,
      tabOrder,
    });
  }

  private async findAndHighlightText(
    correlationId: string,
    tabId: number,
    queryPhrase: string
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForGlobalPermission(["activeTab"]);

    const result = await sendMessageToTab(tabId, {
      type: "findHighlight",
      queryPhrase,
    });

    await this.client.sendResourceToServer({
      resource: "find-highlight-result",
      correlationId,
      noOfResults: result.count,
    });
  }

  private async groupTabs(
    correlationId: string,
    tabIds: number[],
    isCollapsed: boolean,
    groupColor: TabGroupColor,
    groupTitle: string
  ): Promise<void> {
    const groupId = await browser.tabs.group({ tabIds });
    const tabGroup = await browser.tabGroups.update(groupId, {
      collapsed: isCollapsed,
      color: groupColor,
      title: groupTitle,
    });
    await this.client.sendResourceToServer({
      resource: "new-tab-group",
      correlationId,
      groupId: tabGroup.id,
    });
  }
}
