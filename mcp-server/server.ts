import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as fs from "fs";
import { BrowserAPI } from "./browser-api";
import { isCliInvocation, runCli } from "./cli";
import { linkTokenFromEnv } from "./link-client";
import { FOXPILOT_VERSION } from "./version";
import { readFileForUpload } from "./file-upload";
import { formatPointResult } from "./point-format";
import { formatNetworkHeaders } from "./network-format";
import { formatSnapshotResult } from "./snapshot-format";
import { formatEvalResult } from "./eval-format";
import { formatClickResult } from "./click-format";
import { formatSelectTabResult } from "./select-tab-format";
import { formatNavigateResult } from "./navigate-format";
import { formatBrowserFetchReply } from "./fetch-format";
import { listOpenTabs } from "./tab-list-format";
import { formatOpenTabResult } from "./open-tab-format";
import { SCREENSHOT_IMAGE_NOTE, installNudges, screenshotWarningText } from "./agent-nudges";
import { allowedNavUrl, NAV_URL_MESSAGE } from "./url-policy";
import { COOKIE_STORE_ID_PATTERN } from "@foxpilot/common";
import {
  SEND_FEEDBACK_ANNOTATIONS,
  SEND_FEEDBACK_DESCRIPTION,
  sendFeedbackInputShape,
  submitFeedback,
} from "./feedback-client";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";

dayjs.extend(relativeTime);

// Shared zod field + description for the opt-in tab-activation flag. Tools that
// read from or drive a specific tab accept this so an agent can recover when a
// BACKGROUND tab returns empty/times out (Chrome Memory Saver / Edge Sleeping
// Tabs can freeze background tabs). When true the extension foregrounds the
// target tab for the call, then restores the user's previous foreground tab.
//
// It is a RETRY-ONLY escape hatch. Every call that sets it visibly switches the
// user's tab and back, and fires focus/visibility events at machine cadence.
// An audit of real agent sessions (2026-11) found most calls that set it
// followed a call on the same tab that had NOT failed (88% of 2054 Firefox
// calls, 61% of 28 Chrome calls; only 8% / 21% followed a failing or empty
// result, and a further 4% / 18% were the first call on the tab), so it was
// habit, not recovery. The old wording ("pass it on background tabs", "the tab
// is frozen") taught agents to add it everywhere. Keep this text conditional.
const activateTabField = {
  activateTab: z
    .boolean()
    .optional()
    .describe(
      "RETRY-ONLY. Do NOT set this on the first attempt: a background tab normally works without it, and every call that sets it switches the user's visible tab and back, interrupting their browsing. Set true only to retry ONE call that timed out, errored or came back empty on a tab that is not in front, and only after checking that a timed-out action did not already apply. Do NOT leave it on for follow-up calls once that retry works, and do not use it when a snapshot merely found nothing interactive (the page is the cause, not the tab). It briefly foregrounds the target tab for that call, then restores the user's previous tab."
    ),
};

// Shared zod field for the trusted-input tier. engine:"cdp" attaches Chrome's
// debugger: the user sees "FoxPilot started debugging this browser" and the page
// can detect it. Like activateTab it is a last resort, not a default.
const engineField = {
  engine: z
    .enum(["synthetic", "cdp"])
    .optional()
    .describe(
      "Omit this: the default (synthetic) is covert. engine:\"cdp\" (Chrome/Edge only) attaches Chrome's debugger to send TRUSTED input, so the user sees a \"FoxPilot started debugging this browser\" bar and the page can detect it. Never use it first or \"to be safe\"; use it only after the default call ran and the page demonstrably ignored it (a strict editor that rejects untrusted events), or the reply said trusted input is needed."
    ),
};

// Shared URL validator for tools that open or navigate a tab. open-browser-tab
// and navigate-tab MUST accept the same URLs (https, or http only for
// localhost/127.0.0.1/[::1]) — otherwise a local dev/test server can be
// navigated to but not opened in a new tab. `allowedNavUrl` mirrors the
// extension-side `isNavigableUrl` gate; see url-policy.ts.
const navUrl = z
  .string()
  .refine(allowedNavUrl, { message: NAV_URL_MESSAGE })
  .describe(
    "An http(s) URL. Must be https, or http only for localhost / 127.0.0.1 / [::1]."
  );

const baseInstructions =
  "FoxPilot drives a real browser tab (Chrome/Firefox) for AI automation. " +
  "CORE LOOP for driving any page: (1) get-list-of-open-tabs to find the target tabId; " +
  "(2) take-snapshot to see interactive elements — each is tagged [uid=eN]; " +
  "(3) act on a uid with click-element / fill-element / select-option / hover-element; " +
  "(4) take a FRESH snapshot before the next action. " +
  "UIDS ARE EPHEMERAL: every take-snapshot reassigns all uids, so a uid from an earlier " +
  "snapshot silently resolves to the wrong element or fails — never reuse a uid across snapshots. " +
  "FIND ELEMENTS BY TEXT: pass textContains:'visible label' to take-snapshot to locate a control " +
  "by its on-screen text (case-insensitive) instead of dumping the whole page; this is the reliable " +
  "way to click nav items, tabs, and menu entries. " +
  "BACKGROUND TABS: a tab that is not in front normally still works, so drive it as it is and leave the " +
  "user's visible tab alone. Do NOT pass activateTab:true up front: every call that sets it switches the " +
  "user's tab and back, which interrupts their browsing and gives the page a burst of focus/visibility " +
  "changes that can look like automation to a site. Only if one call on a background tab times out, errors " +
  "or comes back empty (first check a timed-out action did not already apply), retry THAT call once with " +
  "activateTab:true, then go back to omitting it. Avoid select-tab for this: it moves the user's window " +
  "focus and does not switch back. " +
  "READING PAGES, IMAGES LAST: take-snapshot and get-tab-web-content return text (no image), are far cheaper, " +
  "and work even when the browser window is minimized or hidden. Use them to read content, check state and " +
  "confirm an action worked. Take a screenshot only when you must SEE the rendering (layout, colours, a " +
  "chart or canvas, an image, a visual bug), take one rather than one after every action, and never to read " +
  "text. " +
  "DEBUGGER BANNER (Chrome/Edge): engine:\"cdp\", capture-response-bodies and evaluate-script engine:\"cdp\" attach " +
  "Chrome's debugger, which shows the user a \"FoxPilot started debugging this browser\" bar and is detectable by the " +
  "page; take-screenshot can also fall back to it on its own. Treat all of these as last resorts: read with " +
  "take-snapshot / get-tab-web-content / get-network-requests, act with the default engine, and reach for the " +
  "debugger only after the covert call ran and demonstrably did not work. " +
  "SPA NAVIGATION: after a click that expands a menu or changes the view, take a fresh snapshot before " +
  "the next click; content may render lazily. Prefer take-snapshot over evaluate-script (many app pages " +
  "have a strict CSP that blocks page-world script). Custom dropdowns (react-select/Radix) use select-option, " +
  "not fill-element.";

const instructions =
  linkTokenFromEnv() !== null
    ? baseInstructions +
      " REMOTE LINK: this FoxPilot server runs on a different machine than the browser and drives the user's own browser through an end-to-end-encrypted FoxPilot relay. Calls take slightly longer, and file paths given to upload-file are read on THIS machine."
    : baseInstructions;

const mcpServer = new McpServer(
  {
    name: "FoxPilot",
    version: FOXPILOT_VERSION,
  },
  {
    instructions,
  }
);

// Must run before the first mcpServer.tool(): adds the "omit it next time"
// reminder to successful replies that used activateTab:true or engine:"cdp".
installNudges(mcpServer);

mcpServer.tool(
  "open-browser-tab",
  "Open a new tab in the user's browser (useful when the user asks to open a website). The URL must be https, or http only for localhost. " +
    "Firefox only: pass cookieStoreId to open it in a container (its own cookies and logins). " +
    "get-cookies, stream-start and browser-fetch without tabId use the default cookie store, never a container's or a private window's, so they can answer for a different account than the tab shows. " +
    "To make a request as the container, give browser-fetch the tabId of a tab in that container which is on the URL's own origin.",
  {
    url: navUrl,
    cookieStoreId: z
      .string()
      .regex(COOKIE_STORE_ID_PATTERN, "Expected firefox-default, firefox-private or firefox-container-N")
      .optional()
      .describe(
        "Firefox only (Chrome/Edge reject it): the container to open the tab in, e.g. \"firefox-container-2\", or \"firefox-default\" for no container. " +
          "Take the id from the cookieStoreId= shown on a get-list-of-open-tabs line for a tab already in that container. " +
          "Container names are not visible to FoxPilot. Omit for the browser's default: no container, " +
          "or a private tab if FoxPilot is allowed in private windows and one is in front."
      ),
  },
  async ({ url, cookieStoreId }) => {
    const opened = await browserApi.openTabResult(url, cookieStoreId);
    const text = formatOpenTabResult({
      url,
      tabId: opened.tabId,
      requestedCookieStoreId: cookieStoreId,
      cookieStoreId: opened.cookieStoreId,
    });
    if (text !== undefined) {
      return {
        content: [{ type: "text", text }],
      };
    } else {
      return {
        content: [{ type: "text", text: "Failed to open tab", isError: true }],
      };
    }
  }
);

