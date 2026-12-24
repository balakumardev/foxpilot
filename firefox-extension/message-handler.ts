import type { ServerMessageRequest } from "@foxpilot/common";
import { settleSnapshot } from "@foxpilot/common";
import {
  selectTabs,
  COOKIE_STORE_ID_PATTERN,
  buildTabAccessMessage,
  classifyTabUrl,
  isPageAccessError,
  originOfTabUrl,
} from "@foxpilot/common";
import { diagnoseFirefoxTabAccess, gateFirefoxTabUrl, ownExtensionOrigin } from "./tab-access";
import { ExtensionTransport } from "./transport";
import { isCommandAllowed, isDomainInDenyList, COMMAND_TO_TOOL_ID, addAuditLogEntry, requiresAutomationMode, isAutomationModeEnabled, getInputRealismMode, getSidecarPort, getSecret, isConsoleCaptureEnabled, CONSOLE_CAPTURE_TOGGLE_LABEL } from "./extension-config";
import { buildSnapshot } from "./injected/snapshot-script";
import { performInputAction } from "./injected/action-script";
import {
  performPointAction,
  scrollWindowTo,
  scrollElementIntoView,
} from "./injected/point-action-script";
import { selectOption } from "./injected/select-option-script";
import { dismissOverlays } from "./injected/dismiss-overlays-script";
import { extractPageContent } from "./injected/page-content-script";
import {
  pageHasText,
  pageTextProbe,
  deepMatchesProbed,
} from "./injected/page-text-script";
import { dispatchMouseMoveStep, typeCharStep, readElementScreenRect } from "./injected/humanize-steps";
import { runHumanInput, HumanInputDeps, StepResult } from "./humanize/run-human-input";
import { mousePath, typingPlan, Point } from "./humanize/motion-model";
import { NativeInputClient } from "./native-input-client";
import { NativeGesture, NativeWaypoint, NativeInputResponse } from "@foxpilot/common";
import {
  buildEvalPageScript,
  buildDialogPageScript,
  buildEmulatePageScript,
  runInPageWorld,
  buildIsolatedEvalCode,
} from "./injected/page-world";
import { raceInputAgainstNavigation } from "./nav-race";
import { resolveTabFetchTarget, runFetchInTab } from "./tab-fetch";
import {
  waitForTabReady,
  execWithReadyRetry,
  navigateAndSettle,
  plantDocumentToken,
  readDocumentToken,
  isAtTarget,
} from "./nav-ready";
import { performFileUpload, FileUploadResult } from "./injected/upload-script";
import { setTabUserAgent } from "./emulate";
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
} from "./network-capture";
import {
  getCookies,
  browserFetch,
  startStream,
  pollStream,
  closeStream,
} from "./browser-http";
import type {
  GetCookiesServerMessage,
  BrowserFetchServerMessage,
  StreamStartServerMessage,
  StreamPollServerMessage,
  StreamCloseServerMessage,
} from "@foxpilot/common";

// The argument shape accepted by the injected `performInputAction` function.
type InputActionArgs = Parameters<typeof performInputAction>[1];

// The argument shape accepted by the injected `performPointAction` function.
type PointActionArgs = Parameters<typeof performPointAction>[1];

// What the injected `buildSnapshot` returns (see injected/snapshot-script.ts).
type SnapshotRead = {
  tree: string;
  isTruncated: boolean;
  total?: number;
  hasMore?: boolean;
  error?: string;
  docState?: { readyState: string; url: string; bodyChildren: number };
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// Monotonic counter combined with Date.now() to build a unique per-call result
// attribute key (data-bcmcp-result-<key>), so concurrent evaluate-script calls
// against the same tab never read each other's results.
let evalKeyCounter = 0;

// How long to wait for the in-page result attribute to appear before giving up
// (and reporting a likely-CSP timeout). The broker's evaluate-script response
// timeout (30s) is comfortably larger than this.
const EVAL_TIMEOUT_MS = 10000;

// world:"main" on Firefox when the page's CSP blocked the injected <script>. It
// does NOT retry (only world:"auto" does), so it says what the caller can do.
// Firefox has no debugger, so engine:"cdp" is deliberately not offered.
const FIREFOX_MAIN_WORLD_CSP_MESSAGE =
  "The page's Content-Security-Policy blocked the injected script (the page forbids inline script execution), " +
  'and world:"main" does not retry. Use world:"isolated" (or world:"auto", which falls back to it by itself): ' +
  "it runs through executeScript, which is CSP-immune on Firefox, but it cannot see the page's own JS globals " +
  "and runs synchronously. Reading state with take-snapshot / get-tab-web-content / get-network-requests / " +
  "get-cookies (default cookie store only) / the coordinate tools also works.";

// handle-dialog and emulate inject a SYNCHRONOUS page-world script (it just
// installs overrides/shims and writes the result attribute), so the result
// appears on the first poll. A short ceiling is plenty; a CSP-blocked page times
// out with a CSP hint (surfaced as ok:false) rather than throwing.
const PAGE_SETUP_TIMEOUT_MS = 5000;

/**
 * Returns whether a URL is allowed for in-tab navigation: https:// always, and
 * http:// only for loopback hosts — localhost, 127.0.0.1, and the IPv6
 * loopback [::1] (convenient for local dev). The WHATWG URL parser reports the
 * IPv6 loopback host as the bracketed literal "[::1]".
 */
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

/**
 * Injected (via executeScript) to measure an element identified by a snapshot
 * uid for the element-crop screenshot mode. Scrolls the element into view, then
 * returns its viewport-relative bounding rect plus the device pixel ratio (so
 * the compositor can convert CSS px to the device px of the captured bitmap).
 * Returns null if the uid no longer resolves. Also the humanized cursor path's
 * target lookup. The uid may be stamped inside a shadow root (open, or closed
 * via the extension APIs) — the same deep lookup the injected actions use, and
 * the same body as chrome-extension/content-script.ts's copy.
 *
 * MUST be self-contained: it is stringified and runs in the page's JS world with
 * no access to this module. Exported only for its unit test.
 */
export function readElementRect(
  doc: Document,
  uid: string
): {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
} | null {
  // Elements allowed to host a shadow root (attachShadow's list) plus autonomous custom elements —
  // the closed-root APIs are only worth calling for these.
  const SHADOW_HOST_TAGS: Record<string, true> = { article: true, aside: true, blockquote: true, body: true,
    div: true, footer: true, h1: true, h2: true, h3: true, h4: true, h5: true, h6: true, header: true,
    main: true, nav: true, p: true, section: true, span: true };

  // Open root, else a closed root via the extension-only APIs (content-script world only):
  // Firefox exposes a read-only `openOrClosedShadowRoot` PROPERTY (Fx 63+); Chrome exposes
  // `chrome.dom.openOrClosedShadowRoot(el)` (Chrome 88+, no permission). Neither exists in the page world.
  // PERF (measured): chrome.dom.openOrClosedShadowRoot costs 2.5-8.6 µs per call and div/span are host
  // candidates, so walks memoize the closed-root probe PER INJECTED-FUNCTION CALL. The cache is declared
  // inside the exported function (never module scope). Async selectOption must not reuse it across awaits.
  const closedRootCache = new Map<Element, ShadowRoot | null>();
  function shadowRootOf(el: Element): ShadowRoot | null {
    const open = (el as any).shadowRoot as ShadowRoot | null | undefined;
    if (open) return open;
    const tag = el.localName;
    if (tag.indexOf("-") < 0 && !SHADOW_HOST_TAGS[tag]) return null;
    if (closedRootCache.has(el)) return closedRootCache.get(el) as ShadowRoot | null;
    let found: ShadowRoot | null = null;
    try { const ff = (el as any).openOrClosedShadowRoot; if (ff) found = ff as ShadowRoot; } catch (_) {}
    if (!found) {
      try {
        const dom = (globalThis as any).chrome && (globalThis as any).chrome.dom;
        if (dom && typeof dom.openOrClosedShadowRoot === "function") found = (dom.openOrClosedShadowRoot(el) as ShadowRoot) || null;
      } catch (_) {}
    }
    closedRootCache.set(el, found);
    return found;
  }
  // Tree-of-trees search (document tree + every reachable shadow tree, incl. unassigned light nodes'
  // roots). Use for uid resolution and for clearing stale uids — NOT for listing (listing is flat-tree).
  // Two passes: OPEN roots first (a plain .shadowRoot read, no extension call), then — only on a miss —
  // closed roots too, so a light-DOM or open-root match never pays for the closed-root probe.
  function deepQuery(root: Document | ShadowRoot, sel: string): Element | null {
    function walk(r: Document | ShadowRoot, closed: boolean): Element | null {
      const hit = r.querySelector(sel);
      if (hit) return hit;
      const all = r.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const sr = closed ? shadowRootOf(all[i]) : ((all[i] as any).shadowRoot as ShadowRoot | null);
        if (sr) { const h = walk(sr, closed); if (h) return h; }
      }
      return null;
    }
    return walk(root, false) || walk(root, true);
  }

  const el = deepQuery(doc, '[data-bcmcp-uid="' + uid + '"]');
  if (!el) {
    return null;
  }
  try {
    (el as { scrollIntoView?: (opts?: unknown) => void }).scrollIntoView?.({
      block: "center",
      inline: "center",
    });
  } catch (e) {
    /* ignore — capture whatever is visible */
  }
  const rect = (el as Element).getBoundingClientRect();
  const win = doc.defaultView as (Window & typeof globalThis) | null;
  const dpr = win && win.devicePixelRatio ? win.devicePixelRatio : 1;
  return {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
    dpr,
  };
}