mcpServer.tool(
  "close-browser-tabs",
  "Close tabs in the user's browser by tab IDs",
  { tabIds: z.array(z.number()) },
  async ({ tabIds }) => {
    await browserApi.closeTabs(tabIds);
    return {
      content: [{ type: "text", text: "Closed tabs" }],
    };
  }
);

mcpServer.tool(
  "get-list-of-open-tabs",
  "Get the list of open tabs in the user's browser. URLs are redacted by default: only scheme + host + path are shown, " +
    "and a removed query string or #fragment appears as '?[redacted]' / '#[redacted]' (they often hold login or OAuth " +
    "tokens). Pass fullUrls:true only when you need the exact URL. " +
    "To find tabs, filter instead of paging: urlContains / titleContains (case-insensitive substring, both given = AND; " +
    "urlContains matches the redacted URL unless fullUrls is true), windowId (one window), activeOnly (the active tab of " +
    "each window, a quick way to discover window ids) and visibleOnly (skip tabs the user cannot see in the tab strip: " +
    "hidden tabs in Firefox, tabs in a collapsed tab group in Chrome/Edge). " +
    "compact:true prints one short line per tab (id, window, host+path, shortened title) instead of the full line. " +
    "Firefox: a tab in a container also shows its cookieStoreId (e.g. firefox-container-2); pass it to open-browser-tab to open a page in the same container. " +
    "Use offset and limit for pagination when there are many matching tabs.",
  {
    offset: z.number().int().min(0).default(0).describe("Starting index for pagination (0-based, must be >= 0)"),
    limit: z.number().default(100).describe("Maximum number of tabs to return (default: 100, max: 500)"),
    windowId: z
      .number()
      .int()
      .optional()
      .describe("Only list tabs in this window (see 'window id=' on each line)"),
    activeOnly: z
      .boolean()
      .optional()
      .describe("Only list the active tab of each window"),
    visibleOnly: z
      .boolean()
      .optional()
      .describe(
        "Skip tabs the user cannot see in the tab strip: hidden tabs (Firefox) and tabs in a collapsed tab group (Chrome/Edge)"
      ),
    urlContains: z
      .string()
      .optional()
      .describe(
        "Only tabs whose URL contains this text (case-insensitive). Matches the redacted URL (scheme + host + path) unless fullUrls is true"
      ),
    titleContains: z
      .string()
      .optional()
      .describe(
        "Only tabs whose title contains this text (case-insensitive). With urlContains, both must match"
      ),
    fullUrls: z
      .boolean()
      .optional()
      .describe(
        "Show raw URLs including query string, #fragment and credentials (default false: redacted). They can contain tokens, so use only when needed"
      ),
    compact: z
      .boolean()
      .optional()
      .describe(
        "One short line per tab: id, window, host+path (no scheme), title cut to ~60 characters (default false)"
      ),
  },
  async (args) => ({ content: await listOpenTabs(browserApi, args) })
);

mcpServer.tool(
  "get-recent-browser-history",
  "Get the list of recent browser history (to get all, don't use searchQuery)",
  { searchQuery: z.string().optional() },
  async ({ searchQuery }) => {
    const browserHistory = await browserApi.getBrowserRecentHistory(
      searchQuery
    );
    if (browserHistory.length > 0) {
      return {
        content: browserHistory.map((item) => {
          let lastVisited = "unknown";
          if (item.lastVisitTime) {
            lastVisited = dayjs(item.lastVisitTime).fromNow(); // LLM-friendly time ago
          }
          return {
            type: "text",
            text: `url=${item.url}, title="${item.title}", lastVisitTime=${lastVisited}`,
          };
        }),
      };
    } else {
      // If nothing was found for the search query, hint the AI to list
      // all the recent history items instead.
      const hint = searchQuery ? "Try without a searchQuery" : "";
      return { content: [{ type: "text", text: `No history found. ${hint}` }] };
    }
  }
);

mcpServer.tool(
  "get-tab-web-content",
  `
    Get the full text content of the webpage and the list of links in the webpage, by tab ID. 
    Use "offset" only for larger documents when the first call was truncated and if you require more content in order to assist the user.
  `,
  { tabId: z.number(), offset: z.number().default(0), ...activateTabField },
  async ({ tabId, offset, activateTab }) => {
    const content = await browserApi.getTabContent(tabId, offset, activateTab);
    let links: { type: "text"; text: string }[] = [];
    if (offset === 0) {
      // Only include the links if offset is 0 (default value). Otherwise, we can
      // assume this is not the first call. Adding the links again would be redundant.
      links = content.links.map((link: { text: string; url: string }) => {
        return {
          type: "text",

          text: `Link text: ${link.text}, Link URL: ${link.url}`,
        };
      });
    }

    let text = content.fullText;
    let hint: { type: "text"; text: string }[] = [];
    if (content.isTruncated || offset > 0) {
      // If the content is truncated, add a "tip" suggesting
      // that another tool, search in page, can be used to
      // discover additional data.
      const rangeString = `${offset}-${offset + text.length}`;
      hint = [
        {
          type: "text",
          text:
            `The following text content is truncated due to size (includes character range ${rangeString} out of ${content.totalLength}). ` +
            "If you want to read characters beyond this range, please use the 'get-tab-web-content' tool with an offset. ",
        },
      ];
    }

    return {
      content: [...hint, { type: "text", text }, ...links],
    };
  }
);

mcpServer.tool(
  "reorder-browser-tabs",
  "Change the order of open browser tabs",
  { tabOrder: z.array(z.number()) },
  async ({ tabOrder }) => {
    const newOrder = await browserApi.reorderTabs(tabOrder);
    return {
      content: [
        { type: "text", text: `Tabs reordered: ${newOrder.join(", ")}` },
      ],
    };
  }
);