/**
 * Injected (via executeScript) to read the full document dimensions, current
 * viewport size, device pixel ratio, and current scroll position for the
 * full-page stitch mode.
 *
 * MUST be self-contained: it is stringified and runs in the page's JS world.
 */
function readPageDimensions(doc: Document): {
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  dpr: number;
  originalScrollY: number;
} {
  const win = doc.defaultView as (Window & typeof globalThis) | null;
  const body = doc.body;
  const docEl = doc.documentElement;
  const scrollWidth = Math.max(
    body ? body.scrollWidth : 0,
    docEl ? docEl.scrollWidth : 0
  );
  const scrollHeight = Math.max(
    body ? body.scrollHeight : 0,
    docEl ? docEl.scrollHeight : 0
  );
  const clientWidth = docEl ? docEl.clientWidth : win ? win.innerWidth : 0;
  const clientHeight = docEl ? docEl.clientHeight : win ? win.innerHeight : 0;
  const dpr = win && win.devicePixelRatio ? win.devicePixelRatio : 1;
  const originalScrollY = win ? win.scrollY : 0;
  return {
    scrollWidth,
    scrollHeight,
    clientWidth,
    clientHeight,
    dpr,
    originalScrollY,
  };
}

export class MessageHandler {
  private client: ExtensionTransport;

  // Per-tab virtual cursor position for continuous human-like mouse paths.
  private cursorByTab: Map<number, Point> = new Map();

  // Per-tab REAL (screen-coordinate) cursor position for the native executor, so
  // successive native gestures start from where the OS cursor last landed.
  private nativeCursorByTab: Map<number, Point> = new Map();

  // Lazily-built native-input sidecar client (built on first native use).
  private nativeClient: NativeInputClient | null = null;

  constructor(client: ExtensionTransport) {
    this.client = client;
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
    // previous tab. Recovers background tabs frozen by the browser's background
    // throttling (empty snapshots / timeouts) without stealing focus.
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

  // When a tab-scoped command fails with one of the browser's vague "cannot access
  // this page" refusals, read the real state of the tab and replace the message
  // with one that names the cause, the place to fix it and the recovery. Every
  // other error is returned as the very same object. Never throws, and never
  // reloads or activates a tab. (Firefox's refusal strings are not verified live;
  // see tab-access.ts.)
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
        await diagnoseFirefoxTabAccess(tabId, message, activateTabRequested)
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
        await this.findAndHighlightText(
          req.correlationId,
          req.tabId,
          req.queryPhrase
        );
        break;
      case "group-tabs":
        await this.groupTabs(
          req.correlationId,
          req.tabIds,
          req.isCollapsed,
          req.groupColor as browser.tabGroups.Color,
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
        await this.handleGetCookies(req.correlationId, req);
        break;
      case "browser-fetch":
        await this.handleBrowserFetch(req.correlationId, req);
        break;
      case "stream-start":
        await this.handleStreamStart(req.correlationId, req);
        break;
      case "stream-poll":
        await this.handleStreamPoll(req.correlationId, req);
        break;
      case "stream-close":
        await this.handleStreamClose(req.correlationId, req);
        break;
      case "capture-response-bodies":
        // Firefox has no chrome.debugger; response bodies are already captured
        // covertly via get-network-requests includeBody (filterResponseData).
        // Report unsupported so the model knows to just use includeBody here.
        await this.client.sendResourceToServer({
          resource: "response-body-capture",
          correlationId: req.correlationId,
          ok: true,
          enabled: false,
          supported: false,
        });
        break;
      default:
        const _exhaustiveCheck: never = req;
        console.error("Invalid message received:", req);
    }
  }

  private async addAuditLogForReq(req: ServerMessageRequest) {
    // Get the URL in context (either from param or from the tab)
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
      // The container the agent ASKED for: this entry is written before the tab
      // is opened, so a refused open is listed too.
      ...(req.cmd === "open-tab" && req.cookieStoreId
        ? { cookieStoreId: req.cookieStoreId }
        : {}),
    };
    
    await addAuditLogEntry(auditEntry);
  }

  private async openUrl(
    correlationId: string,
    url: string,
    cookieStoreId?: string
  ): Promise<void> {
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

    if (cookieStoreId !== undefined && !COOKIE_STORE_ID_PATTERN.test(cookieStoreId)) {
      throw new Error(
        `Invalid cookieStoreId "${cookieStoreId}" (expected firefox-default, firefox-private or firefox-container-N)`
      );
    }

    // cookieStoreId needs the "cookies" permission, which the extension already
    // has. Listing container names would need "contextualIdentities", so the ids
    // come from get-list-of-open-tabs instead.
    let tab: browser.tabs.Tab;
    try {
      tab = await browser.tabs.create({
        url,
        active: false,
        ...(cookieStoreId !== undefined ? { cookieStoreId } : {}),
      });
    } catch (e) {
      if (cookieStoreId === undefined) {
        throw e;
      }
      // An unknown container, containers turned off, or a store that does not
      // match the window Firefox picks. The tab opens in the front window, which
      // is a private one only when FoxPilot is allowed in private windows. A
      // private window takes only the private store, a normal window every
      // store but that one. Firefox's own wording, plus what to do about it.
      const reason = e instanceof Error ? e.message : String(e);
      throw new Error(
        `Could not open the tab in cookie store "${cookieStoreId}": ${reason}. ` +
          "Use a cookieStoreId shown by get-list-of-open-tabs, or omit it. A normal window refuses firefox-private. " +
          "If FoxPilot is allowed in private windows and a private window is in front, every other id is refused " +
          "and omitting it opens a private tab."
      );
    }

    await this.client.sendResourceToServer({
      resource: "opened-tab-id",
      correlationId,
      tabId: tab.id,
      cookieStoreId: tab.cookieStoreId,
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
    // sizes, sessionId... so with thousands of tabs the unfiltered reply is
    // megabytes the server drops straight away, and it can take the connection
    // down before the reply lands.
    const query: browser.tabs._QueryQueryInfo = {};
    if (req.windowId !== undefined) {
      query.windowId = req.windowId;
    }
    if (req.activeOnly) {
      query.active = true;
    }
    if (req.visibleOnly) {
      // Firefox can hide tabs (tab-group / tree-style extensions do it).
      query.hidden = false;
    }
    const tabs = await browser.tabs.query(query);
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

  private async sendRecentHistory(
    correlationId: string,
    searchQuery: string | null = null
  ): Promise<void> {
    const historyItems = await browser.history.search({
      text: searchQuery ?? "", // Search for all URLs (empty string matches everything)
      maxResults: 200, // Limit to 200 results
      startTime: 0, // Search from the beginning of time
    });
    const filteredHistoryItems = historyItems.filter((item) => {
      return !!item.url;
    });
    await this.client.sendResourceToServer({
      resource: "history",
      correlationId,
      historyItems: filteredHistoryItems,
    });
  }

  // Check that the user has granted permission to access the URL's domain.
  // This will open the options page with a URL parameter to request permission
  // and throw an error to indicate that the request cannot proceed until permission is granted.
  // For a TAB the URL is classified first: a restricted page, about:blank or a file:
  // tab without file access gets its tagged message at once, with no
  // permissions.contains call (an opaque origin has none) and no options tab. A tab
  // with no URL yet passes through as before; the central catch in
  // handleDecodedMessage says what is wrong if the dispatch then fails. With
  // `nonTab` (a background fetch / cookie / stream URL) the URL is not a tab, so
  // only the host grant is checked.
  private async checkForUrlPermission(
    url: string | undefined,
    opts?: { nonTab?: boolean }
  ): Promise<void> {
    if (!url) {
      return;
    }
    if (!opts?.nonTab) {
      const blocked = await gateFirefoxTabUrl(url);
      if (blocked) {
        throw new Error(blocked);
      }
      // Only a page with an origin has a grant to ask for. A file: tab with file
      // access on, or a URL that does not parse, has nothing to request.
      if (classifyTabUrl(url, { browser: "firefox", selfOrigin: ownExtensionOrigin() }) !== "web") {
        return;
      }
    }
    const origin = originOfTabUrl(url) ?? new URL(url).origin;
    const granted = await browser.permissions.contains({
      origins: [`${origin}/*`],
    });

    if (!granted) {
      // Open the options page with a URL parameter to request permission:
      const optionsUrl = browser.runtime.getURL("options.html");
      const urlWithParams = `${optionsUrl}?requestUrl=${encodeURIComponent(
        url
      )}`;

      await browser.tabs.create({ url: urlWithParams });
      throw new Error(
        buildTabAccessMessage("notGranted", {
          browser: "firefox",
          origin,
          dialog: "site",
        })
      );
    }
  }

  private async checkForGlobalPermission(permissions: string[]): Promise<void> {
    const granted = await browser.permissions.contains({
      permissions,
    });

    if (!granted) {
      // Open the options page with a URL parameter to request permission:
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

    const results = await browser.tabs.executeScript(tabId, {
      code: `(${extractPageContent.toString()})(document, ${JSON.stringify({
        offset: Number(offset) || 0,
      })})`,
    });
    const { isTruncated, fullText, links, totalLength } = results[0];
    await this.client.sendResourceToServer({
      resource: "tab-content",
      tabId,
      correlationId,
      isTruncated,
      fullText,
      links,
      totalLength,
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

    const snapshotOptions = {
      verbose: !!opts.verbose,
      maxLength: 25000,
      includePointer: opts.includePointer,
      maxInteractive: opts.maxInteractive,
      selector: opts.selector,
      textContains: opts.textContains,
      rootSelector: opts.rootSelector,
      offset: opts.offset,
      limit: opts.limit,
    };
    const readSnapshot = async (): Promise<SnapshotRead> => {
      const results = await browser.tabs.executeScript(tabId, {
        code: `(${buildSnapshot.toString()})(document, ${JSON.stringify(
          snapshotOptions
        )})`,
      });
      // executeScript answers [] / [null] when the page cannot be scripted right
      // now (a document being replaced, a restricted page): say so plainly
      // instead of failing on a destructure.
      const read = results && results[0];
      if (!read) {
        throw new Error(
          "take-snapshot: the page returned no snapshot (the tab may be navigating or is not scriptable). Try again in a moment."
        );
      }
      return read as SnapshotRead;
    };
    const first = await readSnapshot();

    // A tab that is still loading (or an app that has not rendered yet) answers
    // with zero elements, which looks like an empty page. Wait for it, pacing
    // from this background page. Every re-read re-checks the deny list on the
    // tab's CURRENT url, because a just-opened tab has no url when the first
    // check runs above.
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

    const { tree, isTruncated, total, hasMore, error, docState } = result;
    await this.client.sendResourceToServer({
      resource: "snapshot",
      correlationId,
      tabId,
      snapshot: tree,
      isTruncated,
      ...(total !== undefined ? { total } : {}),
      ...(hasMore !== undefined ? { hasMore } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(docState !== undefined ? { docState } : {}),
      ...(waitedMs !== undefined ? { waitedMs } : {}),
      ...(waitedMs !== undefined && tabStatus !== undefined ? { tabStatus } : {}),
    });
  }

  // Shared executor for the input-automation tools (click, hover, fill,
  // fill-form, type-text, press-key). Each runs the self-contained
  // `performInputAction` in the page's JS world against the snapshot uids and
  // replies with a uniform `action-result`. A failed action (e.g. a stale uid)
  // is reported as `ok: false` with the error so the MCP layer can surface it.
  private async runInputAction(
    correlationId: string,
    tabId: number,
    args: InputActionArgs,
    engine?: "synthetic" | "cdp"
  ): Promise<void> {
    if (engine === "cdp") {
      // Firefox has no chrome.debugger / CDP — the trusted-input engine is
      // Chrome/Edge only. Reject BEFORE any page work (mirrors the point-action
      // rejection above), reporting the actionable ok:false the server forwards.
      await this.client.sendResourceToServer({
        resource: "action-result",
        correlationId,
        ok: false,
        error:
          "The CDP (trusted-input) engine is Chrome/Edge only; Firefox has no debugger API. Use the default synthetic engine.",
      });
      return;
    }
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }

    await this.checkForUrlPermission(tab.url);

    const mode = await getInputRealismMode();
    // Build the ONE dispatch promise for the active mode, then race it once
    // against tab navigation. A navigating click tears the page/content-script
    // world down before its ack can return — hanging the reply even though the
    // click WORKED — so a nav that wins reports {ok:true,navigated:true} instead
    // of timing out. The native path is raced too: it FALLS BACK to the
    // synthetic content-script dispatch (fill/fill-form, a missing screen-rect,
    // an unsupported action, or an unreachable sidecar), and those fallbacks hang
    // on a navigating click just the same. A normally-resolving dispatch still
    // wins the race unchanged.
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
      dispatchPromise = browser.tabs
        .executeScript(tabId, {
          code: `(${performInputAction.toString()})(document, ${JSON.stringify(
            args
          )})`,
        })
        .then((results) => results[0] as StepResult);
    } else if (mode === "native") {
      dispatchPromise = this.runNativeInputAction(tabId, args);
    } else {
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
      ...(result.navigated !== undefined
        ? { navigated: result.navigated }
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

  // Coordinate (synthetic) executor for the -at tools (click-at, type-at).
  // Injects the self-contained performPointAction into the ISOLATED world
  // (executeScript compiles it — no eval, no page-world <script>) and replies
  // with point-action-result. An off-point miss (either action) or a
  // not-typable target (type-at) is a legitimate ok:false RESULT, not a thrown
  // error.
  private async runPointAction(
    correlationId: string,
    tabId: number,
    args: PointActionArgs,
    engine?: "synthetic" | "cdp"
  ): Promise<void> {
    if (engine === "cdp") {
      // Firefox has no chrome.debugger / CDP — the trusted engine is Chrome-only.
      await this.client.sendResourceToServer({
        resource: "point-action-result",
        correlationId,
        ok: false,
        error:
          'CDP engine not supported on Firefox — use the default synthetic engine (omit engine, or pass engine:"synthetic").',
      });
      return;
    }
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    // Race the isolated-world dispatch against tab navigation: a synthetic click
    // that triggers a page navigation tears the content-script world down before
    // its ack returns, so report success with navigated:true instead of hanging.
    const dispatch = browser.tabs
      .executeScript(tabId, {
        code: `(${performPointAction.toString()})(document, ${JSON.stringify(
          args
        )})`,
      })
      .then(
        (results) =>
          (results && results[0]) || {
            ok: false,
            error:
              "point action produced no result (the content script may not be loaded in this tab — reload the page and retry).",
          }
      );
    const result = await raceInputAgainstNavigation(tabId, dispatch);
    await this.client.sendResourceToServer({
      resource: "point-action-result",
      correlationId,
      ok: !!result.ok,
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.element !== undefined ? { element: result.element } : {}),
      ...(result.navigated !== undefined
        ? { navigated: result.navigated }
        : {}),
    });
  }

  // select-option executor. Injects the self-contained async selectOption into
  // the ISOLATED world; Firefox's native executeScript awaits the returned
  // Promise. Raced against tab navigation (a select can navigate) exactly like
  // runPointAction. A stale uid / unmatched option is a legitimate ok:false.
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

    const dispatch = browser.tabs
      .executeScript(tabId, {
        code: `(${selectOption.toString()})(document, ${JSON.stringify(args)})`,
      })
      .then(
        (results) =>
          (results && results[0]) || {
            ok: false,
            error:
              "select-option produced no result (the content script may not be loaded in this tab — reload the page and retry).",
          }
      );
    const result: {
      ok: boolean;
      selected?: string;
      error?: string;
      navigated?: boolean;
    } = await raceInputAgainstNavigation(tabId, dispatch);

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!result.ok,
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.selected !== undefined ? { selected: result.selected } : {}),
      ...(result.navigated !== undefined ? { navigated: result.navigated } : {}),
    });
  }

  // dismiss-overlays executor. Injects the self-contained synchronous
  // dismissOverlays into the ISOLATED world and replies with the shared
  // action-result + dismissed/method. No nav-race: a reject/decline click stays
  // on the page.
  private async runDismissOverlays(
    correlationId: string,
    tabId: number
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const results = await browser.tabs.executeScript(tabId, {
      code: `(${dismissOverlays.toString()})(document)`,
    });
    const result = (results && results[0]) || {
      ok: false,
      dismissed: [],
      error:
        "dismiss-overlays produced no result (the content script may not be loaded in this tab — reload the page and retry).",
    };

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!result.ok,
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.dismissed !== undefined ? { dismissed: result.dismissed } : {}),
      ...(result.method !== undefined ? { method: result.method } : {}),
    });
  }

  // Absolute page scroll (window.scrollTo). Injects the self-contained
  // scrollWindowTo into the ISOLATED world via executeScript and replies with
  // the shared action-result — there is no element to describe. Omitting x/y
  // leaves that axis unchanged: `JSON.stringify(x ?? null) ?? undefined` emits
  // `null ?? undefined` (→ undefined) when the coord was omitted, else the value.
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
    const results = await browser.tabs.executeScript(tabId, {
      code: `(${scrollWindowTo.toString()})(document, ${JSON.stringify(
        x ?? null
      )} ?? undefined, ${JSON.stringify(y ?? null)} ?? undefined)`,
    });
    const result = (results && results[0]) || { ok: false, error: "no result" };
    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!result.ok,
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
  }

  // Scroll a snapshot uid's element into view (centered) in the ISOLATED world.
  // A stale/missing uid comes back as a legitimate ok:false action-result (with
  // the "take a fresh snapshot" hint), not a throw.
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
    const results = await browser.tabs.executeScript(tabId, {
      code: `(${scrollElementIntoView.toString()})(document, ${JSON.stringify(uid)})`,
    });
    const result = (results && results[0]) || {
      ok: false,
      error:
        "scroll-into-view produced no result (content script not loaded — reload and retry).",
    };
    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: !!result.ok,
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
  }

  // Inject a stringified function into a tab and return its first result. Shared
  // by the synthetic and native executors.
  private async exec<T>(tabId: number, code: string): Promise<T | undefined> {
    const r = await browser.tabs.executeScript(tabId, { code });
    return (r && r[0]) as T | undefined;
  }

  // Builds the real injected-effect deps and runs the pure orchestrator. Each
  // step is one `executeScript`; the background paces them with `sleep`. Every
  // authoritative mutation still goes through `performInputAction`.
  private async runHumanInputAction(
    tabId: number,
    args: InputActionArgs
  ): Promise<StepResult> {
    const exec = <T>(code: string): Promise<T | undefined> =>
      this.exec<T>(tabId, code);

    const deps: HumanInputDeps = {
      rng: Math.random,
      sleep,
      getCursor: () => this.cursorByTab.get(tabId) || { x: 100, y: 100 },
      setCursor: (p) => {
        this.cursorByTab.set(tabId, p);
      },
      readTargetInfo: async (uid) => {
        const info = await exec<{
          x: number;
          y: number;
          width: number;
          height: number;
          dpr: number;
        }>(`(${readElementRect.toString()})(document, ${JSON.stringify(uid)})`);
        return info || null;
      },
      mouseMove: async (x, y) => {
        await exec(`(${dispatchMouseMoveStep.toString()})(document, ${x}, ${y})`);
      },
      typeChar: async (ch) => {
        const r = await exec<StepResult>(
          `(${typeCharStep.toString()})(document, ${JSON.stringify(ch)})`
        );
        return r || { ok: false, error: "type step returned no result" };
      },
      instant: async (a) => {
        const r = await exec<StepResult>(
          `(${performInputAction.toString()})(document, ${JSON.stringify(a)})`
        );
        return r || { ok: false, error: "instant step returned no result" };
      },
    };

    return runHumanInput(args, deps);
  }

  // Native (Tier 2) executor: composes a screen-coordinate gesture and sends it
  // to the sidecar for REAL OS input. On any sidecar miss it falls back to the
  // synthetic executor (which falls back to instant), so outcomes stay safe.
  // Residual limitation: a rare mid-gesture throw in the sidecar AFTER partial
  // native typing could, on fallback, re-type; pre-input failures (unreachable /
  // no OS permission, the common cases) fall back cleanly with nothing typed.
  private async runNativeInputAction(
    tabId: number,
    args: InputActionArgs
  ): Promise<StepResult> {
    // Native typed-fill lacks a reliable transactional clear; use the synthetic
    // value-set path for fill/fill-form even in native mode.
    if (args.action === "fill" || args.action === "fill-form") {
      return this.runHumanInputAction(tabId, args);
    }

    const rng = Math.random;
    const exec = <T>(code: string): Promise<T | undefined> =>
      this.exec<T>(tabId, code);
    const screenRect = (uid: string) =>
      exec<{ screenX: number; screenY: number; width: number; height: number; dpr: number }>(
        `(${readElementScreenRect.toString()})(document, ${JSON.stringify(uid)})`
      );
    const getCursor = (): Point => this.nativeCursorByTab.get(tabId) || { x: 200, y: 200 };
    const pathFrom = (from: Point, to: Point): NativeWaypoint[] =>
      mousePath(from, to, rng).map((s) => ({ x: s.x, y: s.y, delayMs: s.delayMs }));

    let gesture: NativeGesture;
    let landing: Point | null = null;

    if (args.action === "click" || args.action === "hover") {
      const info = await screenRect(args.uid);
      if (!info) return this.runHumanInputAction(tabId, args);
      const center: Point = { x: info.screenX + info.width / 2, y: info.screenY + info.height / 2 };
      const waypoints = pathFrom(getCursor(), center);
      landing = center;
      gesture = args.action === "click"
        ? { kind: "move-click", waypoints, button: "left", doubleClick: args.doubleClick }
        : { kind: "move", waypoints };
    } else if (args.action === "drag") {
      const fromInfo = await screenRect(args.fromUid);
      const toInfo = await screenRect(args.toUid);
      if (!fromInfo || !toInfo) return this.runHumanInputAction(tabId, args);
      const fromC: Point = { x: fromInfo.screenX + fromInfo.width / 2, y: fromInfo.screenY + fromInfo.height / 2 };
      const toC: Point = { x: toInfo.screenX + toInfo.width / 2, y: toInfo.screenY + toInfo.height / 2 };
      const from = pathFrom(getCursor(), fromC);
      const to = pathFrom(fromC, toC);
      landing = toC;
      gesture = { kind: "drag", from, to };
    } else if (args.action === "type") {
      const keys = typingPlan(args.text, rng).map((k) => ({ char: k.char, delayMs: k.delayMs }));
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
      // Sidecar unreachable / no OS permission / error -> synthetic (then instant).
      return this.runHumanInputAction(tabId, args);
    }

    if (landing) this.nativeCursorByTab.set(tabId, landing);

    // type+submit: trailing Enter is best-effort (value already landed natively).
    if (args.action === "type" && args.submit) {
      try {
        const client = await this.getNativeClient();
        await client.sendGesture({ kind: "key", key: "Enter" });
      } catch (e) {
        /* submit best-effort */
      }
    }

    // type+commit: leave the field in the page. Native keys are trusted, so the
    // browser fires change on that blur itself.
    if (args.action === "type" && args.commit) {
      const r = await exec<StepResult>(
        `(${performInputAction.toString()})(document, ${JSON.stringify({
          action: "commit",
          change: false,
        })})`
      );
      return r || { ok: false, error: "commit step returned no result" };
    }

    return { ok: true };
  }

  // Lazily builds the sidecar client, snapshotting the port/secret on first
  // native use. If the sidecar port changes (or the secret rotates) mid-session,
  // the cached client keeps dialing the old port and native gestures fall back to
  // synthetic — restart the extension to pick up the new value.
  private async getNativeClient(): Promise<NativeInputClient> {
    if (!this.nativeClient) {
      const port = await getSidecarPort();
      const secret = await getSecret();
      this.nativeClient = new NativeInputClient(port, secret);
    }
    return this.nativeClient;
  }

  // Runs a JS function expression in the page's REAL world and returns its
  // (awaited, JSON-serialized) result. `executeScript` runs only in the
  // isolated content-script world and cannot await, so we use the shared
  // page-world helper: inject a page-world <script> that writes its result to a
  // unique attribute, then poll that attribute. CSP-strict pages may block the
  // injected script, in which case the poll times out and we reply ok:false
  // with a CSP hint instead of throwing.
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

    // engine:"cdp" runs the eval through chrome.debugger (CSP-immune) on
    // Chrome/Edge; Firefox has no debugger API, so reject with an actionable
    // message pointing at the CSP-immune Firefox alternatives.
    if (engine === "cdp") {
      await this.client.sendResourceToServer({
        resource: "eval-result",
        correlationId,
        ok: false,
        error:
          'engine:"cdp" is only available on Chrome/Edge (no debugger API on Firefox). On Firefox use world:"isolated" (CSP-immune) or world:"auto".',
      });
      return;
    }

    const argv = args ?? [];
    let result: {
      ok: boolean;
      value?: unknown;
      error?: string;
      cspBlocked?: boolean;
    };

    if (world === "isolated") {
      result = await this.evalInIsolatedWorld(tabId, functionSource, argv);
    } else {
      // "main" and "auto" both inject the page's REAL world. buildEvalPageScript
      // sets a synchronous started-marker (startedAttr) as its first statement, so
      // runInPageWorld can detect a strict-CSP block FAST (marker never appears →
      // cspBlocked) instead of waiting out the full EVAL_TIMEOUT_MS.
      const resultAttr = `data-bcmcp-result-${Date.now()}-${++evalKeyCounter}`;
      const startedAttr = resultAttr + "-started";
      const pageScript = buildEvalPageScript(
        functionSource,
        argv,
        resultAttr,
        startedAttr
      );
      result = await runInPageWorld(
        (code) => browser.tabs.executeScript(tabId, { code }),
        pageScript,
        resultAttr,
        EVAL_TIMEOUT_MS,
        sleep,
        startedAttr
      );

      // world:"auto" (the default): the page CSP blocked the main-world <script>,
      // so transparently retry in the isolated content-script world, which is
      // genuinely CSP-immune on Firefox (executeScript compiles the source).
      // world:"main" opts out of the fallback (no retry).
      if (world !== "main" && result.cspBlocked) {
        result = await this.evalInIsolatedWorld(tabId, functionSource, argv);
      } else if (world === "main" && result.cspBlocked) {
        // No retry happens here, so the text must not promise one.
        result = { ok: false, error: FIREFOX_MAIN_WORLD_CSP_MESSAGE };
      }
    }

    await this.client.sendResourceToServer({
      resource: "eval-result",
      correlationId,
      ok: result.ok,
      value: result.value,
      error: result.error,
    });
  }

  // Runs a JS function expression in the ISOLATED content-script world via
  // executeScript, which COMPILES the source (no runtime eval) — CSP-immune,
  // exactly like the snapshot injection. Backs world:"isolated" and the
  // world:"auto" CSP fallback. A compile/syntax error rejects executeScript and
  // is surfaced as ok:false. SYNCHRONOUS: a returned Promise is reported ok:false
  // (buildIsolatedEvalCode) — use world:"main"/"auto" for async results.
  private async evalInIsolatedWorld(
    tabId: number,
    functionSource: string,
    args: unknown[]
  ): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    try {
      const results = await browser.tabs.executeScript(tabId, {
        code: buildIsolatedEvalCode(functionSource, args),
      });
      return (
        (results &&
          (results[0] as {
            ok: boolean;
            value?: unknown;
            error?: string;
          })) || {
          ok: false,
          error: "isolated evaluation produced no result.",
        }
      );
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  // Uploads a file into a file <input> identified by a snapshot uid (the input
  // itself OR a drop zone wrapping it). Browsers forbid setting an input's value
  // from JS, so the only way to populate a file input is the DataTransfer
  // technique. We run it in the ISOLATED content-script world via executeScript
  // (`performFileUpload`) — NOT a page-world <script> — so a strict page CSP
  // (e.g. the Chrome Web Store dashboard) cannot block it. The MCP server has
  // already read the file off disk and passed its bytes as base64 — the
  // extension never sees a path. A stale/unresolved uid is reported as ok:false.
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

    const results = await browser.tabs.executeScript(tabId, {
      code: `(${performFileUpload.toString()})(document, ${JSON.stringify({
        uid,
        filename,
        mimeType,
        base64,
      })})`,
    });
    const result: FileUploadResult = (results &&
      (results[0] as FileUploadResult)) || {
      ok: false,
      error:
        "upload-file produced no result (the content script may not be loaded in this tab — reload the page and retry).",
    };

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: result.ok,
      error: result.error,
    });
  }

  // Arms a tab so FUTURE native JS dialogs (alert/confirm/prompt) are
  // auto-accepted or auto-dismissed. The override must run in the page's REAL
  // world (where window.alert/confirm/prompt live), so we use the shared
  // inject/poll page-world helper. The injected script is synchronous, so the
  // result attribute appears on the first poll. CSP-strict pages time out with a
  // CSP hint (surfaced as ok:false) rather than throwing. Caveat: this cannot
  // intercept a dialog that is already open (it blocks the page's JS thread),
  // and the override is reset on navigation — re-arm afterwards.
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

    const resultAttr = `data-bcmcp-result-${Date.now()}-${++evalKeyCounter}`;
    const pageScript = buildDialogPageScript(action, promptText, resultAttr);

    const result = await runInPageWorld(
      (code) => browser.tabs.executeScript(tabId, { code }),
      pageScript,
      resultAttr,
      PAGE_SETUP_TIMEOUT_MS,
      sleep
    );

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: result.ok,
      error: result.error,
    });
  }

  // Emulates device conditions for a tab: geolocation and/or userAgent. The
  // navigator shims (navigator.geolocation, navigator.userAgent) run in the
  // page's REAL world via the shared inject/poll helper. For userAgent we ALSO
  // record a per-tab override (setTabUserAgent) so the background
  // onBeforeSendHeaders listener rewrites the User-Agent request header — that
  // makes the SERVER-visible UA change too, not just what the page reads.
  // CSP-strict pages time out with a CSP hint (surfaced as ok:false). Only
  // geolocation + userAgent are supported; CPU/network/colorScheme are not
  // feasible from a WebExtension.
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

    // Record the UA override so the background header-rewrite listener applies
    // it to outgoing requests (the page-world shim alone only changes what the
    // page reads). Done after the deny-list/permission checks so a rejected
    // request leaves no override behind.
    if (opts.userAgent !== undefined) {
      setTabUserAgent(tabId, opts.userAgent);
    }

    const resultAttr = `data-bcmcp-result-${Date.now()}-${++evalKeyCounter}`;
    const pageScript = buildEmulatePageScript(
      opts.geolocation,
      opts.userAgent,
      resultAttr
    );

    const result = await runInPageWorld(
      (code) => browser.tabs.executeScript(tabId, { code }),
      pageScript,
      resultAttr,
      PAGE_SETUP_TIMEOUT_MS,
      sleep
    );

    await this.client.sendResourceToServer({
      resource: "action-result",
      correlationId,
      ok: result.ok,
      error: result.error,
    });
  }

  // Captures a screenshot of a tab in one of three modes:
  //   - viewport (default): a single capture of the visible area.
  //   - element (uid given): scrolls the element into view, reads its rect, then
  //     crops the capture to just that element.
  //   - fullPage (fullPage:true): scroll-and-stitch the entire scrollable page.
  // `captureVisibleTab` can only grab the active tab of a window, so the tab is
  // activated first. The cropping/stitching modes composite on a <canvas> in the
  // background page (a real DOM document in Firefox), which jsdom cannot render —
  // so only the viewport path is unit-tested.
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
      return await this.captureViewport(tab.windowId, format);
    });

    await this.client.sendResourceToServer({
      resource: "screenshot",
      correlationId,
      mimeType: result.mimeType,
      base64: result.base64,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    });
  }

  // Single capture of the visible viewport. windowId may be undefined, in which
  // case captureVisibleTab targets the current window.
  private async captureViewport(
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<{ mimeType: string; base64: string }> {
    // Route through the bounded retry so a transient post-activation GPU readback
    // failure (or Firefox's ~1/s captureVisibleTab throttle) is absorbed instead
    // of surfacing as a hard "image readback failed".
    const dataUrl = await this.captureWindowWithRetry(windowId, format);
    const { base64 } = stripDataUrlPrefix(dataUrl);
    return { mimeType: mimeTypeForFormat(format), base64 };
  }

  // Element-crop mode: scroll the element into view, measure its viewport rect
  // and the device pixel ratio, then crop the capture to that rect.
  private async captureElement(
    tabId: number,
    windowId: number | undefined,
    uid: string,
    format: ImageFormat
  ): Promise<{ mimeType: string; base64: string }> {
    const rectResults = await browser.tabs.executeScript(tabId, {
      code: `(${readElementRect.toString()})(document, ${JSON.stringify(uid)})`,
    });
    const rect = rectResults[0] as {
      x: number;
      y: number;
      width: number;
      height: number;
      dpr: number;
    } | null;
    if (!rect) {
      throw new Error(
        `Element uid '${uid}' not found — take a fresh snapshot (uids are reassigned each snapshot).`
      );
    }

    // Give the browser a moment to settle after scrollIntoView before capturing.
    await sleep(100);

    // Retry the capture so a transient post-scroll readback failure (or Firefox's
    // ~1/s captureVisibleTab throttle) doesn't fail the element crop outright.
    const dataUrl = await this.captureWindowWithRetry(windowId, format);
    return await cropElementFromCapture(dataUrl, rect, format);
  }

  // Capture the visible window with bounded retry + backoff. A failed
  // captureVisibleTab (rejection) OR an empty/payload-less readback is treated as
  // a transient failure and retried (the backoff also absorbs Firefox's
  // ~once-per-second captureVisibleTab throttling). Throws only after all
  // attempts are exhausted.
  private async captureWindowWithRetry(
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<string> {
    const backoffs = [100, 300, 600];
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await sleep(backoffs[attempt - 1]);
      }
      try {
        const dataUrl = await this.captureWindow(windowId, format);
        if (isValidCapture(dataUrl)) {
          return dataUrl;
        }
        lastErr = new Error("empty capture readback");
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error(
      `captureVisibleTab failed after 3 attempts: ${String(
        (lastErr as any)?.message ?? lastErr
      )}`
    );
  }

  // Full-page mode: read the page dimensions, then scroll through the page one
  // viewport at a time, capturing each frame (with retry), and stitch them onto a
  // tall canvas. If a tile ultimately fails or the stitch throws / yields an empty
  // readback, fall back to a single viewport capture flagged with a warning; only
  // surface a hard error when even that fallback comes back empty. The original
  // scroll position is restored when done.
  private async captureFullPage(
    tabId: number,
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<{ mimeType: string; base64: string; warning?: string }> {
    const dimsResults = await browser.tabs.executeScript(tabId, {
      code: `(${readPageDimensions.toString()})(document)`,
    });
    const dims = dimsResults[0] as {
      scrollWidth: number;
      scrollHeight: number;
      clientWidth: number;
      clientHeight: number;
      dpr: number;
      originalScrollY: number;
    };

    const offsets = planFullPageSteps(dims);
    const captures: { offsetY: number; dataUrl: string }[] = [];
    let tileError = false;
    try {
      for (const y of offsets) {
        await browser.tabs.executeScript(tabId, {
          code: `window.scrollTo(0, ${y})`,
        });
        // Wait for the browser to repaint at the new scroll position. Firefox also
        // throttles captureVisibleTab to ~once per second, so this delay doubles as
        // rate-limit breathing room.
        await sleep(100);
        const dataUrl = await this.captureWindowWithRetry(windowId, format);
        captures.push({ offsetY: y, dataUrl });
      }
    } catch (e) {
      // A tile ultimately failed even after retries — abandon stitching and try
      // the single-viewport fallback below.
      tileError = true;
    } finally {
      // Restore the original scroll position even if a capture/scroll mid-loop
      // throws, so we never leave the page scrolled away from where the user was.
      await browser.tabs.executeScript(tabId, {
        code: `window.scrollTo(0, ${dims.originalScrollY})`,
      });
    }

    // Stitch on the background canvas. Treat a throw (jsdom / canvas failure) OR
    // an empty readback as a stitch failure and fall through to the fallback.
    let stitched: { mimeType: string; base64: string } | null = null;
    if (!tileError) {
      try {
        const result = await stitchFullPage(
          captures,
          {
            scrollWidth: dims.scrollWidth,
            scrollHeight: dims.scrollHeight,
            dpr: dims.dpr,
          },
          format
        );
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
      warning:
        "Full-page stitch failed; returning a single viewport capture instead.",
    };
  }

  // Thin wrapper over captureVisibleTab so the mode helpers don't repeat the
  // format/quality options. quality is ignored for png by the browser.
  private async captureWindow(
    windowId: number | undefined,
    format: ImageFormat
  ): Promise<string> {
    if (windowId != null) {
      return await browser.tabs.captureVisibleTab(windowId, {
        format,
        quality: 90,
      });
    }
    return await browser.tabs.captureVisibleTab({ format, quality: 90 });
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

    // forceLoad reloads when the tab is already at the target url.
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
    const nav = await navigateAndSettle(tabId, start, {
      timeoutMs: settleBudget,
      targetUrl: url,
    });
    let mismatch: string | undefined;
    let finalTab: { url?: string } | undefined;
    let committed = false;
    try {
      if (!nav.gone()) {
        // The readiness probe waits for the document THIS navigation produced.
        // When nothing committed there is no such document, and probing the page
        // being left can only burn the budget: it may refuse executeScript
        // entirely (an about: page, or an origin without host permission).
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
      // Once our load has started, a url change the page being left makes
      // (pushState, say) is reported exactly like our commit. A commit replaces
      // the document, so if the tab still shows the one marked above, ours has
      // not committed, whatever url that document shows now; at the target
      // itself it has, since a same-document jump commits in place. A new
      // document (""), no answer, or a page that could not be marked leaves
      // the events' verdict as it is.
      if (committed && leaving !== undefined && finalTab && !isAtTarget(finalTab.url, url)) {
        if ((await readDocumentToken(tabId)) === leaving) committed = false;
      }
    } finally {
      nav.dispose();
    }

    if (!finalTab) {
      throw new Error(`Tab ${tabId} was closed while navigating to ${url}.`);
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
    // Until the navigation commits, the tab's url is still the page being left.
    // Reporting it as where the tab "navigated to" is exactly the old-url bug,
    // so say it did not commit instead.
    //
    // `url` stays readable to an OLDER server, which prints it verbatim after
    // "Navigated tab N to" (extensions update from the stores while npm
    // installs stay pinned): an unmet waitFor* condition is folded in as every
    // reply before `mismatch` existed did (a newer server strips it back off).
    const shown = finalTab.url || "about:blank";
    await this.client.sendResourceToServer({
      resource: "navigated",
      correlationId,
      tabId,
      url: mismatch ? `${shown} — ${mismatch}` : shown,
      committed: false,
      ...(mismatch ? { mismatch } : {}),
    });
  }

  // Post-settle wait conditions. DOM predicates run in the ISOLATED world via
  // execWithReadyRetry (executeScript compiles the source — CSP-immune, and it
  // self-heals once if the frame is briefly not injectable after the nav).
  // waitForUrl is a pure background tabs.get substring match.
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
          // Shadow-aware (see deepMatchesProbed): a selector matching only
          // inside a shadow tree counts; it still cannot cross a boundary.
          const r = await execWithReadyRetry(tabId, {
            code: `(${deepMatchesProbed.toString()})(${JSON.stringify(waitForSelector)})`,
          });
          selOk = !!(r && r[0]);
        } catch {
          selOk = false;
        }
      }
      if (waitForText) {
        try {
          // Shadow-aware (see pageTextProbe): innerText alone never sees
          // shadow-tree text.
          const r = await execWithReadyRetry(tabId, {
            code: `(${pageTextProbe.toString()})(${JSON.stringify(waitForText)})`,
          });
          textOk = !!(r && r[0]);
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

  // Resizes the BROWSER WINDOW that hosts the given tab — NOT the page viewport.
  // This is a plain window operation (no page injection), so it replies with the
  // shared action-result resource. If the tab has no resolvable windowId we skip
  // the resize but still report success (the tab simply isn't in a normal
  // window).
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
  // capture script. That script is only registered when console capture is
  // opted into, and that opt-in is OFF by default — so when it is off the buffer
  // is empty for a reason, and returning an empty list would read as "the page
  // logged nothing". Fail loudly instead, and say exactly what to flip: the
  // toggle AND a reload, since registration is document_start and cannot
  // retroactively capture a page that is already loaded.
  //
  // With capture on this is a pure in-memory read — no page scripting, no
  // permission prompt. An empty list then genuinely means nothing was captured
  // for the tab (e.g. the page loaded before capture was enabled).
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

  // Reads the per-tab network ring buffer populated by the webRequest listeners
  // (registered while Automation Mode is on). This is a pure in-memory read — no
  // page scripting, no permission prompt. If nothing was captured (e.g. the page
  // loaded before Automation Mode was enabled), an empty list is returned.
  //
  // `includeBody` toggles best-effort response-body capture (Firefox-specific).
  // Bodies are captured at request time, not read time, so enabling it here only
  // affects FUTURE requests — the bodies already attached to captured records
  // are returned as-is.
  private async getNetworkRequestsForTab(
    correlationId: string,
    tabId: number,
    opts: { filter?: string; limit?: number; includeBody?: boolean }
  ): Promise<void> {
    if (opts.includeBody !== undefined) {
      // Tab-scoped: enabling bodies for this tab must not start capturing (and,
      // on Firefox, stream-filtering) every other tab's responses.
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
    });
  }

  // --- Privileged background-context HTTP + cookie handlers ---
  // These run in the background page (not the page world), so they are immune to
  // the visited page's CSP and can use the real cookie jar. They act on a
  // URL/origin (no tabId). The gate mirrors the other handlers: deny-list and
  // missing-permission THROW (propagating so the outer handler surfaces the
  // grant UI / error); only operational failures come back as an `ok:false`
  // resource. Cookie values and response bodies are never logged.

  // Derive the host-gating URL for a get-cookies request: an explicit `url`,
  // else a synthetic https origin from `domain`, else none (a jar-wide read).
  private async gateHttpUrl(url: string | undefined): Promise<void> {
    if (url) {
      if (await isDomainInDenyList(url)) {
        throw new Error(`Domain in URL "${url}" is in the deny list`);
      }
      await this.checkForUrlPermission(url, { nonTab: true });
    }
  }

  private async handleGetCookies(
    correlationId: string,
    req: GetCookiesServerMessage
  ): Promise<void> {
    const gateUrl =
      req.url ?? (req.domain ? `https://${req.domain}/` : undefined);
    await this.gateHttpUrl(gateUrl);
    try {
      const cookies = await getCookies({
        url: req.url,
        domain: req.domain,
        name: req.name,
        names: req.names,
      });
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
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleBrowserFetch(
    correlationId: string,
    req: BrowserFetchServerMessage
  ): Promise<void> {
    if (typeof req.tabId === "number") {
      await this.handleBrowserFetchInTab(correlationId, req.tabId, req);
      return;
    }
    await this.gateHttpUrl(req.url);
    try {
      const result = await browserFetch({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body,
        bodyBase64: req.bodyBase64,
        credentials: req.credentials,
        useSessionCookies: req.useSessionCookies,
        redirect: req.redirect,
        timeoutMs: req.timeoutMs,
        maxBytes: req.maxBytes,
      });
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
        error: error instanceof Error ? error.message : String(error),
        context: "background",
      });
    }
  }

  // browser-fetch with a tabId: the request is made INSIDE the tab, as the page
  // (page Origin/Referer/cookies; the page's CORS applies), through the
  // content-script sandbox's page-principal fetch (`content.fetch`) — a plain
  // Firefox MV2 content-script fetch carries the extension principal. Gating
  // order: a tab the extension cannot script is refused first
  // (resolveTabFetchTarget), then the deny list on the tab URL AND on the
  // resolved target URL, then host permission on the TAB URL (the injection
  // needs it; the request itself is made by the page). The timeout is raced
  // from the background page (tab-fetch.ts), never with a page timer.
  private async handleBrowserFetchInTab(
    correlationId: string,
    tabId: number,
    req: BrowserFetchServerMessage
  ): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    const { tabOrigin, targetUrl } = resolveTabFetchTarget(
      tabId,
      tab.url,
      req.url
    );
    if (await isDomainInDenyList(tab.url as string)) {
      throw new Error(`Domain in tab URL is in the deny list`);
    }
    if (await isDomainInDenyList(targetUrl)) {
      throw new Error(`Domain in URL "${targetUrl}" is in the deny list`);
    }
    await this.checkForUrlPermission(tab.url);

    const result = await runFetchInTab(
      tabId,
      {
        url: targetUrl,
        expectOrigin: tabOrigin,
        method: req.method,
        headers: req.headers,
        body: req.body,
        bodyBase64: req.bodyBase64,
        credentials: req.credentials,
        redirect: req.redirect,
        maxBytes: req.maxBytes,
      },
      req.timeoutMs
    );
    await this.client.sendResourceToServer({
      resource: "browser-fetch-result",
      correlationId,
      ...result,
      context: "tab",
      tabOrigin,
    });
  }

  private async handleStreamStart(
    correlationId: string,
    req: StreamStartServerMessage
  ): Promise<void> {
    await this.gateHttpUrl(req.url);
    try {
      const result = await startStream({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body,
        bodyBase64: req.bodyBase64,
        credentials: req.credentials,
        useSessionCookies: req.useSessionCookies,
        redirect: req.redirect,
        maxFrames: req.maxFrames,
        maxBytes: req.maxBytes,
        idleTimeoutMs: req.idleTimeoutMs,
        totalTimeoutMs: req.totalTimeoutMs,
      });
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
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleStreamPoll(
    correlationId: string,
    req: StreamPollServerMessage
  ): Promise<void> {
    try {
      const result = await pollStream(req.streamId, req.sinceIndex);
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
        streamId: req.streamId,
        frames: [],
        nextIndex: req.sinceIndex ?? 0,
        done: true,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleStreamClose(
    correlationId: string,
    req: StreamCloseServerMessage
  ): Promise<void> {
    try {
      const result = closeStream(req.streamId);
      await this.client.sendResourceToServer({
        resource: "stream-closed",
        correlationId,
        ...result,
      });
    } catch (error) {
      await this.client.sendResourceToServer({
        resource: "stream-closed",
        correlationId,
        ok: false,
      });
    }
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

    const needles = Array.isArray(text) ? text : [text];
    const deadline = Date.now() + (timeoutMs ?? 30000);
    let found = false;
    let matched: string | undefined;

    while (true) {
      // Isolated-world probe: return the FIRST needle present, else null.
      // CSP-immune (no page-world <script>). Shadow-aware (see pageHasText):
      // innerText alone never sees text inside a shadow root, so a needle
      // that only exists in a web component never matched. The probe is
      // stringified — it must stay fully self-contained.
      const results = await browser.tabs.executeScript(tabId, {
        code: `(${pageHasText.toString()})(document, ${JSON.stringify(needles)})`,
      });
      const hit = results && results[0];
      // The probe returns the matched needle string (possibly "") or null when
      // absent. Gate on `!= null`, not truthiness, so an empty-string needle
      // (text:"" or an array containing "") counts as found — matching Chrome,
      // whose content-script probe returns an explicit boolean. The plain-string
      // reply omits `matched`, so byte-for-byte back-compat holds.
      if (hit != null) {
        found = true;
        // Only surface `matched` when the caller asked with an array (the
        // string case stays byte-for-byte back-compatible).
        if (Array.isArray(text)) {
          matched = String(hit);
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
    // Reorder the tabs sequentially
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

    await this.checkForGlobalPermission(["find"]);

    const findResults = await browser.find.find(queryPhrase, {
      tabId,
      caseSensitive: true,
    });

    // If there are results, highlight them
    if (findResults.count > 0) {
      // But first, activate the tab. In firefox, this would also enable
      // auto-scrolling to the highlighted result.
      await browser.tabs.update(tabId, { active: true });
      browser.find.highlightResults({
        tabId,
      });
    }

    await this.client.sendResourceToServer({
      resource: "find-highlight-result",
      correlationId,
      noOfResults: findResults.count,
    });
  }

  private async groupTabs(
    correlationId: string,
    tabIds: number[],
    isCollapsed: boolean,
    groupColor: browser.tabGroups.Color,
    groupTitle: string
  ): Promise<void> {
    const groupId = await browser.tabs.group({
      tabIds,
    });

    let tabGroup = await browser.tabGroups.update(groupId, {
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