mcpServer.tool(
  "find-highlight-in-browser-tab",
  "Find and highlight text in a browser tab (use a query phrase that exists in the web content). On Firefox the first use needs the optional \"find\" permission: the call opens the FoxPilot options page so the user can grant it once, and fails until they have; ask them, then retry.",
  { tabId: z.number(), queryPhrase: z.string() },
  async ({ tabId, queryPhrase }) => {
    const noOfResults = await browserApi.findHighlight(tabId, queryPhrase);
    return {
      content: [
        {
          type: "text",
          text: `Number of results found and highlighted in the tab: ${noOfResults}`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "take-snapshot",
  "Take an accessibility snapshot of a browser tab's page — the START of the drive-a-page loop (snapshot → act on a uid → fresh snapshot). Returns interactive elements each tagged with a uid (e.g. [uid=e12]) for the uid-based tools (click-element / fill-element / hover-element / select-option / etc.). IMPORTANT: a [uid=eN] is only valid until the NEXT take-snapshot on the same tab — snapshot, then act on its uids before snapshotting again; a second snapshot reassigns every uid, so a uid from an earlier snapshot will resolve to the wrong element or fail. BACKGROUND TAB: a tab that is not in front normally snapshots fine, so do not pass activateTab:true up front. Only if this returns an empty/near-empty tree for such a tab (it may be frozen by Chrome Memory Saver / Edge Sleeping Tabs), retry once with activateTab:true to briefly foreground it for the call. STILL-LOADING TAB: if the first read has zero elements and the tab is still loading (or its app has not rendered anything yet), the extension re-reads for you, up to about 5 s for a loading page and 1.5 s for a loaded but unrendered shell, and the count line says how long it waited and why it is still empty, e.g. '[snapshot: 0 elements — waited 5.0 s, page still loading (tab status: loading)]'; a settled page that simply has no controls is not waited on. TO FIND A SPECIFIC CONTROL by its visible text or label (nav item, tab, menu entry, icon-only button), pass textContains:'the label' rather than reading the whole page. By default it now also captures visually-clickable elements (cursor:pointer, e.g. React <div onClick> cards) — set includePointer:false to suppress that, or maxInteractive to cap how many are added. SHADOW DOM: web-component content in open AND closed shadow roots is included, in reading order (iframes are not walked). Query modes: 'selector' returns exactly the CSS-selector matches (even non-interactive, e.g. selector:'[contenteditable]' for a chat box), matched inside each shadow root separately (CSS combinators never cross a shadow boundary); 'textContains' matches case-insensitively against an element's text content OR its accessible name (aria-label, aria-labelledby, <label>, alt, title, placeholder), and when an element and its descendant both match, only the deepest one is returned — except that text rendered through a web component's slot counts for the control around it (e.g. the component's button), text hidden with CSS counts only for a visible control around it, and a match by name alone (e.g. an icon's alt) never hides a control that matches by its own text. A row whose trailing (states) end with 'via inner button' (or link, checkbox, ...) is a menu item / option / tab / tree item that wraps exactly one control of the same name: its uid targets that inner control and the row also shows that control's states and value, so click-element on it reaches the control. A list or grid wrapper (listitem, row, gridcell) around one same-named control is not listed; the control's own row stands for it. In selector mode a matched wrapper keeps its own uid and '(wraps button [uid=eN])' gives the inner control's uid. Scope with 'rootSelector' to collect only within one subtree (e.g. the main panel, excluding a huge sidebar; it may point at a shadow host or inside a shadow root), and page large results with 'offset'/'limit' (the reply reports total collected and whether more remain). verbose:true additionally includes headings and aria-labelled elements.",
  {
    tabId: z.number(),
    verbose: z.boolean().optional(),
    includePointer: z.boolean().optional(),
    maxInteractive: z.number().optional(),
    selector: z.string().optional(),
    textContains: z.string().optional(),
    rootSelector: z.string().optional(),
    offset: z.number().optional(),
    limit: z.number().optional(),
    ...activateTabField,
  },
  async ({
    tabId,
    verbose,
    includePointer,
    maxInteractive,
    selector,
    textContains,
    rootSelector,
    offset,
    limit,
    activateTab,
  }) => {
    const result = await browserApi.takeSnapshot(tabId, {
      verbose,
      includePointer,
      maxInteractive,
      selector,
      textContains,
      rootSelector,
      offset,
      limit,
      activateTab,
    });
    // A compact element-count line is ALWAYS prepended (via formatSnapshotResult)
    // so a cold agent immediately knows the page size and when to scope; the
    // truncation / more-available hints fold into that one line. See
    // snapshot-format.ts (extracted so the composed text is unit-testable).
    // The query args ride along so a 0-element reply can name the active
    // filter instead of leaving the agent to guess (see SnapshotQueryEcho).
    return formatSnapshotResult({
      ...result,
      query: { selector, textContains, rootSelector, offset, limit },
    });
  }
);

mcpServer.tool(
  "navigate-tab",
  "Load a URL in an existing browser tab and wait for it to settle, then report the ACTUAL final URL (a client-side SPA router may land elsewhere). The URL must be https, or http only for localhost. Optional: waitForSelector / waitForText / waitForUrl poll after settle and report a mismatch if unmet; forceLoad forces a real document load to defeat in-app SPA routing; waitUntil:\"none\" restores fire-and-forget; timeoutMs bounds the wait (capped at ~30s).",
  {
    tabId: z.number(),
    url: navUrl,
    waitUntil: z.enum(["complete", "none"]).optional(),
    waitForSelector: z.string().optional(),
    waitForText: z.string().optional(),
    waitForUrl: z.string().optional(),
    forceLoad: z.boolean().optional(),
    timeoutMs: z.number().optional(),
    ...activateTabField,
  },
  async ({ tabId, url, waitUntil, waitForSelector, waitForText, waitForUrl, forceLoad, timeoutMs, activateTab }) => {
    const result = await browserApi.navigateTab(tabId, url, {
      waitUntil,
      waitForSelector,
      waitForText,
      waitForUrl,
      forceLoad,
      timeoutMs,
      activateTab,
    });
    return formatNavigateResult(url, result);
  }
);

mcpServer.tool(
  "navigate-page-history",
  "Navigate a browser tab's history: go back, go forward, or reload the page.",
  {
    tabId: z.number(),
    direction: z.enum(["back", "forward", "reload"]),
    bypassCache: z.boolean().optional(),
  },
  async ({ tabId, direction, bypassCache }) => {
    await browserApi.navigatePageHistory(tabId, direction, bypassCache);
    return {
      content: [
        {
          type: "text",
          text: `Navigated tab ${tabId} (${direction})`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "select-tab",
  "Activate a browser tab and bring its window to the foreground. The focused window takes the keyboard from whatever app the user is typing into, so their keystrokes land in this page until they switch away. Pass focusWindow:false to only make it the active tab of its window and leave the keyboard alone. Fields that commit on blur do not need the window focused: FoxPilot's clicks and fills fire the focus and blur events a window without focus drops.",
  { tabId: z.number(), focusWindow: z.boolean().optional() },
  async ({ tabId, focusWindow }) => {
    const result = await browserApi.selectTab(tabId, focusWindow);
    return {
      content: [{ type: "text", text: formatSelectTabResult(result) }],
    };
  }
);

mcpServer.tool(
  "get-active-tab",
  "Get the currently active tab in the user's browser.",
  {},
  async () => {
    const tab = await browserApi.getActiveTab();
    if (!tab) {
      return { content: [{ type: "text", text: "No active tab" }] };
    }
    return {
      content: [
        {
          type: "text",
          text: `Active tab id=${tab.id}, url=${tab.url}, title=${tab.title}`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "list-browsers",
  "List the browser extensions currently connected to the FoxPilot broker (Chrome and/or Firefox) and which one is the active driver. Use this when more than one browser is connected and a tool fails asking you to choose; then call select-browser with the browserId you want.",
  {},
  async () => {
    const browsers = await browserApi.listBrowsers();
    if (browsers.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No browsers connected. The FoxPilot MCP server is running, but no browser extension has paired with it. Install the extension: Firefox https://addons.mozilla.org/en-US/firefox/addon/foxpilot/ , Chrome/Edge via the Chrome Web Store (or https://github.com/balakumardev/foxpilot/releases/latest). Then open the browser; it connects automatically over localhost. If it is already installed, click the FoxPilot toolbar icon to check its status.",
          },
        ],
      };
    }
    return {
      content: browsers.map((b) => ({
        type: "text",
        text: `${b.label} (${b.type}) id=${b.browserId}${
          b.active ? " [active]" : ""
        }${b.connected ? "" : " [disconnected]"}`,
      })),
    };
  }
);

mcpServer.tool(
  "select-browser",
  "Choose which connected browser is the single active driver for all subsequent tools. Pass the browserId from list-browsers. Required when two or more browsers are connected; with only one connected it is implicitly active.",
  { browserId: z.string() },
  async ({ browserId }) => {
    const result = await browserApi.selectBrowser(browserId);
    if (!result.ok) {
      return {
        content: [
          {
            type: "text",
            text: `Could not select browser: ${result.error ?? "unknown error"}`,
          },
        ],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `Active browser is now ${result.activeBrowserId}.`,
        },
      ],
    };
  }
);

// Server-only like list-browsers/select-browser: it never reaches the browser
// or the broker, so it works with no extension connected. The handler leaves
// userApproved out on purpose; it only gates the call and is never sent.
mcpServer.tool(
  "send-feedback",
  SEND_FEEDBACK_DESCRIPTION,
  sendFeedbackInputShape,
  SEND_FEEDBACK_ANNOTATIONS,
  async ({ kind, title, description, tool }, extra) => {
    const client = mcpServer.server.getClientVersion();
    const { text, isError } = await submitFeedback(
      { kind, title, description, tool },
      {
        signal: extra.signal,
        metadata: {
          foxpilotVersion: FOXPILOT_VERSION,
          clientName: client?.name,
          clientVersion: client?.version,
          platform: `${process.platform}-${process.arch}`,
          nodeVersion: process.version,
        },
      }
    );
    return {
      content: [{ type: "text", text }],
      ...(isError ? { isError: true } : {}),
    };
  }
);

mcpServer.tool(
  "wait-for-text",
  "Wait until text appears on a tab's page, polling until found or the timeout elapses (default 30000ms). 'text' may be a single string OR an array of strings — with an array it resolves as soon as ANY of them appears and reports which one matched. Do not pass activateTab:true up front. Only if waiting on a BACKGROUND tab reports 'did not appear' while the page is fine (a frozen background tab never renders the awaited text), retry once with activateTab:true.",
  {
    tabId: z.number(),
    text: z.union([z.string(), z.array(z.string()).nonempty()]),
    timeoutMs: z.number().optional(),
    ...activateTabField,
  },
  async ({ tabId, text, timeoutMs, activateTab }) => {
    const { found, matched } = await browserApi.waitForText(
      tabId,
      text,
      timeoutMs,
      { activateTab }
    );
    if (found) {
      const which =
        Array.isArray(text) && matched !== undefined
          ? ` (matched "${matched}")`
          : "";
      return { content: [{ type: "text", text: `Text found${which}` }] };
    }
    return {
      content: [
        {
          type: "text",
          text: `Text did not appear within ${timeoutMs ?? 30000}ms`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "click-element",
  "Click an element on a page. Pass a 'uid' from a recent take-snapshot (e.g. e12). Set doubleClick to fire a double-click. Set failIfIntercepted:true to FAIL (instead of clicking through) when a foreign overlay covers the target — the result then names the covering selector so you can dismiss-overlays first. If the uid is stale, this returns an error asking you to take a fresh snapshot. The reply says when the element is disabled (the click did nothing). Like a real click, it moves focus: to the clicked element, or off the focused field when what you click cannot take focus. Runs covertly (synthetic) by default. Set engine:\"cdp\" (Chrome/Edge only) to dispatch a TRUSTED (isTrusted:true) click via the debugger for strict apps that ignore synthetic events — it shows a 'started debugging this browser' banner (detectable) and errors on Firefox.",
  {
    tabId: z.number(),
    uid: z.string(),
    doubleClick: z.boolean().optional(),
    failIfIntercepted: z.boolean().optional(),
    ...engineField,
    ...activateTabField,
  },
  async ({ tabId, uid, doubleClick, failIfIntercepted, engine, activateTab }) => {
    const result = await browserApi.clickElement(
      tabId,
      uid,
      doubleClick,
      failIfIntercepted,
      activateTab,
      engine
    );
    // click-format.ts (extracted so the reply text is unit-testable).
    const text = formatClickResult(uid, doubleClick, result);
    return { content: [{ type: "text", text }] };
  }
);

mcpServer.tool(
  "hover-element",
  "Hover the mouse over an element on a page (useful to reveal menus/tooltips). Pass a 'uid' from a recent take-snapshot (e.g. e12). Runs covertly (synthetic) by default. Set engine:\"cdp\" (Chrome/Edge only) to move a TRUSTED pointer via the debugger for strict apps that ignore synthetic events — it shows the debugger banner and errors on Firefox.",
  {
    tabId: z.number(),
    uid: z.string(),
    ...engineField,
    ...activateTabField,
  },
  async ({ tabId, uid, engine, activateTab }) => {
    await browserApi.hoverElement(tabId, uid, activateTab, engine);
    return {
      content: [{ type: "text", text: `Hovered element ${uid}` }],
    };
  }
);

mcpServer.tool(
  "fill-element",
  "Set the value of a form field (text input, textarea, <select>, checkbox, or radio) on a page. Pass a 'uid' from a recent take-snapshot (e.g. e12) and the value. For checkboxes/radios, use \"true\"/\"false\". For <select>, use the option's value. Set commit:true to also leave the field the way a user moving on does: focus goes off it, so blur and focusout fire on it, in a background tab too. Use it for a form that only takes a value when you leave the field (its submit button stays disabled after filling). Without it, the field is left when your next click or fill moves focus elsewhere. Runs covertly (synthetic) by default. Set engine:\"cdp\" (Chrome/Edge only) to focus + type the value via TRUSTED events through the debugger for strict rich-text editors (Lexical/ProseMirror/Slate) that ignore synthetic input — it shows the debugger banner and errors on Firefox.",
  {
    tabId: z.number(),
    uid: z.string(),
    value: z.string(),
    ...engineField,
    commit: z.boolean().optional(),
    ...activateTabField,
  },
  async ({ tabId, uid, value, engine, commit, activateTab }) => {
    await browserApi.fillElement(tabId, uid, value, activateTab, engine, commit);
    return {
      content: [{ type: "text", text: `Filled element ${uid}` }],
    };
  }
);

mcpServer.tool(
  "fill-form",
  "Fill multiple form fields in one step. Provide an array of { uid, value } pairs, each uid taken from a recent take-snapshot. Filling stops at the first uid that cannot be resolved and reports it. Each field gives up focus as the next one is filled, as when a user tabs through a form. Set commit:true to leave every field once filled, the last one too, for a form that only takes a value when you leave the field (blur and focusout fire on it, in a background tab too). Runs covertly (synthetic) by default. Set engine:\"cdp\" (Chrome/Edge only) to fill each field via TRUSTED events through the debugger for strict apps that ignore synthetic input — it shows the debugger banner and errors on Firefox.",
  {
    tabId: z.number(),
    fields: z.array(z.object({ uid: z.string(), value: z.string() })),
    ...engineField,
    commit: z.boolean().optional(),
    ...activateTabField,
  },
  async ({ tabId, fields, engine, commit, activateTab }) => {
    await browserApi.fillForm(tabId, fields, activateTab, engine, commit);
    return {
      content: [
        {
          type: "text",
          text: `Filled ${fields.length} field(s): ${fields
            .map((f) => f.uid)
            .join(", ")}`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "type-text",
  "Type text into the currently focused element on a page (click or fill an input first to focus it). Set submit to also press Enter and submit the enclosing form. Fails if no input/textarea is focused. Set commit:true to leave the field after typing (after the Enter, with submit), the way a user moving on does: change, then blur and focusout, in a background tab too. Use it for a form that only takes a value when you leave the field.",
  {
    tabId: z.number(),
    text: z.string(),
    submit: z.boolean().optional(),
    commit: z.boolean().optional(),
    ...activateTabField,
  },
  async ({ tabId, text, submit, commit, activateTab }) => {
    await browserApi.typeText(tabId, text, submit, activateTab, commit);
    return {
      content: [
        {
          type: "text",
          text: submit ? `Typed text and submitted` : `Typed text`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "press-key",
  "Press a keyboard key on a page (e.g. 'Enter', 'Escape', 'ArrowDown', 'a'). Optionally hold modifiers (ctrl, shift, alt, meta). Targets the focused element, or the page body if nothing is focused. A synthetic key has no browser default action: Tab does not move focus and Enter does not submit a form by itself, only the page's own key listeners react. To leave a field, pass commit:true to fill-element / type-text or click something else. Runs covertly (synthetic) by default. Set engine:\"cdp\" (Chrome/Edge only) to dispatch a TRUSTED key event via the debugger for strict apps that ignore synthetic key events — it shows the debugger banner and errors on Firefox.",
  {
    tabId: z.number(),
    key: z.string(),
    modifiers: z.array(z.enum(["ctrl", "shift", "alt", "meta"])).optional(),
    ...engineField,
    ...activateTabField,
  },
  async ({ tabId, key, modifiers, engine, activateTab }) => {
    await browserApi.pressKey(tabId, key, modifiers, activateTab, engine);
    const mods = modifiers && modifiers.length ? `${modifiers.join("+")}+` : "";
    return {
      content: [{ type: "text", text: `Pressed ${mods}${key}` }],
    };
  }
);

mcpServer.tool(
  "drag-element",
  "Drag one element onto another on a page (HTML5 drag-and-drop or sortable lists). Pass 'fromUid' (the element to drag) and 'toUid' (the drop target), both uids from a recent take-snapshot (e.g. e12). Note: drag-and-drop is simulated with synthetic events and is best-effort — some sites that require native/trusted drag events may not respond. If a uid is stale, this returns an error asking you to take a fresh snapshot.",
  { tabId: z.number(), fromUid: z.string(), toUid: z.string(), ...activateTabField },
  async ({ tabId, fromUid, toUid, activateTab }) => {
    await browserApi.dragElement(tabId, fromUid, toUid, activateTab);
    return {
      content: [
        {
          type: "text",
          text: `Dragged element ${fromUid} onto ${toUid}`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "resize-window",
  "Resize the browser window that hosts a tab. Pass the tabId and the desired width and height in pixels. Note: this resizes the whole browser window (chrome included), not just the page viewport.",
  { tabId: z.number(), width: z.number(), height: z.number() },
  async ({ tabId, width, height }) => {
    await browserApi.resizeWindow(tabId, width, height);
    return {
      content: [
        {
          type: "text",
          text: `Resized window of tab ${tabId} to ${width}x${height}`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "handle-dialog",
  "Arm a tab so that FUTURE native JavaScript dialogs (alert, confirm, prompt) are automatically handled without blocking. Set action to 'accept' (confirm returns true, prompt returns promptText or an empty string) or 'dismiss' (confirm returns false, prompt returns null); alert is suppressed either way. Call this BEFORE the action that triggers the dialog. Note: this cannot dismiss a dialog that is already open (a native dialog freezes the page's script until the user closes it), and the override is reset when the page navigates — re-arm after navigation.",
  {
    tabId: z.number(),
    action: z.enum(["accept", "dismiss"]),
    promptText: z.string().optional(),
  },
  async ({ tabId, action, promptText }) => {
    await browserApi.handleDialog(tabId, action, promptText);
    return {
      content: [
        {
          type: "text",
          text: `Armed tab ${tabId} to ${action} future dialogs`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "emulate",
  "Emulate device conditions for a tab. Provide 'geolocation' ({ latitude, longitude, accuracy? }) to make the page's geolocation API report those coordinates, and/or 'userAgent' to override the user agent (this changes both what the page reads via navigator.userAgent AND the User-Agent header sent on the tab's outgoing requests). Overrides apply to navigations/requests made after this call and are reset when the page navigates (re-apply afterwards). Only geolocation and userAgent are supported — CPU throttling, network conditions, and color-scheme emulation are NOT feasible from a Firefox extension and are not available.",
  {
    tabId: z.number(),
    geolocation: z
      .object({
        latitude: z.number(),
        longitude: z.number(),
        accuracy: z.number().optional(),
      })
      .optional(),
    userAgent: z.string().optional(),
  },
  async ({ tabId, geolocation, userAgent }) => {
    await browserApi.emulate(tabId, { geolocation, userAgent });
    const parts: string[] = [];
    if (geolocation) {
      parts.push(
        `geolocation=(${geolocation.latitude}, ${geolocation.longitude})`
      );
    }
    if (userAgent !== undefined) {
      parts.push(`userAgent="${userAgent}"`);
    }
    const what = parts.length ? parts.join(", ") : "nothing (no options given)";
    return {
      content: [{ type: "text", text: `Emulating on tab ${tabId}: ${what}` }],
    };
  }
);

mcpServer.tool(
  "evaluate-script",
  'Evaluate a JavaScript function in a browser tab and return its result. Pass "function" as a function EXPRESSION string, e.g. "() => document.title" or "(sel) => document.querySelector(sel)?.textContent"; "args" are forwarded to it and the result is JSON-serialized (undefined becomes null). WORLDS: world defaults to "auto". In the main world (world:"main", "auto" or omitted) it runs in the page\'s real world (sees the page\'s window, frameworks and DOM) and a returned Promise is awaited. On Chrome/Edge that works on any page unless the PAGE\'s Content-Security-Policy forbids eval (a script-src without \'unsafe-eval\'): then it returns an ok:false saying so, "auto" does not fall back to the isolated world (Chrome\'s isolated world cannot eval either), and only engine:"cdp" can still run it. On Firefox it uses an injected <script>, which a strict page CSP can block: world:"auto" then falls back to the isolated world by itself, while world:"main" does NOT fall back and reports the block. Set world:"isolated" to run in the extension\'s isolated content-script world: CSP-immune, can read the DOM, element rects and non-httpOnly document.cookie, but CANNOT see the page\'s own JS globals/framework state and runs SYNCHRONOUSLY (a returned Promise is not awaited). Firefox runs it fully (the source is compiled, so it is genuinely CSP-immune); on Chrome MV3 the isolated-world CSP blocks arbitrary-source eval, so it honestly degrades to a clear ok:false. When a page\'s CSP forbids eval, read state with the CSP-immune take-snapshot / get-tab-web-content / get-network-requests / get-cookies (on Firefox: default cookie store only) / coordinate tools. engine:"cdp" (Chrome/Edge only) is the last resort for running page JS there: it goes through the debugger, which bypasses the CSP, at the cost of the "FoxPilot started debugging this browser" bar (detectable by the page) — reach for it only after the normal route reported the CSP block.',
  {
    tabId: z.number(),
    function: z.string(),
    args: z.array(z.any()).optional(),
    world: z.enum(["main", "isolated", "auto"]).optional(),
    engine: z
      .enum(["auto", "cdp"])
      .optional()
      .describe(
        "Omit this. engine:\"cdp\" runs the code through Chrome's debugger, so the user sees a \"FoxPilot started debugging this browser\" bar and the page can detect it. Use it only when the covert path is CSP-blocked AND take-snapshot / get-tab-web-content / get-cookies cannot answer."
      ),
  },
  async ({ tabId, function: functionSource, args, world, engine }) => {
    const value = await browserApi.evaluateScript(
      tabId,
      functionSource,
      args,
      world,
      engine
    );
    return formatEvalResult(value);
  }
);

// formatPointResult lives in ./point-format (a pure, importable module) so it
// can be unit-tested without importing this self-executing server entrypoint.

mcpServer.tool(
  "click-at",
  "Click at viewport pixel coordinates {x,y} (origin = top-left of the visible viewport, as used by document.elementFromPoint). Coordinates are CSS pixels — if you read them off a take-screenshot, that image is CSS-px × devicePixelRatio (typically 2 on Retina/HiDPI), so divide the screenshot pixel coordinates by the DPR first; then use the returned element descriptor to confirm you hit the intended element and re-aim if not. Reach for this when take-snapshot did NOT surface a clickable element (e.g. a custom-React <div onClick> with no role/tabindex) but you can see where it is — e.g. from take-screenshot. Runs covertly in the isolated world (no automation banner, no debugger) by default. Set engine:\"cdp\" (Chrome/Edge only) to dispatch a TRUSTED (isTrusted:true) click via the debugger instead — reach for it only when the default click is ignored by a strict handler; it shows a 'started debugging this browser' banner (detectable) and errors on Firefox. Set doubleClick for a double-click, or button to 'middle'/'right'. Returns a descriptor of the element that was under the point (or an error if the point hit nothing).",
  {
    tabId: z.number(),
    x: z.number(),
    y: z.number(),
    doubleClick: z.boolean().optional(),
    button: z.enum(["left", "middle", "right"]).optional(),
    ...engineField,
    ...activateTabField,
  },
  async ({ tabId, x, y, doubleClick, button, engine, activateTab }) => {
    const result = await browserApi.clickAt(tabId, x, y, {
      doubleClick,
      button,
      engine,
      activateTab,
    });
    return formatPointResult("Clicked", tabId, x, y, result);
  }
);

mcpServer.tool(
  "type-at",
  "Type text into the element at viewport pixel coordinates {x,y}. Coordinates are CSS pixels — if you read them off a take-screenshot, that image is CSS-px × devicePixelRatio (typically 2 on Retina/HiDPI), so divide the screenshot pixel coordinates by the DPR first; the returned element descriptor reports what was actually under the point, so use it to confirm you targeted the intended field and re-aim if not. Clicks the point to focus it first, then types — works for <input>/<textarea> AND custom <div contenteditable> chat inputs that take-snapshot may not expose as textboxes. Set submit:true to press Enter afterward (and submit the form if there is one). Set commit:true to leave the field after typing, the way a user moving on does (change, then blur and focusout, in a background tab too), for a form that only takes a value when you leave the field. Runs covertly (synthetic) by default. Set engine:\"cdp\" (Chrome/Edge only) to type via TRUSTED events through the debugger — this is the reliable path for strict rich-text editors (Lexical/ProseMirror/Slate) that ignore synthetic keystrokes; it shows a debugging banner and errors on Firefox. Returns a descriptor of the element that was typed into.",
  {
    tabId: z.number(),
    x: z.number(),
    y: z.number(),
    text: z.string(),
    submit: z.boolean().optional(),
    commit: z.boolean().optional(),
    ...engineField,
    ...activateTabField,
  },
  async ({ tabId, x, y, text, submit, commit, engine, activateTab }) => {
    const result = await browserApi.typeAt(
      tabId,
      x,
      y,
      text,
      submit,
      engine,
      commit,
      activateTab
    );
    return formatPointResult("Typed", tabId, x, y, result);
  }
);

mcpServer.tool(
  "hover-at",
  "Hover at viewport pixel coordinates {x,y} to reveal hover-triggered UI (dropdown menus, tooltips) before a follow-up snapshot/click. Coordinates are CSS pixels — if you read them off a take-screenshot, that image is CSS-px × devicePixelRatio (typically 2 on Retina/HiDPI), so divide the screenshot pixel coordinates by the DPR first; use the returned element descriptor to confirm you hovered the intended element and re-aim if not. Runs covertly in the isolated world via synthetic pointer events by default (fires the page's JS mouseover/mouseenter listeners, which open most such menus, but does NOT activate CSS :hover styling). Set engine:\"cdp\" (Chrome/Edge only) to move a TRUSTED pointer via the debugger (shows a banner; errors on Firefox). Returns a descriptor of the element under the point.",
  {
    tabId: z.number(),
    x: z.number(),
    y: z.number(),
    ...engineField,
    ...activateTabField,
  },
  async ({ tabId, x, y, engine, activateTab }) => {
    const result = await browserApi.hoverAt(tabId, x, y, engine, activateTab);
    return formatPointResult("Hovered", tabId, x, y, result);
  }
);

mcpServer.tool(
  "scroll-at",
  "Scroll the NEAREST SCROLLABLE CONTAINER under viewport pixel coordinates {x,y} by (dx, dy) pixels — this scrolls an inner panel (e.g. a chat message list) rather than the whole window, which press-key PageUp cannot do. Coordinates are CSS pixels — if you read them off a take-screenshot, that image is CSS-px × devicePixelRatio (typically 2 on Retina/HiDPI), so divide the screenshot pixel coordinates by the DPR first; the returned descriptor reports which container was scrolled, so use it to confirm you targeted the intended panel and re-aim if not. Omit dx/dy to scroll one container-viewport down. Falls back to the window when nothing under the point scrolls. Runs covertly (synthetic) by default. Set engine:\"cdp\" (Chrome/Edge only) to dispatch a TRUSTED wheel event via the debugger for sites that honor real wheel events exclusively (shows a banner; errors on Firefox). Returns a descriptor of the container that was scrolled.",
  {
    tabId: z.number(),
    x: z.number(),
    y: z.number(),
    dx: z.number().optional(),
    dy: z.number().optional(),
    ...engineField,
    ...activateTabField,
  },
  async ({ tabId, x, y, dx, dy, engine, activateTab }) => {
    const result = await browserApi.scrollAt(tabId, x, y, {
      dx,
      dy,
      engine,
      activateTab,
    });
    return formatPointResult("Scrolled", tabId, x, y, result);
  }
);

mcpServer.tool(
  "scroll-to",
  "Scroll the page to absolute coordinates via window.scrollTo(x, y). Omit x or y to leave that axis unchanged. Useful to position content before a viewport screenshot.",
  {
    tabId: z.number(),
    x: z.number().optional(),
    y: z.number().optional(),
    ...activateTabField,
  },
  async ({ tabId, x, y, activateTab }) => {
    const result = await browserApi.scrollTo(tabId, x, y, activateTab);
    if (!result.ok) {
      return {
        content: [
          { type: "text", text: `scroll-to failed: ${result.error ?? "unknown error"}` },
        ],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `Scrolled tab ${tabId} to (${x ?? "*"}, ${y ?? "*"})`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "scroll-into-view",
  "Scroll the element with the given snapshot uid into view (centered). Take a fresh take-snapshot first to get a current uid (uids are reassigned each snapshot).",
  { tabId: z.number(), uid: z.string(), ...activateTabField },
  async ({ tabId, uid, activateTab }) => {
    const result = await browserApi.scrollIntoView(tabId, uid, activateTab);
    if (!result.ok) {
      return {
        content: [
          { type: "text", text: `scroll-into-view failed: ${result.error ?? "unknown error"}` },
        ],
        isError: true,
      };
    }
    return {
      content: [
        { type: "text", text: `Scrolled element ${uid} into view on tab ${tabId}` },
      ],
    };
  }
);

mcpServer.tool(
  "select-option",
  "Select an option in a dropdown by snapshot uid — works for BOTH a native <select> AND a custom combobox (react-select/Downshift/Radix and similar, which take-snapshot shows as `combobox` and which click-element/fill-element cannot drive). Pass the visible option text as \"option\"; by default it matches case-insensitively as a trimmed substring, or set exact:true for an exact match. For a custom dropdown it opens the menu, types into the menu's search box if there is one, waits for the option to render, clicks it, and returns the control's resulting displayed value. Get the uid from take-snapshot first.",
  {
    tabId: z.number(),
    uid: z.string(),
    option: z.string(),
    exact: z.boolean().optional(),
    ...activateTabField,
  },
  async ({ tabId, uid, option, exact, activateTab }) => {
    const result = await browserApi.selectOption(tabId, uid, option, exact, activateTab);
    if (!result.ok) {
      return {
        content: [
          { type: "text", text: `select-option failed: ${result.error ?? "unknown error"}` },
        ],
        isError: true,
      };
    }
    const parts = [`Selected option in uid ${uid}`];
    if (result.selected) {
      parts.push(`— current value: "${result.selected}"`);
    }
    if (result.navigated) {
      parts.push("(page navigated)");
    }
    return { content: [{ type: "text", text: parts.join(" ") }] };
  }
);

mcpServer.tool(
  "dismiss-overlays",
  "Dismiss cookie-consent banners and modal overlays that cover the page (OneTrust, TrustArc, Cookiebot, Osano/Quantcast, and generic aria-modal dialogs with their backdrops). It PREFERS clicking a Reject / Decline / \"Necessary only\" control (privacy-preserving); only if none exists does it remove the overlay node(s) and restore the page's scroll lock. Idempotent and safe to re-run after an SPA route change re-mounts the banner. Reach for it when click-element reports a click may be intercepted, or when a snapshot is dominated by a consent dialog.",
  {
    tabId: z.number(),
    ...activateTabField,
  },
  async ({ tabId, activateTab }) => {
    const result = await browserApi.dismissOverlays(tabId, activateTab);
    if (!result.ok) {
      return {
        content: [
          { type: "text", text: `dismiss-overlays failed: ${result.error ?? "unknown error"}` },
        ],
        isError: true,
      };
    }
    const list = result.dismissed ?? [];
    const text =
      list.length === 0
        ? "No overlays found to dismiss."
        : `Dismissed ${list.length} overlay(s) via ${result.method ?? "remove"}: ${list.join(", ")}`;
    return { content: [{ type: "text", text }] };
  }
);

mcpServer.tool(
  "upload-file",
  "Upload a local file into a file <input> on a page. Pass the 'uid' of the file input from a recent take-snapshot and the absolute 'filePath' of the file on the machine running the MCP server. The server reads the file itself and injects it into the input (browsers forbid setting a file input's path from script, so this is the reliable way). Works for arbitrary local paths. Max file size 25 MB.",
  { tabId: z.number(), uid: z.string(), filePath: z.string() },
  async ({ tabId, uid, filePath }) => {
    try {
      // The server reads the file off disk and ships the bytes (base64) to the
      // extension; the extension never sees a filesystem path.
      const file = readFileForUpload(filePath);
      await browserApi.uploadFile(tabId, uid, file);
      return {
        content: [
          { type: "text", text: `Uploaded ${file.filename} to element ${uid}` },
        ],
      };
    } catch (err) {
      // Missing/too-large file or a failed in-page upload — surface a clear,
      // non-throwing error content item so the model can recover (e.g. fix the
      // path or take a fresh snapshot for a stale uid).
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Upload failed: ${message}` }],
        isError: true,
      };
    }
  }
);

mcpServer.tool(
  "take-screenshot",
  "Take a screenshot of a browser tab and return it as an image. IMAGES ARE THE COSTLIEST READ: to read text, check state or find a control use take-snapshot or get-tab-web-content (no image, far cheaper, and they work on a minimized window). Take a screenshot only when you must SEE the rendering (layout, colours, a chart or canvas, an image, a visual bug), and take one, not one after every action. By default captures the visible viewport. Set fullPage to true to capture the entire scrollable page (stitched together). Pass a 'uid' from a recent take-snapshot to capture just that element (cropped). Choose 'png' (default, lossless) or 'jpeg' (smaller) for the format. Provide an absolute filePath to also save the image to disk on the machine running the MCP server. CHROME/EDGE: THE BROWSER WINDOW MUST BE VISIBLE for a normal capture. When it is minimized or hidden (another Space, the app hidden) Chrome paints no frames: a viewport capture still works if the tab kept its last frame (it then goes through the debugger to render a fresh one, see below), a tab with no frame fails at once with a message saying so, and fullPage and uid captures fail at once. Ask the user to restore the window or use take-snapshot. A page taller than 30 screens returns one viewport capture with a warning instead of a stitched image. CHROME DEBUGGER FALLBACK: Chrome only lets captureVisibleTab run with all-sites access (a grant for one site is not enough), so with a per-site grant the default viewport capture falls back to a CDP screenshot. That attaches the debugger: the user sees 'started debugging this browser' and the page can detect it (screenshots are the most common cause of the debugger banner). The reply puts a 'Warning:' line naming the real cause ahead of the image; when you see it, tell the user to grant all-sites access once instead of taking more screenshots. fullPage and element ('uid') captures never use the debugger, they fail instead. Firefox has no such fallback.",
  {
    tabId: z.number(),
    fullPage: z.boolean().optional(),
    uid: z.string().optional(),
    format: z.enum(["png", "jpeg"]).optional(),
    filePath: z.string().optional(),
  },
  async ({ tabId, fullPage, uid, format, filePath }) => {
    const result = await browserApi.takeScreenshot(tabId, {
      fullPage,
      uid,
      format,
    });

    const content: (
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    )[] = [];

    if (filePath) {
      // Persist the image to disk on the server host, then tell the model where.
      fs.writeFileSync(filePath, Buffer.from(result.base64, "base64"));
      content.push({
        type: "text",
        text: `Screenshot saved to ${filePath}`,
      });
    }

    // Surface a fallback warning (e.g. the full-page stitch failed and a single
    // viewport capture was returned instead) so the model knows the image is not
    // the full page it asked for.
    if (result.warning) {
      content.push({ type: "text", text: screenshotWarningText(result.warning) });
    }

    // Always return the image itself as MCP image content.
    content.push({
      type: "image",
      data: result.base64,
      mimeType: result.mimeType,
    });

    // The image is the most expensive thing FoxPilot returns: remind the agent,
    // right where it would repeat the habit, that text reads need no image.
    content.push({ type: "text", text: SCREENSHOT_IMAGE_NOTE });

    return { content };
  }
);

mcpServer.tool(
  "get-console-messages",
  "Get the console output (console.log/info/warn/error/debug) and uncaught errors captured for a browser tab. Requires Automation Mode, and only captures pages loaded AFTER Automation Mode was enabled (reload the page if you see nothing). Pass an optional 'limit' to return only the most recent N entries.",
  { tabId: z.number(), limit: z.number().optional() },
  async ({ tabId, limit }) => {
    const entries = await browserApi.getConsoleMessages(tabId, limit);
    if (entries.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No console messages captured (Automation Mode must be on before the page loads).",
          },
        ],
      };
    }
    return {
      content: entries.map((entry) => ({
        type: "text",
        text: `[${entry.level}] ${entry.text}`,
      })),
    };
  }
);

mcpServer.tool(
  "get-network-requests",
  "Get the network requests captured for a browser tab (URL, method, status, resource type, timing, size). Requires Automation Mode, and only captures requests made AFTER Automation Mode was enabled (reload the page if you see nothing). Pass 'filter' to keep only requests whose URL contains it (case-insensitive) or whose resource type matches it exactly, 'limit' to return only the most recent N, 'includeHeaders' to also print each request's captured request/response headers (credential-bearing values — Cookie/Authorization/Set-Cookie — are redacted by default), 'includeCredentials' to print those credential values UN-REDACTED (has an effect ONLY together with includeHeaders:true — it un-redacts the header values that includeHeaders prints, so headers must be shown for it to do anything; WARNING: this exposes real session cookies/tokens in the tool output — use it only when you must replay the app's own authenticated calls, and never log the values), and 'includeBody' to request best-effort response-body snippets for FUTURE requests (browser-dependent: captured on Firefox; Chrome MV3 cannot capture bodies via webRequest and returns metadata only).",
  {
    tabId: z.number(),
    filter: z.string().optional(),
    limit: z.number().optional(),
    includeHeaders: z.boolean().optional(),
    includeCredentials: z.boolean().optional(),
    includeBody: z.boolean().optional(),
  },
  async ({ tabId, filter, limit, includeHeaders, includeCredentials, includeBody }) => {
    const { requests, bodyCaptureSupported } =
      await browserApi.getNetworkRequests(tabId, {
        filter,
        limit,
        includeBody,
      });
    if (requests.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No network requests captured (Automation Mode must be on before the activity).",
          },
        ],
      };
    }
    const content = requests.map((req) => {
      const status = req.error
        ? `ERR ${req.error}`
        : req.statusCode !== undefined
        ? String(req.statusCode)
        : "?";
      const duration =
        req.durationMs !== undefined ? `, ${req.durationMs} ms` : "";
      const size =
        req.responseSize !== undefined ? `, ${req.responseSize} B` : "";
      let text = `${req.method} ${req.url} -> ${status} (${req.type}${duration}${size})`;
      if (includeHeaders) {
        text += formatNetworkHeaders(
          "request headers",
          req.requestHeaders,
          !!includeCredentials
        );
        text += formatNetworkHeaders(
          "response headers",
          req.responseHeaders,
          !!includeCredentials
        );
      }
      if (req.requestBody) {
        // Request bodies are arbitrary (may contain form credentials); truncate
        // and pass through verbatim rather than pretty-printing.
        const snippet =
          req.requestBody.length > 2000
            ? `${req.requestBody.slice(0, 2000)}…`
            : req.requestBody;
        text += `\n    request body: ${snippet}`;
      }
      if (req.body) {
        // Keep the snippet bounded in the text output.
        const snippet =
          req.body.length > 2000 ? `${req.body.slice(0, 2000)}…` : req.body;
        text += `\n    response body: ${snippet}`;
      }
      return { type: "text" as const, text };
    });
    // Only the Chrome MV3 extension sets bodyCaptureSupported (to false); the
    // Firefox extension leaves it undefined (it does capture bodies). Surface the
    // limitation only when bodies were requested AND the browser cannot capture
    // them, so the agent knows metadata-only is expected, not a failure.
    if (includeBody && bodyCaptureSupported === false) {
      content.push({
        type: "text" as const,
        text: "Note: the connected browser (Chrome MV3) cannot capture response bodies; returning request metadata only.",
      });
    }
    return { content };
  }
);

mcpServer.tool(
  "get-cookies",
  "Read the browser's cookie jar INCLUDING httpOnly cookies (which document.cookie cannot see). Runs in the extension background, so the visited page's CSP does not apply. Narrow with 'url', 'domain', a single 'name', and/or 'names' (an array of cookie names — the union is returned); omit all to return every cookie the extension is permitted to see. Firefox: only the default cookie store is read, never a container's or a private window's. Requires the user to enable Automation Mode and grant host permission for the domain. Note: cookie values are sensitive credentials — handle them with care.",
  {
    url: z.string().optional(),
    domain: z.string().optional(),
    name: z.string().optional(),
    names: z.array(z.string()).optional(),
  },
  async ({ url, domain, name, names }) => {
    const result = await browserApi.getCookies({ url, domain, name, names });
    if (!result.ok) {
      // API unavailable or host permission not granted — surface a recoverable,
      // non-throwing error so the model can prompt the user to grant access.
      return {
        content: [
          {
            type: "text",
            text: `Failed to read cookies: ${result.error ?? "unknown error"}`,
          },
        ],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result.cookies ?? [], null, 2),
        },
      ],
    };
  }
);

mcpServer.tool(
  "browser-fetch",
  'Fetch a URL from the browser and return the status, headers and body. It runs in one of two contexts. ' +
    '(1) Default, no tabId: the extension BACKGROUND. The visited page\'s CSP and CORS do not apply (host permission covers the target), and with credentials:"include" (the default) or useSessionCookies it sends that site\'s cookies from the browser\'s own jar, httpOnly ones included. It is NOT the page: the request\'s Origin is the extension\'s (chrome-extension://... or moz-extension://...) and it has no page Referer, so an API that checks Origin, Referer or a CSRF token can answer 403/401, often with an EMPTY body. It is not WAF-proof either. On Firefox the cookies are those of the default cookie store, never a container\'s or a private window\'s: for those, pass the tabId of such a tab on the URL\'s own origin. ' +
    '(2) With tabId: the fetch runs INSIDE that tab (Chrome: the extension\'s isolated content-script world; Firefox: the page-principal content.fetch) and is sent as the page: the page\'s Origin, Referer and cookies, credentials defaulting to "same-origin", relative URLs resolved against the tab. To call a same-site API exactly as the page would, pass the tabId of a tab on that site. The tab must show an http(s) page; a cross-origin target is subject to normal CORS there, and a strict page CSP connect-src may also apply; useSessionCookies has no effect (the page\'s own cookies are sent). The reply then starts with a line saying it ran inside the tab. ' +
    'Provide EITHER "body" (UTF-8 text) or "bodyBase64" (binary). Requires Automation Mode and host permission for the site (the tab\'s site with tabId, else the target). timeoutMs defaults to 30000 and the whole call is cut off at 45 s. IMPORTANT: a non-2xx status (e.g. 403) is a SUCCESSFUL result, not an error — only a network failure/timeout/permission denial is an error.',
  {
    url: z.string(),
    tabId: z.number().optional(),
    method: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    bodyBase64: z.string().optional(),
    credentials: z.enum(["include", "omit", "same-origin"]).optional(),
    useSessionCookies: z.boolean().optional(),
    redirect: z.enum(["follow", "manual", "error"]).optional(),
    timeoutMs: z.number().optional(),
    maxBytes: z.number().optional(),
  },
  async (params) => {
    const result = await browserApi.browserFetch(params);
    // Formatting (tab banner, the old-extension guard, the empty-body 401/403
    // hint) lives in fetch-format.ts, which self-executing server.ts cannot
    // export for tests.
    const formatted = formatBrowserFetchReply(params, result);
    return {
      content: [{ type: "text", text: formatted.text }],
      ...(formatted.isError ? { isError: true } : {}),
    };
  }
);

mcpServer.tool(
  "stream-start",
  "Open an SSE/chunked-transfer request from the extension background and return a streamId once the response HEADERS arrive (NOT once the body completes — a streaming body never completes). The streamId model exists because a single MCP call cannot stream. Same background-context semantics as browser-fetch without tabId (immune to the page's CSP and CORS, uses the browser's cookie jar, credentials/useSessionCookies/redirect), including that the request carries the extension's Origin and no page Referer, not the app's, and that on Firefox it never uses a container's or a private window's cookies. After it returns, drain buffered frames with stream-poll (pass the streamId and a sinceIndex cursor) and call stream-close when you are done. Requires Automation Mode + host permission.",
  {
    url: z.string(),
    method: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    bodyBase64: z.string().optional(),
    credentials: z.enum(["include", "omit", "same-origin"]).optional(),
    useSessionCookies: z.boolean().optional(),
    redirect: z.enum(["follow", "manual", "error"]).optional(),
    maxFrames: z.number().optional(),
    maxBytes: z.number().optional(),
    idleTimeoutMs: z.number().optional(),
    totalTimeoutMs: z.number().optional(),
  },
  async (params) => {
    const result = await browserApi.streamStart(params);
    if (!result.ok) {
      return {
        content: [
          {
            type: "text",
            text: `Stream failed to start: ${result.error ?? "unknown error"}`,
          },
        ],
        isError: true,
      };
    }
    const headersBlock = JSON.stringify(result.headers ?? {}, null, 2);
    return {
      content: [
        {
          type: "text",
          text:
            `Stream started. streamId=${result.streamId}, status=${
              result.status ?? "?"
            }\n\n${headersBlock}\n\n` +
            `Poll with stream-poll: pass streamId="${result.streamId}" and sinceIndex (start at 0, then advance it to the nextIndex returned by each poll). ` +
            `Call stream-close with this streamId once you are done.`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "stream-poll",
  "Drain the stream's buffered frames after a cursor. Pass the 'streamId' from stream-start and 'sinceIndex' (the cursor; start at 0, then pass the nextIndex returned by the previous poll). done:true means the stream ended — stop polling. An error result means the stream expired or the streamId is unknown (e.g. the MV3 service worker was recycled).",
  {
    streamId: z.string(),
    sinceIndex: z.number().optional(),
  },
  async ({ streamId, sinceIndex }) => {
    const result = await browserApi.streamPoll(streamId, sinceIndex);
    if (!result.ok) {
      return {
        content: [
          {
            type: "text",
            text: `Stream poll failed: ${
              result.error ?? "stream expired or unknown streamId"
            }`,
          },
        ],
        isError: true,
      };
    }
    const frames = result.frames ?? [];
    const errorNote = result.error ? `\nerror: ${result.error}` : "";
    return {
      content: [
        {
          type: "text",
          text:
            `${frames.length} frame(s), done=${result.done}, nextIndex=${
              result.nextIndex ?? sinceIndex ?? 0
            } (pass nextIndex as sinceIndex on your next stream-poll)${errorNote}\n\n` +
            JSON.stringify(frames, null, 2),
        },
      ],
    };
  }
);

mcpServer.tool(
  "stream-close",
  "Abort a stream and free its buffer. Pass the 'streamId' from stream-start. Idempotent — closing an already-closed or unknown stream is a harmless no-op.",
  { streamId: z.string() },
  async ({ streamId }) => {
    await browserApi.streamClose(streamId);
    return {
      content: [{ type: "text", text: `Closed stream ${streamId}` }],
    };
  }
);

mcpServer.tool(
  "capture-response-bodies",
  "Attach or detach the Chrome/Edge DEBUGGER on a tab to capture RESPONSE bodies, which the covert get-network-requests path CANNOT read on Chrome/Edge (MV3). Use this only if get-network-requests (URLs, status, headers, request bodies) cannot answer the question and you specifically need response bodies. WARNING: enabling it shows a 'FoxPilot started debugging this browser' banner and is DETECTABLE by the page — it BREAKS covert observation. Set enabled:false to detach and return to covert capture as soon as you're done. Typical flow: capture-response-bodies(tabId,true) → reload the page → get-network-requests(tabId, includeBody:true) now returns response bodies → capture-response-bodies(tabId,false). No-op on Firefox, which already captures response bodies covertly via get-network-requests includeBody (it reports supported:false).",
  { tabId: z.number(), enabled: z.boolean() },
  async ({ tabId, enabled }) => {
    const result = await browserApi.captureResponseBodies(tabId, enabled);
    if (!result.ok) {
      return {
        content: [
          {
            type: "text",
            text: `capture-response-bodies failed: ${result.error ?? "unknown error"}`,
          },
        ],
        isError: true,
      };
    }
    if (!result.supported) {
      return {
        content: [
          {
            type: "text",
            text: "Response-body debugger capture is not supported on this browser (Firefox). Response bodies are already captured covertly — just call get-network-requests with includeBody:true.",
          },
        ],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: enabled
            ? `Debugger attached to tab ${tabId}: response bodies will now be captured (a debugging banner is showing — detectable by the page). Reload the page, then call get-network-requests with includeBody:true. Call capture-response-bodies with enabled:false as soon as you have what you need: the banner stays up until you do.`
            : `Debugger detached from tab ${tabId}: back to covert capture.`,
        },
      ],
    };
  }
);

mcpServer.tool(
  "group-browser-tabs",
  "Organize opened browser tabs in a new tab group",
  {
    tabIds: z.array(z.number()),
    isCollapsed: z.boolean().default(false),
    groupColor: z
      .enum([
        "grey",
        "blue",
        "red",
        "yellow",
        "green",
        "pink",
        "purple",
        "cyan",
        "orange",
      ])
      .default("grey"),
    groupTitle: z.string().default("New Group"),
  },
  async ({ tabIds, isCollapsed, groupColor, groupTitle }) => {
    const groupId = await browserApi.groupTabs(
      tabIds,
      isCollapsed,
      groupColor,
      groupTitle
    );
    return {
      content: [
        {
          type: "text",
          text: `Created tab group "${groupTitle}" with ${tabIds.length} tabs (group ID: ${groupId})`,
        },
      ],
    };
  }
);

const browserApi = new BrowserAPI();

/**
 * Exits once stdout and stderr have drained. On macOS a pipe is asynchronous,
 * so exiting straight after the last write can drop it — and the output that
 * matters most is piped: `npx foxpilot-mcp link token | gh secret set ...`.
 */
function exitAfterFlush(code: number): void {
  process.exitCode = code;
  process.stdout.write("", () => {
    process.stderr.write("", () => process.exit(code));
  });
}

if (isCliInvocation(process.argv.slice(2))) {
  runCli(process.argv.slice(2))
    .then((code) => exitAfterFlush(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      exitAfterFlush(1);
    });
} else {
  browserApi.init().catch((err) => {
    console.error("Browser API init error", err);
    process.exit(1);
  });

  const transport = new StdioServerTransport();
  mcpServer.connect(transport).catch((err) => {
    console.error("MCP Server connection error", err);
    process.exit(1);
  });

  process.stdin.on("close", () => {
    browserApi.close();
    mcpServer.close();
    process.exit(0);
  });
}
