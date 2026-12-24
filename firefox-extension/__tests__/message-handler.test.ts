import { MessageHandler } from "../message-handler";
import { WebsocketClient } from "../client";
import type { ServerMessageRequest } from "@foxpilot/common";
import {
  SNAPSHOT_SETTLE_POLL_MS,
  SNAPSHOT_SETTLE_LOADING_MS,
  SNAPSHOT_SETTLE_SHELL_MS,
} from "@foxpilot/common";
import { ExtensionConfig } from "../extension-config";
import * as extensionConfig from "../extension-config";
import { addConsoleEntry, clearConsoleEntries } from "../console-capture";
import {
  onBeforeRequestRecord,
  onCompletedRecord,
  clearNetworkRequests,
  clearAllNetworkState,
  getNetworkRequests,
} from "../network-capture";
import { getTabUserAgent, clearTabUserAgent } from "../emulate";
import * as screenshotScript from "../injected/screenshot-script";
import { extractPageContent } from "../injected/page-content-script";

// Mock the WebsocketClient
jest.mock("../client", () => {
  return {
    WebsocketClient: jest.fn().mockImplementation(() => {
      return {
        sendResourceToServer: jest.fn().mockResolvedValue(undefined),
        sendErrorToServer: jest.fn().mockResolvedValue(undefined),
      };
    }),
  };
});

// Mock the native-input client so no real socket or OS input is ever used. Each
// test drives what `sendGesture` resolves via the `__mockSendGesture` global,
// letting us exercise the native success path and the native-miss fallback.
jest.mock("../native-input-client", () => ({
  NativeInputClient: jest.fn().mockImplementation(() => ({
    sendGesture: (global as any).__mockSendGesture,
  })),
}));

// Mock nav-ready so navigate-tab's post-nav settle (waitForTabReady) is a
// deterministic no-op here; its own behavior is covered by nav-ready.test.ts and
// the settle/waitFor* flow by navigate-tab.test.ts. Without this the real
// waitForTabReady would poll for the full readiness budget (the module-level
// onUpdated mock below never fires "complete"), hanging the navigate-tab tests.
jest.mock("../nav-ready", () => ({
  waitForTabReady: jest.fn().mockResolvedValue(undefined),
  execWithReadyRetry: jest.fn(),
  navigateAndSettle: jest.fn(async (_tabId: number, start: () => Promise<unknown>) => {
    await start();
    return { committed: () => true, gone: () => false, dispose: jest.fn() };
  }),
  plantDocumentToken: jest.fn().mockResolvedValue(undefined),
  readDocumentToken: jest.fn().mockResolvedValue(undefined),
  isAtTarget: jest.requireActual("../nav-ready").isAtTarget,
}));

// The shared setup mock (__tests__/setup.ts) does not include
// browser.tabs.onUpdated, but the nav-race wiring (raceInputAgainstNavigation)
// registers/removes an onUpdated listener on every covert input dispatch. Install
// a controllable event mock: addListener records the callback, removeListener
// drops it, and tests fire a navigation via fireTabUpdated(). Plain closures (not
// jest.fn) so jest.clearAllMocks() in beforeEach leaves them intact.
const navUpdatedListeners: Array<
  (tabId: number, info: { status?: string }) => void
> = [];
(browser as any).tabs.onUpdated = {
  addListener: (cb: (tabId: number, info: { status?: string }) => void) => {
    navUpdatedListeners.push(cb);
  },
  removeListener: (cb: (tabId: number, info: { status?: string }) => void) => {
    const i = navUpdatedListeners.indexOf(cb);
    if (i >= 0) navUpdatedListeners.splice(i, 1);
  },
};
function fireTabUpdated(tabId: number, status = "loading"): void {
  navUpdatedListeners.slice().forEach((cb) => cb(tabId, { status }));
}
// Flush pending microtasks (and one macrotask) so an in-flight handler reaches
// the point where raceInputAgainstNavigation has registered its onUpdated
// listener before the test fires the simulated navigation.
const flushToListener = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe("MessageHandler", () => {
  let messageHandler: MessageHandler;
  let mockClient: jest.Mocked<WebsocketClient>;

  beforeEach(() => {
    // Clear all mocks before each test
    jest.clearAllMocks();

    // Create a new instance of WebsocketClient and MessageHandler
    mockClient = new WebsocketClient(
      8080,
      "test-secret"
    ) as jest.Mocked<WebsocketClient>;
    messageHandler = new MessageHandler(mockClient);

    // Mock browser.storage.local.get to return default config
    const defaultConfig: ExtensionConfig = {
      secret: "test-secret",
      toolSettings: {
        "open-browser-tab": true,
        "close-browser-tabs": true,
        "get-list-of-open-tabs": true,
        "get-recent-browser-history": true,
        "get-tab-web-content": true,
        "reorder-browser-tabs": true,
        "find-highlight-in-browser-tab": true,
      },
      domainDenyList: [],
      ports: [8089],
      auditLog: [],
    };

    (browser.storage.local.get as jest.Mock).mockResolvedValue({
      config: defaultConfig,
    });
  });

  describe("handleDecodedMessage", () => {
    it("should throw an error if command is not allowed", async () => {
      // Arrange
      const configWithDisabledOpenTab: ExtensionConfig = {
        secret: "test-secret",
        toolSettings: {
          "open-browser-tab": false, // Disable open-tab command
          "close-browser-tabs": true,
          "get-list-of-open-tabs": true,
          "get-recent-browser-history": true,
          "get-tab-web-content": true,
          "reorder-browser-tabs": true,
          "find-highlight-in-browser-tab": true,
        },
        domainDenyList: [],
        ports: [8089],
        auditLog: [],
      };
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: configWithDisabledOpenTab,
      });

      const request: ServerMessageRequest = {
        cmd: "open-tab",
        url: "https://example.com",
        correlationId: "test-correlation-id",
      };

      // Act & Assert
      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Command 'open-tab' is disabled in extension settings");
    });

    describe("open-tab command", () => {
      it("should open a new tab and send the tab ID to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123 };
        (browser.tabs.create as jest.Mock).mockResolvedValue(mockTab);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert — new tabs open in the background so automation never steals
        // the user's foreground tab.
        expect(browser.tabs.create).toHaveBeenCalledWith({
          url: "https://example.com",
          active: false,
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "test-correlation-id",
          tabId: 123,
        });
      });

      it("opens the tab in the requested container and reports its cookie store", async () => {
        (browser.tabs.create as jest.Mock).mockResolvedValue({
          id: 124,
          cookieStoreId: "firefox-container-2",
        });

        await messageHandler.handleDecodedMessage({
          cmd: "open-tab",
          url: "https://example.com",
          cookieStoreId: "firefox-container-2",
          correlationId: "c-container",
        });

        expect(browser.tabs.create).toHaveBeenCalledWith({
          url: "https://example.com",
          active: false,
          cookieStoreId: "firefox-container-2",
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "c-container",
          tabId: 124,
          cookieStoreId: "firefox-container-2",
        });
      });

      it("rejects a malformed cookieStoreId without opening a tab", async () => {
        await expect(
          messageHandler.handleDecodedMessage({
            cmd: "open-tab",
            url: "https://example.com",
            cookieStoreId: "Work",
            correlationId: "c-bad-store",
          })
        ).rejects.toThrow('Invalid cookieStoreId "Work"');
        expect(browser.tabs.create).not.toHaveBeenCalled();
      });

      it("explains a Firefox refusal of the container (e.g. an unknown one)", async () => {
        (browser.tabs.create as jest.Mock).mockRejectedValueOnce(
          new Error("No cookie store exists with ID firefox-container-99")
        );

        await expect(
          messageHandler.handleDecodedMessage({
            cmd: "open-tab",
            url: "https://example.com",
            cookieStoreId: "firefox-container-99",
            correlationId: "c-unknown-store",
          })
        ).rejects.toThrow(
          'Could not open the tab in cookie store "firefox-container-99": No cookie store exists with ID firefox-container-99. ' +
            "Use a cookieStoreId shown by get-list-of-open-tabs, or omit it. A normal window refuses firefox-private. " +
            "If FoxPilot is allowed in private windows and a private window is in front, every other id is refused " +
            "and omitting it opens a private tab."
        );
        expect(mockClient.sendResourceToServer).not.toHaveBeenCalled();
      });

      it("records the requested container in the audit log", async () => {
        const audit = jest
          .spyOn(extensionConfig, "addAuditLogEntry")
          .mockResolvedValue(undefined);
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 125 });

        await messageHandler.handleDecodedMessage({
          cmd: "open-tab",
          url: "https://example.com",
          cookieStoreId: "firefox-container-2",
          correlationId: "c-audit-container",
        });
        await messageHandler.handleDecodedMessage({
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "c-audit-default",
        });

        expect(audit.mock.calls[0][0]).toMatchObject({
          command: "open-tab",
          url: "https://example.com",
          cookieStoreId: "firefox-container-2",
        });
        expect(audit.mock.calls[1][0]).not.toHaveProperty("cookieStoreId");
        audit.mockRestore();
      });

      it("lists a refused container open in the audit log too", async () => {
        const audit = jest
          .spyOn(extensionConfig, "addAuditLogEntry")
          .mockResolvedValue(undefined);
        (browser.tabs.create as jest.Mock).mockRejectedValueOnce(
          new Error("No cookie store exists with ID firefox-container-99")
        );

        await expect(
          messageHandler.handleDecodedMessage({
            cmd: "open-tab",
            url: "https://example.com",
            cookieStoreId: "firefox-container-99",
            correlationId: "c-audit-refused",
          })
        ).rejects.toThrow("Could not open the tab");

        expect(audit.mock.calls[0][0]).toMatchObject({
          cookieStoreId: "firefox-container-99",
        });
        audit.mockRestore();
      });

      it("should throw an error if URL does not start with https://", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "http://example.com",
          correlationId: "test-correlation-id",
        };

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("Invalid URL");
        expect(browser.tabs.create).not.toHaveBeenCalled();
      });

      it("should throw an error if domain is in deny list", async () => {
        // Arrange
        const configWithDenyList: ExtensionConfig = {
          secret: "test-secret",
          toolSettings: {
            "open-browser-tab": true,
            "close-browser-tabs": true,
            "get-list-of-open-tabs": true,
            "get-recent-browser-history": true,
            "get-tab-web-content": true,
            "reorder-browser-tabs": true,
            "find-highlight-in-browser-tab": true,
          },
          domainDenyList: ["example.com", "another.com"],
          ports: [8089],
          auditLog: [],
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: configWithDenyList,
        });

        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "test-correlation-id",
        };

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("Domain in user defined deny list");
        expect(browser.tabs.create).not.toHaveBeenCalled();
      });

      it("should open a new tab in the domain is not in the deny list", async () => {
        // Arrange
        const configWithDenyList: ExtensionConfig = {
          secret: "test-secret",
          toolSettings: {
            "open-browser-tab": true,
            "close-browser-tabs": true,
            "get-list-of-open-tabs": true,
            "get-recent-browser-history": true,
            "get-tab-web-content": true,
            "reorder-browser-tabs": true,
            "find-highlight-in-browser-tab": true,
          },
          domainDenyList: ["example.com", "another.com"],
          ports: [8089],
          auditLog: [],
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: configWithDenyList,
        });

        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://allowed.com",
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123 };
        (browser.tabs.create as jest.Mock).mockResolvedValue(mockTab);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.create).toHaveBeenCalledWith({
          url: "https://allowed.com",
          active: false,
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "test-correlation-id",
          tabId: 123,
        });
      });
    });

    describe("close-tabs command", () => {
      it("should close tabs and send confirmation to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "close-tabs",
          tabIds: [123, 456],
          correlationId: "test-correlation-id",
        };

        (browser.tabs.remove as jest.Mock).mockResolvedValue(undefined);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.remove).toHaveBeenCalledWith([123, 456]);
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "tabs-closed",
          correlationId: "test-correlation-id",
        });
      });
    });

    describe("get-tab-list command", () => {
      it("should get tabs and send them to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-tab-list",
          correlationId: "test-correlation-id",
        };

        const mockTabs = [{ id: 123, url: "https://example.com" }];
        (browser.tabs.query as jest.Mock).mockResolvedValue(mockTabs);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.query).toHaveBeenCalledWith({});
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "tabs",
          correlationId: "test-correlation-id",
          tabs: mockTabs,
          filtersApplied: true,
        });
      });

      it("sends only the fields the server reads, not the whole Tab object", async () => {
        // A full tabs.query() Tab carries favicon data URIs, mutedInfo, sizes,
        // sessionId... For thousands of tabs that is megabytes the server drops.
        (browser.tabs.query as jest.Mock).mockResolvedValue([
          {
            id: 1,
            windowId: 7,
            url: "https://a.com",
            title: "A",
            lastAccessed: 1000,
            favIconUrl: "data:image/png;base64," + "A".repeat(4000),
            mutedInfo: { muted: false },
            sessionId: "s1",
            width: 1200,
            height: 800,
            hidden: false,
            active: true,
            cookieStoreId: "firefox-default",
          },
        ]);

        await messageHandler.handleDecodedMessage({
          cmd: "get-tab-list",
          correlationId: "c-slim",
        });

        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "tabs",
          correlationId: "c-slim",
          tabs: [
            {
              id: 1,
              windowId: 7,
              url: "https://a.com",
              title: "A",
              lastAccessed: 1000,
            },
          ],
          filtersApplied: true,
        });
        const sent = (mockClient.sendResourceToServer as jest.Mock).mock
          .calls[0][0];
        // A tab in the default cookie store gains no field.
        expect(Object.keys(sent.tabs[0]).sort()).toEqual([
          "id",
          "lastAccessed",
          "title",
          "url",
          "windowId",
        ]);
      });

      it("names the cookie store of a tab in a container", async () => {
        (browser.tabs.query as jest.Mock).mockResolvedValue([
          { id: 2, windowId: 7, url: "https://b.com", title: "B", cookieStoreId: "firefox-container-3" },
        ]);

        await messageHandler.handleDecodedMessage({
          cmd: "get-tab-list",
          correlationId: "c-container",
        });

        const sent = (mockClient.sendResourceToServer as jest.Mock).mock
          .calls[0][0];
        expect(sent.tabs[0].cookieStoreId).toBe("firefox-container-3");
      });

      it("passes windowId, activeOnly and visibleOnly to tabs.query", async () => {
        (browser.tabs.query as jest.Mock).mockResolvedValue([]);

        await messageHandler.handleDecodedMessage({
          cmd: "get-tab-list",
          correlationId: "c-filter",
          windowId: 7,
          activeOnly: true,
          visibleOnly: true,
        });

        expect(browser.tabs.query).toHaveBeenCalledWith({
          windowId: 7,
          active: true,
          hidden: false,
        });
      });

      it("treats false filters like absent ones (query stays {})", async () => {
        (browser.tabs.query as jest.Mock).mockResolvedValue([]);

        await messageHandler.handleDecodedMessage({
          cmd: "get-tab-list",
          correlationId: "c-false",
          activeOnly: false,
          visibleOnly: false,
        });

        expect(browser.tabs.query).toHaveBeenCalledWith({});
      });

      it("keeps a windowId of 0 as a filter", async () => {
        (browser.tabs.query as jest.Mock).mockResolvedValue([]);

        await messageHandler.handleDecodedMessage({
          cmd: "get-tab-list",
          correlationId: "c-zero",
          windowId: 0,
        });

        expect(browser.tabs.query).toHaveBeenCalledWith({ windowId: 0 });
      });

      describe("text filters, URL redaction and the filtersApplied marker", () => {
        const rawTabs = () => [
          {
            id: 1,
            windowId: 7,
            url: "https://app.example.test/inbox?token=fake-token-123#access_token=fake-token-456",
            title: "Inbox",
            lastAccessed: 10,
            favIconUrl: "data:image/png;base64,AAAA",
            hidden: false,
          },
          { id: 2, windowId: 7, url: "https://docs.example.test/guide", title: "Guide" },
          { id: 3, windowId: 8, url: "https://app.example.test/settings", title: "Settings" },
        ];

        const send = async (extra: Record<string, unknown>) => {
          (browser.tabs.query as jest.Mock).mockResolvedValue(rawTabs());
          await messageHandler.handleDecodedMessage({
            cmd: "get-tab-list",
            correlationId: "c-text",
            ...extra,
          } as any);
          return (mockClient.sendResourceToServer as jest.Mock).mock.calls[0][0];
        };

        it("marks the reply filtersApplied, with or without filters", async () => {
          const sent = await send({});
          expect(sent.filtersApplied).toBe(true);
          expect(sent.tabs).toHaveLength(3);
        });

        it("sends raw URLs unless redactUrls is set (an older server asks for nothing)", async () => {
          const sent = await send({});
          expect(sent.tabs[0].url).toBe(rawTabs()[0].url);
        });

        it("redacts every URL in the reply when redactUrls is set, and keeps the slim fields", async () => {
          const sent = await send({ redactUrls: true });
          expect(sent.tabs.map((t: { url: string }) => t.url)).toEqual([
            "https://app.example.test/inbox?[redacted]#[redacted]",
            "https://docs.example.test/guide",
            "https://app.example.test/settings",
          ]);
          expect(JSON.stringify(sent)).not.toMatch(/fake-token/);
          expect(Object.keys(sent.tabs[0]).sort()).toEqual([
            "id",
            "lastAccessed",
            "title",
            "url",
            "windowId",
          ]);
        });

        it("applies urlContains and titleContains (AND, case-insensitive)", async () => {
          const byUrl = await send({ urlContains: "APP.EXAMPLE", redactUrls: true });
          expect(byUrl.tabs.map((t: { id: number }) => t.id)).toEqual([1, 3]);

          (mockClient.sendResourceToServer as jest.Mock).mockClear();
          const both = await send({
            urlContains: "app.example",
            titleContains: "settings",
            redactUrls: true,
          });
          expect(both.tabs.map((t: { id: number }) => t.id)).toEqual([3]);
        });

        it("matches urlContains on the redacted URL, so token text finds nothing", async () => {
          const sent = await send({ urlContains: "fake-token-123", redactUrls: true });
          expect(sent.tabs).toEqual([]);
        });

        it("matches urlContains on the raw URL when redaction is off", async () => {
          const sent = await send({ urlContains: "fake-token-123" });
          expect(sent.tabs.map((t: { id: number }) => t.id)).toEqual([1]);
        });

        it("combines the text filters with windowId / activeOnly / visibleOnly (those still reach tabs.query)", async () => {
          const sent = await send({
            windowId: 7,
            activeOnly: true,
            visibleOnly: true,
            urlContains: "example.test",
          });
          expect(browser.tabs.query).toHaveBeenCalledWith({
            windowId: 7,
            active: true,
            hidden: false,
          });
          expect(sent.filtersApplied).toBe(true);
        });
      });
    });

    describe("get-browser-recent-history command", () => {
      it("should get history items and send them to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-browser-recent-history",
          searchQuery: "test",
          correlationId: "test-correlation-id",
        };

        const mockHistoryItems = [
          { url: "https://example.com", title: "Example" },
          { url: "https://test.com", title: "Test" },
        ];
        (browser.history.search as jest.Mock).mockResolvedValue(
          mockHistoryItems
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.history.search).toHaveBeenCalledWith({
          text: "test",
          maxResults: 200,
          startTime: 0,
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "history",
          correlationId: "test-correlation-id",
          historyItems: mockHistoryItems,
        });
      });

      it("should use empty string for search query if not provided", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-browser-recent-history",
          correlationId: "test-correlation-id",
        };

        const mockHistoryItems = [
          { url: "https://example.com", title: "Example" },
        ];
        (browser.history.search as jest.Mock).mockResolvedValue(
          mockHistoryItems
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.history.search).toHaveBeenCalledWith({
          text: "",
          maxResults: 200,
          startTime: 0,
        });
      });

      it("should filter out history items without URLs", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-browser-recent-history",
          correlationId: "test-correlation-id",
        };

        const mockHistoryItems = [
          { url: "https://example.com", title: "Example" },
          { title: "No URL" }, // This should be filtered out
        ];
        (browser.history.search as jest.Mock).mockResolvedValue(
          mockHistoryItems
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "history",
          correlationId: "test-correlation-id",
          historyItems: [{ url: "https://example.com", title: "Example" }],
        });
      });
    });

    describe("get-tab-content command", () => {
      it("should get tab content and send it to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-tab-content",
          tabId: 123,
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);

        const mockScriptResult = [
          {
            links: [{ url: "https://example.com/page", text: "Page" }],
            fullText: "Page content",
            isTruncated: false,
            totalLength: 12,
          },
        ];
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue(
          mockScriptResult
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.get).toHaveBeenCalledWith(123);
        expect(browser.permissions.contains).toHaveBeenCalledWith({
          origins: ["https://example.com/*"],
        });
        expect(browser.tabs.executeScript).toHaveBeenCalled();
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "tab-content",
          tabId: 123,
          correlationId: "test-correlation-id",
          isTruncated: false,
          fullText: "Page content",
          links: [{ url: "https://example.com/page", text: "Page" }],
          totalLength: 12,
        });
      });

      it("injects the shared extractPageContent executor with the requested offset", async () => {
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
        });
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { links: [], fullText: "", isTruncated: false, totalLength: 0 },
        ]);

        await messageHandler.handleDecodedMessage({
          cmd: "get-tab-content",
          tabId: 123,
          offset: 25,
          correlationId: "test-correlation-id",
        });

        // The same self-contained function Chrome's content script calls — not
        // a second, hand-maintained copy of the extraction in a code string.
        const call = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1];
        expect(call.code).toBe(
          `(${extractPageContent.toString()})(document, {"offset":25})`
        );
      });

      it("should throw an error if tab URL domain is in deny list", async () => {
        // Arrange
        const configWithDenyList: ExtensionConfig = {
          secret: "test-secret",
          toolSettings: {
            "open-browser-tab": true,
            "close-browser-tabs": true,
            "get-list-of-open-tabs": true,
            "get-recent-browser-history": true,
            "get-tab-web-content": true,
            "reorder-browser-tabs": true,
            "find-highlight-in-browser-tab": true,
          },
          domainDenyList: ["example.com"], // Add example.com to deny list
          ports: [8089],
          auditLog: [],
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: configWithDenyList,
        });

        const request: ServerMessageRequest = {
          cmd: "get-tab-content",
          tabId: 123,
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("Domain in tab URL is in the deny list");
        expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      });

      it("should throw an error if permissions are denied", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-tab-content",
          tabId: 123,
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(false);

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow();
        expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      });
    });

    describe("reorder-tabs command", () => {
      it("should reorder tabs and send confirmation to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "reorder-tabs",
          tabOrder: [123, 456, 789],
          correlationId: "test-correlation-id",
        };

        (browser.tabs.move as jest.Mock).mockResolvedValue(undefined);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.move).toHaveBeenCalledTimes(3);
        expect(browser.tabs.move).toHaveBeenNthCalledWith(1, 123, { index: 0 });
        expect(browser.tabs.move).toHaveBeenNthCalledWith(2, 456, { index: 1 });
        expect(browser.tabs.move).toHaveBeenNthCalledWith(3, 789, { index: 2 });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "tabs-reordered",
          correlationId: "test-correlation-id",
          tabOrder: [123, 456, 789],
        });
      });
    });

    describe("find-highlight command", () => {
      it("should find and highlight text in a tab", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "find-highlight",
          tabId: 123,
          queryPhrase: "test",
          correlationId: "test-correlation-id",
        };

        const mockFindResults = { count: 5 };
        (browser.find.find as jest.Mock).mockResolvedValue(mockFindResults);
        (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.find.find).toHaveBeenCalledWith("test", {
          tabId: 123,
          caseSensitive: true,
        });
        expect(browser.tabs.update).toHaveBeenCalledWith(123, { active: true });
        expect(browser.find.highlightResults).toHaveBeenCalledWith({
          tabId: 123,
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "find-highlight-result",
          correlationId: "test-correlation-id",
          noOfResults: 5,
        });
      });

      it("should not highlight or activate tab if no results found", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "find-highlight",
          tabId: 123,
          queryPhrase: "test",
          correlationId: "test-correlation-id",
        };

        const mockFindResults = { count: 0 };
        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.find.find as jest.Mock).mockResolvedValue(mockFindResults);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.update).not.toHaveBeenCalled();
        expect(browser.find.highlightResults).not.toHaveBeenCalled();
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "find-highlight-result",
          correlationId: "test-correlation-id",
          noOfResults: 0,
        });
      });

      it("should throw an error if permissions are denied", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "find-highlight",
          tabId: 123,
          queryPhrase: "test",
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(false);

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow();
        expect(browser.find.find).not.toHaveBeenCalled();
      });
    });
  });

  describe("take-snapshot command", () => {
    it("takes a snapshot and sends it to the server when automation mode is enabled", async () => {
      // Arrange — automation mode must be enabled for this gated command.
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          ports: [8089],
          domainDenyList: [],
          auditLog: [],
          automationMode: true,
        },
      });

      const request: ServerMessageRequest = {
        cmd: "take-snapshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      const mockTab = { id: 123, url: "https://example.com" };
      (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { tree: 'button "X" [uid=e1]', isTruncated: false },
      ]);

      // Act
      await messageHandler.handleDecodedMessage(request);

      // Assert
      expect(browser.tabs.get).toHaveBeenCalledWith(123);
      expect(browser.tabs.executeScript).toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "snapshot",
        correlationId: "test-correlation-id",
        tabId: 123,
        snapshot: 'button "X" [uid=e1]',
        isTruncated: false,
      });
    });

    it("throws if the tab URL domain is in the deny list", async () => {
      // Arrange
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          ports: [8089],
          domainDenyList: ["example.com"],
          auditLog: [],
          automationMode: true,
        },
      });

      const request: ServerMessageRequest = {
        cmd: "take-snapshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      const mockTab = { id: 123, url: "https://example.com" };
      (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);

      // Act & Assert
      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("activateTab:true activates the target then restores the previous tab", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          ports: [8089],
          domainDenyList: [],
          auditLog: [],
          automationMode: true,
        },
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 99 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { tree: 'button "X" [uid=e1]', isTruncated: false },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "take-snapshot",
        tabId: 123,
        activateTab: true,
        correlationId: "s1",
      } as ServerMessageRequest);

      expect(browser.tabs.update).toHaveBeenNthCalledWith(1, 123, {
        active: true,
      });
      expect(browser.tabs.update).toHaveBeenNthCalledWith(2, 99, {
        active: true,
      });
      expect(browser.tabs.executeScript).toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
        expect.objectContaining({ resource: "snapshot", tabId: 123 })
      );
    });

    it("wait-for-text with activateTab:true foregrounds the tab, then restores it", async () => {
      // Regression: wait-for-text had no activateTab field at all, so a frozen
      // BACKGROUND tab could never be un-frozen — and because this command
      // polls for a CHANGE (not a current-state read), a frozen tab can never
      // produce the awaited text, so the call burned its whole deadline and
      // reported "did not appear" on a page that was actually fine.
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          ports: [8089],
          domainDenyList: [],
          auditLog: [],
          automationMode: true,
        },
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 99 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      // The isolated-world probe returns the matched needle (or null).
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue(["Hello"]);

      await messageHandler.handleDecodedMessage({
        cmd: "wait-for-text",
        tabId: 123,
        text: "Hello",
        activateTab: true,
        correlationId: "w1",
      } as ServerMessageRequest);

      expect(browser.tabs.update).toHaveBeenNthCalledWith(1, 123, {
        active: true,
      });
      expect(browser.tabs.update).toHaveBeenNthCalledWith(2, 99, {
        active: true,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
        expect.objectContaining({
          resource: "wait-for-text-result",
          found: true,
        })
      );
    });

    it("without activateTab, tab activation is untouched", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          ports: [8089],
          domainDenyList: [],
          auditLog: [],
          automationMode: true,
        },
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { tree: 'button "X" [uid=e1]', isTruncated: false },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "take-snapshot",
        tabId: 123,
        correlationId: "s2",
      } as ServerMessageRequest);

      expect(browser.tabs.update).not.toHaveBeenCalled();
    });
  });

  describe("take-snapshot waits for a tab that is still loading", () => {
    const TAB_URL = "https://app.example.test/";
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    // One reply of the injected buildSnapshot, fake data only.
    const reply = (total: number, readyState: string, bodyChildren: number) => ({
      tree: total ? 'button "Go" [uid=e1]' : "",
      isTruncated: false,
      total,
      hasMore: false,
      docState: { readyState, url: TAB_URL, bodyChildren },
    });
    const exec = () => browser.tabs.executeScript as jest.Mock;
    const sent = () =>
      mockClient.sendResourceToServer.mock.calls
        .map((c: any[]) => c[0])
        .filter((m: any) => m.resource === "snapshot");

    // tabs.get as the tab looks at each point: `pre` for every lookup before the
    // first read (the handler's own gates), then `post` in order, one per lookup
    // the settle loop makes (the last repeats; an Error rejects, as a closed tab).
    const mockTabs = (pre: any, ...post: any[]) => {
      let i = 0;
      (browser.tabs.get as jest.Mock).mockImplementation(async () => {
        if (exec().mock.calls.length === 0) return pre;
        const t = post[Math.min(i++, post.length - 1)];
        if (t instanceof Error) throw t;
        return t;
      });
    };
    const loadingTab = { id: 123, url: TAB_URL, status: "loading" };
    const completeTab = { id: 123, url: TAB_URL, status: "complete" };

    const start = (id = "w1") => {
      const done = messageHandler.handleDecodedMessage({
        cmd: "take-snapshot",
        tabId: 123,
        correlationId: id,
      } as ServerMessageRequest);
      done.catch(() => {});
      return done;
    };

    beforeEach(() => {
      jest.useFakeTimers();
      (browser.storage.local.get as jest.Mock).mockResolvedValue({ config: automationConfig });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.get as jest.Mock).mockReset();
      (browser.tabs.get as jest.Mock).mockResolvedValue(loadingTab);
      exec().mockReset();
    });
    afterEach(() => {
      jest.useRealTimers();
      // Leave nothing behind for the describes that follow.
      (browser.tabs.get as jest.Mock).mockReset();
      exec().mockReset();
    });

    it("loading tab that fills in after two re-reads: waits 2 x 300 ms and reports it", async () => {
      exec()
        .mockResolvedValueOnce([reply(0, "loading", 1)])
        .mockResolvedValueOnce([reply(0, "loading", 1)])
        .mockResolvedValueOnce([reply(4, "complete", 9)]);
      mockTabs(loadingTab, loadingTab, loadingTab, completeTab);

      const done = start();
      await jest.advanceTimersByTimeAsync(SNAPSHOT_SETTLE_POLL_MS - 1);
      expect(sent()).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(sent()).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(SNAPSHOT_SETTLE_POLL_MS);
      await done;

      expect(exec()).toHaveBeenCalledTimes(3);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toMatchObject({
        resource: "snapshot",
        correlationId: "w1",
        tabId: 123,
        total: 4,
        waitedMs: 600,
        tabStatus: "complete",
      });
      expect(jest.getTimerCount()).toBe(0);
    });

    it("loading tab that stays empty: stops at SNAPSHOT_SETTLE_LOADING_MS and says how long it waited", async () => {
      exec().mockResolvedValue([reply(0, "loading", 1)]);
      const done = start("w2");
      await jest.advanceTimersByTimeAsync(SNAPSHOT_SETTLE_LOADING_MS - 1);
      expect(sent()).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      await done;

      expect(sent()[0]).toMatchObject({
        total: 0,
        waitedMs: SNAPSHOT_SETTLE_LOADING_MS,
        tabStatus: "loading",
        docState: { readyState: "loading", url: TAB_URL, bodyChildren: 1 },
      });
      expect(exec()).toHaveBeenCalledTimes(18); // first read + 17 re-reads
      expect(jest.getTimerCount()).toBe(0);
    });

    it("complete but unrendered shell that fills in: waits, then answers with the rendered tree", async () => {
      (browser.tabs.get as jest.Mock).mockResolvedValue(completeTab);
      exec()
        .mockResolvedValueOnce([reply(0, "complete", 1)])
        .mockResolvedValueOnce([reply(0, "complete", 2)])
        .mockResolvedValueOnce([reply(6, "complete", 8)]);
      const done = start("w3");
      await jest.advanceTimersByTimeAsync(2 * SNAPSHOT_SETTLE_POLL_MS);
      await done;
      expect(sent()[0]).toMatchObject({ total: 6, waitedMs: 600, tabStatus: "complete" });
    });

    it("complete shell that never renders: gives up after SNAPSHOT_SETTLE_SHELL_MS, not the loading budget", async () => {
      (browser.tabs.get as jest.Mock).mockResolvedValue(completeTab);
      exec().mockResolvedValue([reply(0, "complete", 1)]);
      const done = start("w4");
      await jest.advanceTimersByTimeAsync(SNAPSHOT_SETTLE_SHELL_MS);
      await done;
      expect(sent()[0]).toMatchObject({ total: 0, waitedMs: SNAPSHOT_SETTLE_SHELL_MS, tabStatus: "complete" });
      expect(exec()).toHaveBeenCalledTimes(6);
    });

    it("a genuinely empty, settled page is NOT waited on: exactly one read, no waitedMs", async () => {
      (browser.tabs.get as jest.Mock).mockResolvedValue(completeTab);
      exec().mockResolvedValue([reply(0, "complete", 12)]);
      await start("w5"); // no timer advance: it must not be sleeping
      expect(exec()).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
      const msg = sent()[0];
      expect(msg).toMatchObject({ total: 0, docState: { readyState: "complete", bodyChildren: 12 } });
      expect("waitedMs" in msg).toBe(false);
      expect("tabStatus" in msg).toBe(false);
    });

    it("a snapshot with elements never waits (and never asks for the tab again)", async () => {
      exec().mockResolvedValue([reply(3, "loading", 5)]);
      await start("w6");
      expect(exec()).toHaveBeenCalledTimes(1);
      const gets = (browser.tabs.get as jest.Mock).mock.invocationCallOrder;
      expect(Math.max(...gets)).toBeLessThan(exec().mock.invocationCallOrder[0]);
      expect("waitedMs" in sent()[0]).toBe(false);
    });

    it("a reply with no total or docState never waits", async () => {
      exec().mockResolvedValue([{ tree: "", isTruncated: false }]);
      await start("w7");
      expect(exec()).toHaveBeenCalledTimes(1);
      expect(sent()[0]).toEqual({
        resource: "snapshot",
        correlationId: "w7",
        tabId: 123,
        snapshot: "",
        isTruncated: false,
      });
    });

    it("a re-read that fails mid-navigation (executeScript rejects) is retried within the budget", async () => {
      exec()
        .mockResolvedValueOnce([reply(0, "loading", 0)])
        .mockRejectedValueOnce(new Error("Missing host permission for the tab"))
        .mockResolvedValueOnce([reply(2, "complete", 6)]);
      const done = start("w8");
      await jest.advanceTimersByTimeAsync(2 * SNAPSHOT_SETTLE_POLL_MS);
      await done;
      expect(sent()[0]).toMatchObject({ total: 2, waitedMs: 600 });
    });

    it("an empty executeScript reply during the wait counts as a failed read and is retried", async () => {
      exec()
        .mockResolvedValueOnce([reply(0, "loading", 0)])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([reply(2, "complete", 6)]);
      const done = start("w8b");
      await jest.advanceTimersByTimeAsync(2 * SNAPSHOT_SETTLE_POLL_MS);
      await done;
      expect(sent()[0]).toMatchObject({ total: 2, waitedMs: 600 });
    });

    it("keeps failing until the budget is spent, then rethrows the last error", async () => {
      exec()
        .mockResolvedValueOnce([reply(0, "loading", 0)])
        .mockRejectedValue(new Error("fake navigation failure"));
      const done = start("w9");
      const outcome = expect(done).rejects.toThrow("fake navigation failure");
      await jest.advanceTimersByTimeAsync(SNAPSHOT_SETTLE_LOADING_MS);
      await outcome;
      expect(sent()).toHaveLength(0);
    });

    it("a FIRST read that fails still fails at once, as before", async () => {
      exec().mockRejectedValue(new Error("fake navigation failure"));
      await expect(start("w10")).rejects.toThrow("fake navigation failure");
      expect(exec()).toHaveBeenCalledTimes(1);
    });

    it("an empty executeScript reply on the first read is a clear error, not a destructure TypeError", async () => {
      for (const empty of [[], [null], [undefined], undefined]) {
        exec().mockReset();
        exec().mockResolvedValue(empty);
        const err = await start("w10b").then(
          () => null,
          (e: Error) => e
        );
        expect(err).toBeInstanceOf(Error);
        expect(err!.message).toMatch(/returned no snapshot/);
        expect(err!.message).not.toMatch(/destructure|Cannot read/);
        expect(sent()).toHaveLength(0);
      }
    });

    it("a tab closed during the wait ends it with the browser's error", async () => {
      exec().mockResolvedValue([reply(0, "loading", 0)]);
      mockTabs(loadingTab, loadingTab, new Error("Invalid tab ID: 123"));
      const done = start("w11");
      const outcome = expect(done).rejects.toThrow("Invalid tab ID: 123");
      await jest.advanceTimersByTimeAsync(SNAPSHOT_SETTLE_POLL_MS);
      await outcome;
      expect(exec()).toHaveBeenCalledTimes(1);
    });

    it("re-checks the deny list on the tab's CURRENT url (a new tab has none when the gate first runs)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["denied.example.test"] },
      });
      exec().mockResolvedValue([reply(0, "loading", 0)]);
      mockTabs(
        { id: 123, url: "", status: "loading" },
        { id: 123, url: "", status: "loading" },
        { id: 123, url: "https://denied.example.test/page", status: "loading" }
      );
      const done = start("w13");
      const outcome = expect(done).rejects.toThrow("Domain in tab URL is in the deny list");
      await jest.advanceTimersByTimeAsync(SNAPSHOT_SETTLE_POLL_MS);
      await outcome;
      expect(exec()).toHaveBeenCalledTimes(1);
      expect(sent()).toHaveLength(0);
    });
  });

  describe("input action commands", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
      inputRealismMode: "off",
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("click-element replies action-result ok:true when the injected action succeeds", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true },
      ]);

      const request: ServerMessageRequest = {
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.executeScript).toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
        error: undefined,
      });
    });

    it("click-element forwards the injected dispatchedTo on the action-result", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, dispatchedTo: { tag: "button", name: "Draft macOS Submission (1)" } },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e2",
        correlationId: "dispatched-to",
      } as ServerMessageRequest);

      const call = (mockClient.sendResourceToServer as jest.Mock).mock.calls.find(
        (c: any[]) => c[0].correlationId === "dispatched-to"
      );
      expect(call[0].dispatchedTo).toEqual({ tag: "button", name: "Draft macOS Submission (1)" });
    });

    it("click-element leaves dispatchedTo off the frame entirely when it is not set", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([{ ok: true }]);

      await messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "no-dispatched-to",
      } as ServerMessageRequest);

      const call = (mockClient.sendResourceToServer as jest.Mock).mock.calls.find(
        (c: any[]) => c[0].correlationId === "no-dispatched-to"
      );
      expect(call[0].ok).toBe(true);
      expect("dispatchedTo" in call[0]).toBe(false);
    });

    it("click-element replies action-result ok:false with the error when the uid is not found", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        {
          ok: false,
          error:
            "Element uid 'e9' not found — take a fresh snapshot (uids are reassigned each snapshot).",
        },
      ]);

      const request: ServerMessageRequest = {
        cmd: "click-element",
        tabId: 123,
        uid: "e9",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: false,
        error:
          "Element uid 'e9' not found — take a fresh snapshot (uids are reassigned each snapshot).",
      });
    });

    it("engine:cdp on a uid tool replies ok:false naming Chrome/Edge (no debugger on Firefox) and never injects", async () => {
      await messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        engine: "cdp",
        correlationId: "ff-cdp",
      } as ServerMessageRequest);

      // Rejected before any page injection on Firefox.
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "ff-cdp",
        ok: false,
        error: expect.stringMatching(/Chrome\/Edge/),
      });
    });

    it("fill-element passes the value through to the injected action and replies ok:true", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true },
      ]);

      const request: ServerMessageRequest = {
        cmd: "fill-element",
        tabId: 123,
        uid: "e2",
        value: "hello",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      // The injected code must carry the fill action + value.
      const call = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1];
      expect(call.code).toContain('"action":"fill"');
      expect(call.code).toContain('"value":"hello"');
      // No commit asked for, none sent: the args JSON ends at the value.
      expect(call.code).toContain('"value":"hello"})');
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
        error: undefined,
      });
    });

    it("fill-element, fill-form and type-text pass commit through to the injected action", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([{ ok: true }]);

      await messageHandler.handleDecodedMessage({
        cmd: "fill-element",
        tabId: 123,
        uid: "e2",
        value: "a@b.co",
        commit: true,
        correlationId: "c1",
      } as ServerMessageRequest);
      await messageHandler.handleDecodedMessage({
        cmd: "fill-form",
        tabId: 123,
        fields: [{ uid: "e2", value: "a@b.co" }],
        commit: true,
        correlationId: "c2",
      } as ServerMessageRequest);
      await messageHandler.handleDecodedMessage({
        cmd: "type-text",
        tabId: 123,
        text: "a@b.co",
        commit: true,
        correlationId: "c3",
      } as ServerMessageRequest);

      const codes = (browser.tabs.executeScript as jest.Mock).mock.calls.map(
        (c: any[]) => c[1].code as string
      );
      expect(codes[0]).toContain('"action":"fill","uid":"e2","value":"a@b.co","commit":true');
      expect(codes[1]).toContain('"action":"fill-form"');
      expect(codes[1]).toContain('"commit":true');
      expect(codes[2]).toContain('"action":"type","text":"a@b.co"');
      expect(codes[2]).toContain('"commit":true');
    });

    it("click-element reports disabled:true when the injected click hit a disabled control", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, disabled: true },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e3",
        correlationId: "cd",
      } as ServerMessageRequest);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "cd",
        ok: true,
        error: undefined,
        disabled: true,
      });
    });

    it("throws if the tab URL domain is in the deny list (no script injected)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });

      const request: ServerMessageRequest = {
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("blocks input actions when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
    });
  });

  describe("evaluate-script world (Task 1)", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 3,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("world:isolated compiles the source in the isolated world (no page-world <script>) and returns the value", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, value: "TITLE" },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "evaluate-script",
        tabId: 3,
        function: "() => document.title",
        world: "isolated",
        correlationId: "ei",
      } as ServerMessageRequest);

      // Exactly one executeScript (the compiled isolated eval) — NO inject+poll.
      expect((browser.tabs.executeScript as jest.Mock).mock.calls.length).toBe(1);
      const code = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1].code;
      expect(code).toContain("() => document.title");
      expect(code).not.toContain("createElement('script')");
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "eval-result",
        correlationId: "ei",
        ok: true,
        value: "TITLE",
        error: undefined,
      });
    });
  });

  describe("evaluate-script world:auto + engine:cdp (Task A7)", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 3,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    afterEach(() => {
      // The world:auto test installs a code-inspecting mockImplementation; reset
      // it so it never leaks a base implementation into later suites.
      (browser.tabs.executeScript as jest.Mock).mockReset();
    });

    it("world:auto falls back to the isolated world when the main world is CSP-blocked", async () => {
      // Route executeScript by the injected code: the injector appends a
      // <script>; the pollers read an attribute (return null so the started
      // marker never appears → the probe declares the page CSP-blocked); the
      // isolated fallback eval (buildIsolatedEvalCode) returns the value.
      (browser.tabs.executeScript as jest.Mock).mockImplementation(
        async (_tabId: number, details: { code: string }) => {
          const code = details.code;
          if (code.includes("createElement('script')")) return [true]; // injector
          if (code.includes("getAttribute")) return [null]; // started/result poll → marker absent
          return [{ ok: true, value: "ISO" }]; // isolated-world fallback eval
        }
      );

      // The started marker never appears, so runInPageWorld's CSP probe would
      // otherwise spin against the real ~1s CSP_PROBE_MS wall-clock. Advance a
      // fake Date.now() by more than CSP_PROBE_MS on every call so the probe's
      // first deadline check trips immediately (its sleep is never reached) —
      // same fast-clock trick as page-world.test.ts. This does NOT change what
      // the test asserts, only how long it spends spinning.
      let nowValue = 1_000_000;
      const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => {
        nowValue += 10_000;
        return nowValue;
      });
      try {
        await messageHandler.handleDecodedMessage({
          cmd: "evaluate-script",
          tabId: 3,
          function: "() => document.title",
          world: "auto",
          correlationId: "eauto",
        } as ServerMessageRequest);

        // The main world was CSP-blocked (started marker never appeared) and the
        // eval succeeded via the CSP-immune isolated fallback.
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "eval-result",
          correlationId: "eauto",
          ok: true,
          value: "ISO",
          error: undefined,
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    describe("CSP-blocked main world: the wording matches what really happens", () => {
      // Route executeScript like the world:auto test above: the injector and the
      // pollers see no started marker (the page CSP blocked the <script>), and
      // anything else is the isolated-world eval.
      const routeCspBlocked = () =>
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          async (_tabId: number, details: { code: string }) => {
            const code = details.code;
            if (code.includes("createElement('script')")) return [true];
            if (code.includes("getAttribute")) return [null];
            return [{ ok: true, value: "ISO" }];
          }
        );
      const isIsolatedEval = (c: any[]) =>
        typeof c[1]?.code === "string" &&
        !c[1].code.includes("createElement('script')") &&
        !c[1].code.includes("getAttribute");
      let nowSpy: jest.SpyInstance;
      beforeEach(() => {
        // Skip the ~1 s wall-clock CSP probe (see the world:auto test above).
        let nowValue = 1_000_000;
        nowSpy = jest.spyOn(Date, "now").mockImplementation(() => (nowValue += 10_000));
      });
      afterEach(() => nowSpy.mockRestore());

      const lastEval = (id: string): any =>
        mockClient.sendResourceToServer.mock.calls.find((c: any[]) => c[0].correlationId === id)![0];

      it('explicit world:"main" does NOT retry, and the text no longer claims it does', async () => {
        routeCspBlocked();
        await messageHandler.handleDecodedMessage({
          cmd: "evaluate-script",
          tabId: 3,
          function: "() => document.title",
          world: "main",
          correlationId: "emain",
        } as ServerMessageRequest);

        // No isolated-world eval was run.
        expect((browser.tabs.executeScript as jest.Mock).mock.calls.some(isIsolatedEval)).toBe(false);
        const r = lastEval("emain");
        expect(r.ok).toBe(false);
        expect(r.error).not.toMatch(/Retrying/i);
        expect(r.error).toContain("CSP");
        expect(r.error).toContain('world:"main" does not retry');
        expect(r.error).toContain('world:"isolated"');
        expect(r.error).toContain('world:"auto"');
        // Firefox has no debugger: the Chrome-only escape is not offered.
        expect(r.error).not.toContain("engine:");
        expect(r.error).not.toContain("debugger");
      });

      it("world:auto and an omitted world DO retry in the isolated world, and report its value", async () => {
        for (const [id, extra] of [
          ["eauto2", { world: "auto" }],
          ["eomit", {}],
        ] as const) {
          (browser.tabs.executeScript as jest.Mock).mockReset();
          routeCspBlocked();
          await messageHandler.handleDecodedMessage({
            cmd: "evaluate-script",
            tabId: 3,
            function: "() => document.title",
            correlationId: id,
            ...extra,
          } as ServerMessageRequest);
          expect((browser.tabs.executeScript as jest.Mock).mock.calls.some(isIsolatedEval)).toBe(true);
          expect(lastEval(id)).toMatchObject({ ok: true, value: "ISO" });
        }
      });
    });

    it("engine:cdp replies ok:false naming Chrome/Edge (no debugger on Firefox) and never injects", async () => {
      await messageHandler.handleDecodedMessage({
        cmd: "evaluate-script",
        tabId: 3,
        function: "() => document.title",
        engine: "cdp",
        correlationId: "ecdp",
      } as ServerMessageRequest);

      // engine:"cdp" is rejected before any page injection on Firefox.
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "eval-result",
        correlationId: "ecdp",
        ok: false,
        error: expect.stringMatching(/Chrome\/Edge/),
      });
    });
  });

  describe("nav-race wiring (Task B4)", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
      inputRealismMode: "off",
    };

    beforeEach(() => {
      navUpdatedListeners.length = 0;
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("click-element reports navigated:true when the tab starts loading before the ack returns", async () => {
      // Simulate a navigating click: the content-script dispatch (executeScript)
      // never resolves because the page tore down before its ack could return.
      // The background onUpdated(status:"loading") fires first, so the race
      // resolves success with navigated:true instead of hanging.
      (browser.tabs.executeScript as jest.Mock).mockReturnValue(
        new Promise(() => {})
      );

      const p = messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "navclick",
      } as ServerMessageRequest);

      // Let the handler reach the dispatch and register its onUpdated listener,
      // then simulate the tab navigating.
      await flushToListener();
      fireTabUpdated(123, "loading");
      await p;

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "navclick",
        ok: true,
        error: undefined,
        navigated: true,
      });
    });
  });

  describe("input realism — synthetic mode", () => {
    it("routes a click through the humanized path (multiple executeScript calls) and replies ok", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          domainDenyList: [],
          ports: [8089],
          automationMode: true,
          inputRealismMode: "synthetic",
        },
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      // readTargetInfo (a rect) + mouse moves + instant click all read [0].
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, x: 0, y: 0, width: 20, height: 10, dpr: 1 },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "c1",
      } as ServerMessageRequest);

      expect((browser.tabs.executeScript as jest.Mock).mock.calls.length).toBeGreaterThan(1);
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "c1",
        ok: true,
        error: undefined,
      });
    });
  });

  describe("input realism — native mode", () => {
    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          domainDenyList: [],
          ports: [8089],
          automationMode: true,
          inputRealismMode: "native",
        },
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      // Every injected read goes through executeScript and reads results[0]. The
      // native rect reader needs screenX/screenY; the synthetic rect reader (used
      // on fallback) needs x/y; the instant/type steps return {ok}. Provide all
      // keys so whichever path runs gets a well-formed result.
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, x: 0, y: 0, screenX: 0, screenY: 0, width: 20, height: 10, dpr: 1 },
      ]);
    });

    afterEach(() => {
      delete (global as any).__mockSendGesture;
    });

    it("native success sends a move-click gesture and replies ok:true", async () => {
      const sendGesture = jest.fn().mockResolvedValue({ id: "x", ok: true });
      (global as any).__mockSendGesture = sendGesture;

      await messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "c-native-ok",
      } as ServerMessageRequest);

      // The native client was asked to perform a move-click gesture.
      expect(sendGesture).toHaveBeenCalledTimes(1);
      const gesture = sendGesture.mock.calls[0][0];
      expect(gesture.kind).toBe("move-click");
      expect(Array.isArray(gesture.waypoints)).toBe(true);
      expect(gesture.waypoints.length).toBeGreaterThan(0);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "c-native-ok",
        ok: true,
        error: undefined,
      });
    });

    it("native failure falls back to the synthetic path and still replies ok:true", async () => {
      const sendGesture = jest.fn().mockResolvedValue({ id: "x", ok: false });
      (global as any).__mockSendGesture = sendGesture;

      await messageHandler.handleDecodedMessage({
        cmd: "click-element",
        tabId: 123,
        uid: "e1",
        correlationId: "c-native-miss",
      } as ServerMessageRequest);

      // Native was attempted, missed...
      expect(sendGesture).toHaveBeenCalledTimes(1);
      // ...and the synthetic executor ran (it injects rect + performInputAction
      // via executeScript, which the native rect read also uses — so a fallback
      // produces strictly MORE executeScript calls than the single rect read).
      expect(
        (browser.tabs.executeScript as jest.Mock).mock.calls.length
      ).toBeGreaterThan(1);
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "c-native-miss",
        ok: true,
        error: undefined,
      });
    });

    it("native-mode input whose synthetic fallback hangs on navigation reports navigated:true", async () => {
      // fill always FALLS BACK to the synthetic content-script dispatch, even in
      // native mode. Simulate a navigating fill: the content-script dispatch
      // (executeScript) never resolves because the page tore down before its ack
      // could return. Because runInputAction now races the native path too, the
      // background onUpdated(status:"loading") wins and reports navigated:true
      // instead of hanging until the broker times out.
      navUpdatedListeners.length = 0;
      (browser.tabs.executeScript as jest.Mock).mockReturnValue(
        new Promise(() => {})
      );

      const p = messageHandler.handleDecodedMessage({
        cmd: "fill-element",
        tabId: 123,
        uid: "e1",
        value: "hi",
        correlationId: "c-native-nav",
      } as ServerMessageRequest);

      // Let the handler reach the (fallback) dispatch and register its onUpdated
      // listener, then simulate the tab navigating.
      await flushToListener();
      fireTabUpdated(123, "loading");
      await p;

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "c-native-nav",
        ok: true,
        error: undefined,
        navigated: true,
      });
    });
  });

  describe("navigate-tab command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    it("loads an https URL in the tab and replies navigated", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      // navigate-tab now settles and reports the ACTUAL final URL read back via
      // tabs.get (the approved accurate-URL behavior change); the mocked tab has
      // settled at the requested URL.
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        status: "complete",
      });
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "navigate-tab",
        tabId: 123,
        url: "https://example.com",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.update).toHaveBeenCalledWith(123, {
        url: "https://example.com",
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "navigated",
        correlationId: "test-correlation-id",
        tabId: 123,
        url: "https://example.com",
      });
    });

    it("allows http for localhost", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "navigate-tab",
        tabId: 123,
        url: "http://localhost:3000/",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.update).toHaveBeenCalledWith(123, {
        url: "http://localhost:3000/",
      });
    });

    it("allows http for the IPv6 loopback [::1]", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "navigate-tab",
        tabId: 123,
        url: "http://[::1]:3000/",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.update).toHaveBeenCalledWith(123, {
        url: "http://[::1]:3000/",
      });
    });

    it("rejects a non-localhost http URL", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });

      const request: ServerMessageRequest = {
        cmd: "navigate-tab",
        tabId: 123,
        url: "http://example.com",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Invalid URL (must be https, or http for localhost)");
      expect(browser.tabs.update).not.toHaveBeenCalled();
    });

    it("throws when the URL domain is in the deny list", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });

      const request: ServerMessageRequest = {
        cmd: "navigate-tab",
        tabId: 123,
        url: "https://example.com",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in user defined deny list");
      expect(browser.tabs.update).not.toHaveBeenCalled();
    });
  });

  describe("navigate-page-history command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
    });

    it("goes back and replies navigated", async () => {
      (browser.tabs.goBack as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "navigate-page-history",
        tabId: 123,
        direction: "back",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.goBack).toHaveBeenCalledWith(123);
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "navigated",
        correlationId: "test-correlation-id",
        tabId: 123,
      });
    });

    it("goes forward and replies navigated", async () => {
      (browser.tabs.goForward as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "navigate-page-history",
        tabId: 123,
        direction: "forward",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.goForward).toHaveBeenCalledWith(123);
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "navigated",
        correlationId: "test-correlation-id",
        tabId: 123,
      });
    });

    it("reloads with bypassCache and replies navigated", async () => {
      (browser.tabs.reload as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "navigate-page-history",
        tabId: 123,
        direction: "reload",
        bypassCache: true,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.reload).toHaveBeenCalledWith(123, {
        bypassCache: true,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "navigated",
        correlationId: "test-correlation-id",
        tabId: 123,
      });
    });

    it("reloads without bypassCache defaulting to false", async () => {
      (browser.tabs.reload as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "navigate-page-history",
        tabId: 123,
        direction: "reload",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.reload).toHaveBeenCalledWith(123, {
        bypassCache: false,
      });
    });
  });

  describe("select-tab command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    it("activates the tab and focuses its window, then replies tab-selected", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 5,
      });
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.windows.update as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "select-tab",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.update).toHaveBeenCalledWith(123, { active: true });
      expect(browser.windows.update).toHaveBeenCalledWith(5, {
        focused: true,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "tab-selected",
        correlationId: "test-correlation-id",
        tabId: 123,
        windowFocused: true,
      });
    });

    it("with focusWindow:false activates the tab but leaves the window (and the keyboard) alone", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 5,
      });
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.windows.update as jest.Mock).mockClear();

      const request: ServerMessageRequest = {
        cmd: "select-tab",
        tabId: 123,
        focusWindow: false,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.update).toHaveBeenCalledWith(123, { active: true });
      expect(browser.windows.update).not.toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "tab-selected",
        correlationId: "test-correlation-id",
        tabId: 123,
        windowFocused: false,
      });
    });
  });

  describe("get-active-tab command", () => {
    it("returns the active tab without requiring automation mode", async () => {
      // Note: no automationMode in config — get-active-tab is intentionally not gated.
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          ports: [8089],
          domainDenyList: [],
          auditLog: [],
        },
      });

      const activeTab = {
        id: 42,
        url: "https://example.com",
        title: "Example",
      };
      (browser.tabs.query as jest.Mock).mockResolvedValue([activeTab]);

      const request: ServerMessageRequest = {
        cmd: "get-active-tab",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.query).toHaveBeenCalledWith({
        active: true,
        currentWindow: true,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "active-tab",
        correlationId: "test-correlation-id",
        tab: activeTab,
      });
    });

    it("replies with null when there is no active tab", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          ports: [8089],
          domainDenyList: [],
          auditLog: [],
        },
      });
      (browser.tabs.query as jest.Mock).mockResolvedValue([]);

      const request: ServerMessageRequest = {
        cmd: "get-active-tab",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "active-tab",
        correlationId: "test-correlation-id",
        tab: null,
      });
    });
  });

  describe("wait-for-text command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    it("replies found:true when the text appears on the page", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([true]);

      const request: ServerMessageRequest = {
        cmd: "wait-for-text",
        tabId: 123,
        text: "Hello",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.executeScript).toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "wait-for-text-result",
        correlationId: "test-correlation-id",
        found: true,
      });
    });

    it("replies found:false when the text never appears before the timeout", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      // The isolated-world probe returns null (not false) when no needle is
      // present — the `!= null` gate treats that as not-found.
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([null]);

      const request: ServerMessageRequest = {
        cmd: "wait-for-text",
        tabId: 123,
        text: "Never",
        timeoutMs: 50,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "wait-for-text-result",
        correlationId: "test-correlation-id",
        found: false,
      });
    });

    it("treats an empty-string needle as found (Chrome parity)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      // indexOf("") is always 0 on a non-empty body, so the probe returns the
      // empty needle "". The old truthiness gate wrongly dropped this; `!= null`
      // now reports it found, matching Chrome's explicit-boolean probe.
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([""]);

      const request: ServerMessageRequest = {
        cmd: "wait-for-text",
        tabId: 123,
        text: "",
        correlationId: "c-empty",
      };

      await messageHandler.handleDecodedMessage(request);

      // Plain-string request → no `matched` key (back-compat).
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "wait-for-text-result",
        correlationId: "c-empty",
        found: true,
      });
    });

    it("accepts an array of strings, OR-matches, and returns which matched", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      // The injected isolated-world probe returns the matched needle (or null).
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue(["World"]);

      const request: ServerMessageRequest = {
        cmd: "wait-for-text",
        tabId: 123,
        text: ["Hello", "World"],
        correlationId: "c-arr",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "wait-for-text-result",
        correlationId: "c-arr",
        found: true,
        matched: "World",
      });
    });

    it("throws when the tab URL domain is in the deny list", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });

      const request: ServerMessageRequest = {
        cmd: "wait-for-text",
        tabId: 123,
        text: "Hello",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("injects the SHADOW-AWARE probe, not body.innerText (regression: shadow-tree needles never matched)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue(["ShadowLabel"]);

      await messageHandler.handleDecodedMessage({
        cmd: "wait-for-text",
        tabId: 123,
        text: "ShadowLabel",
        correlationId: "c-shadow",
      } as ServerMessageRequest);

      const call = (browser.tabs.executeScript as jest.Mock).mock.calls[0];
      const code = call[1].code as string;
      // The stringified pageHasText probe: walks shadow roots (composed tree).
      // (It still reads innerText as its guarded fast path — what must be gone
      // is the OLD inline probe, whose entire body was a substring test over
      // document.body.innerText with no shadow walk at all.)
      expect(code).toContain("pageHasText");
      expect(code).toContain("shadowRootOf");
      expect(code).toContain(JSON.stringify(["ShadowLabel"]));
      expect(code).not.toContain("document.body.innerText");
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "wait-for-text-result",
        correlationId: "c-shadow",
        found: true,
      });
    });
  });

  describe("evaluate-script command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("injects the page-world script, polls the result, and replies eval-result ok:true with the value", async () => {
      // executeScript sequence for the main (auto) world: injector (returns
      // [true]); the started-marker probe poll (returns ["1"] — the inline script
      // ran, not CSP-blocked); then the result poll returning the serialized
      // in-page envelope.
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce(["1"])
        .mockResolvedValueOnce([JSON.stringify({ ok: true, value: "Hello" })]);

      const request: ServerMessageRequest = {
        cmd: "evaluate-script",
        tabId: 123,
        function: "() => document.title",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      // The injector executeScript carries the page-world script (which embeds
      // the evaluated function source). The function source is nested two JSON
      // layers deep (page script inside injector), so assert on the recognizable
      // source rather than a single-encoded literal.
      const injectorCode = (browser.tabs.executeScript as jest.Mock).mock
        .calls[0][1].code;
      expect(injectorCode).toContain("createElement('script')");
      expect(injectorCode).toContain("() => document.title");

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "eval-result",
        correlationId: "test-correlation-id",
        ok: true,
        value: "Hello",
        error: undefined,
      });
    });

    it("replies eval-result ok:false with the error when the page script throws", async () => {
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce(["1"])
        .mockResolvedValueOnce([
          JSON.stringify({ ok: false, error: "ReferenceError: x is not defined" }),
        ]);

      const request: ServerMessageRequest = {
        cmd: "evaluate-script",
        tabId: 123,
        function: "() => x",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "eval-result",
        correlationId: "test-correlation-id",
        ok: false,
        value: undefined,
        error: "ReferenceError: x is not defined",
      });
    });

    it("forwards args by embedding them in the injected page script", async () => {
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce(["1"])
        .mockResolvedValueOnce([JSON.stringify({ ok: true, value: 7 })]);

      const request: ServerMessageRequest = {
        cmd: "evaluate-script",
        tabId: 123,
        function: "(a, b) => a + b",
        args: [3, 4],
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      const injectorCode = (browser.tabs.executeScript as jest.Mock).mock
        .calls[0][1].code;
      expect(injectorCode).toContain(JSON.stringify([3, 4]));
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "eval-result",
        correlationId: "test-correlation-id",
        ok: true,
        value: 7,
        error: undefined,
      });
    });

    it("throws if the tab URL domain is in the deny list (no script injected)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });

      const request: ServerMessageRequest = {
        cmd: "evaluate-script",
        tabId: 123,
        function: "() => 1",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "evaluate-script",
        tabId: 123,
        function: "() => 1",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
    });
  });

  describe("take-screenshot command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    // Viewport mode is the only fully-testable path in jsdom: it never touches a
    // canvas. captureVisibleTab returns a data URL, which the handler activates
    // the tab for, strips the prefix from, and forwards as a screenshot message.
    // (full-page stitch and element crop draw onto a <canvas>, which jsdom has no
    // renderer for, so they are exercised only in a real browser.)
    it("captures the viewport (png), activating the tab first, and replies screenshot", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      // The target tab is already the active tab, so no restore should occur.
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 123 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.captureVisibleTab as jest.Mock).mockResolvedValue(
        "data:image/png;base64,AAAA"
      );

      const request: ServerMessageRequest = {
        cmd: "take-screenshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      // The active tab is the only one captureVisibleTab can grab, so the tab
      // must be activated before the capture.
      expect(browser.tabs.update).toHaveBeenCalledWith(123, { active: true });
      // Target was already active, so it is the only tabs.update call (no restore).
      expect(browser.tabs.update).toHaveBeenCalledTimes(1);
      expect(browser.tabs.captureVisibleTab).toHaveBeenCalledWith(7, {
        format: "png",
        quality: 90,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "screenshot",
        correlationId: "test-correlation-id",
        mimeType: "image/png",
        base64: "AAAA",
      });
    });

    it("retries a transient readback failure on the viewport path and still replies (Task C2)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 123 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      // The default viewport path now routes through captureWindowWithRetry: the
      // first capture rejects (transient post-activation GPU readback failure),
      // the backed-off retry succeeds.
      (browser.tabs.captureVisibleTab as jest.Mock)
        .mockRejectedValueOnce(new Error("image readback failed"))
        .mockResolvedValue("data:image/png;base64,GOOD");

      await messageHandler.handleDecodedMessage({
        cmd: "take-screenshot",
        tabId: 123,
        correlationId: "vp-retry",
      } as ServerMessageRequest);

      // Two capture attempts: the transient failure then the success.
      expect(
        (browser.tabs.captureVisibleTab as jest.Mock).mock.calls.length
      ).toBe(2);
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "screenshot",
        correlationId: "vp-retry",
        mimeType: "image/png",
        base64: "GOOD",
      });
    });

    it("retries the transient 'dragging a tab' activation failure and still captures (Fix C)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      // Already active → no restore, so update() calls are purely activation.
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 123 }]);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.captureVisibleTab as jest.Mock).mockResolvedValue(
        "data:image/png;base64,GOOD"
      );
      let n = 0;
      (browser.tabs.update as jest.Mock).mockImplementation(() => {
        n++;
        if (n === 1) {
          return Promise.reject(
            new Error(
              "Tabs cannot be edited right now (user may be dragging a tab)."
            )
          );
        }
        return Promise.resolve(undefined);
      });

      await messageHandler.handleDecodedMessage({
        cmd: "take-screenshot",
        tabId: 123,
        correlationId: "drag-ff",
      } as ServerMessageRequest);

      expect(browser.tabs.update).toHaveBeenCalledTimes(2);
      expect(browser.tabs.update).toHaveBeenNthCalledWith(2, 123, {
        active: true,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "screenshot",
        correlationId: "drag-ff",
        mimeType: "image/png",
        base64: "GOOD",
      });
    });

    it("captures the viewport as jpeg when format is jpeg", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 123 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.captureVisibleTab as jest.Mock).mockResolvedValue(
        "data:image/jpeg;base64,/9j/4AAQ"
      );

      const request: ServerMessageRequest = {
        cmd: "take-screenshot",
        tabId: 123,
        format: "jpeg",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.captureVisibleTab).toHaveBeenCalledWith(7, {
        format: "jpeg",
        quality: 90,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "screenshot",
        correlationId: "test-correlation-id",
        mimeType: "image/jpeg",
        base64: "/9j/4AAQ",
      });
    });

    it("re-activates the previously-active tab when it differs from the target", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      // A different tab (id 99) is the user's foreground tab.
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 99 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.captureVisibleTab as jest.Mock).mockResolvedValue(
        "data:image/png;base64,AAAA"
      );

      const request: ServerMessageRequest = {
        cmd: "take-screenshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      // Target activated for the capture, then the prior tab restored afterwards.
      expect(browser.tabs.update).toHaveBeenNthCalledWith(1, 123, {
        active: true,
      });
      expect(browser.tabs.update).toHaveBeenNthCalledWith(2, 99, {
        active: true,
      });
      // The reply still goes out unchanged.
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "screenshot",
        correlationId: "test-correlation-id",
        mimeType: "image/png",
        base64: "AAAA",
      });
    });

    it("restores the previously-active tab even when the capture throws", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 99 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      // The capture itself fails.
      (browser.tabs.captureVisibleTab as jest.Mock).mockRejectedValue(
        new Error("capture failed")
      );

      const request: ServerMessageRequest = {
        cmd: "take-screenshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("capture failed");

      // Even on failure, the user's foreground tab is restored.
      expect(browser.tabs.update).toHaveBeenNthCalledWith(1, 123, {
        active: true,
      });
      expect(browser.tabs.update).toHaveBeenNthCalledWith(2, 99, {
        active: true,
      });
    });

    it("throws when the tab URL domain is in the deny list (no capture)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 7,
      });

      const request: ServerMessageRequest = {
        cmd: "take-screenshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.captureVisibleTab).not.toHaveBeenCalled();
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "take-screenshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
      expect(browser.tabs.captureVisibleTab).not.toHaveBeenCalled();
    });
  });

  describe("screenshot fullPage hardening (Task 7)", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };
    // We drive the stitch-failure fallback by mocking stitchFullPage to throw,
    // rather than letting the REAL stitch reach jsdom's unimplemented
    // HTMLCanvasElement.prototype.getContext (which prints a "Not implemented"
    // line to stderr). Scoped + restored so it can't leak into other blocks.
    let stitchSpy: jest.SpyInstance | undefined;
    afterEach(() => {
      stitchSpy?.mockRestore();
      stitchSpy = undefined;
    });
    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 3,
        url: "https://example.com",
        windowId: 1,
      });
      (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 3 }]);
      (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        {
          scrollWidth: 100,
          scrollHeight: 100,
          clientWidth: 100,
          clientHeight: 100,
          dpr: 1,
          originalScrollY: 0,
        },
      ]);
    });

    it("falls back to a single viewport capture (with a warning) when stitching fails", async () => {
      // Tiles capture fine; a thrown stitch -> fallback (mocked so the real
      // jsdom canvas path never runs and pollutes stderr).
      stitchSpy = jest
        .spyOn(screenshotScript, "stitchFullPage")
        .mockImplementation(() => {
          throw new Error("stitch failed");
        });
      (browser.tabs.captureVisibleTab as jest.Mock).mockResolvedValue(
        "data:image/png;base64,GOOD"
      );
      await messageHandler.handleDecodedMessage({
        cmd: "take-screenshot",
        tabId: 3,
        fullPage: true,
        correlationId: "fp",
      } as ServerMessageRequest);
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
        expect.objectContaining({
          resource: "screenshot",
          correlationId: "fp",
          base64: "GOOD",
          warning:
            "Full-page stitch failed; returning a single viewport capture instead.",
        })
      );
    });

    it("retries an empty tile readback then succeeds", async () => {
      // Stitch throws (mocked, so no jsdom canvas stderr) -> viewport fallback.
      stitchSpy = jest
        .spyOn(screenshotScript, "stitchFullPage")
        .mockImplementation(() => {
          throw new Error("stitch failed");
        });
      (browser.tabs.captureVisibleTab as jest.Mock)
        .mockResolvedValueOnce("") // tile attempt 1: empty -> retry
        .mockResolvedValue("data:image/png;base64,GOOD"); // attempt 2+ and fallback
      await messageHandler.handleDecodedMessage({
        cmd: "take-screenshot",
        tabId: 3,
        fullPage: true,
        correlationId: "rt",
      } as ServerMessageRequest);
      expect(
        (browser.tabs.captureVisibleTab as jest.Mock).mock.calls.length
      ).toBeGreaterThan(1);
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
        expect.objectContaining({
          resource: "screenshot",
          correlationId: "rt",
          base64: "GOOD",
        })
      );
    });

    it("throws 'image readback failed' when every capture is empty (retries + fallback exhausted)", async () => {
      (browser.tabs.captureVisibleTab as jest.Mock).mockResolvedValue("");
      await expect(
        messageHandler.handleDecodedMessage({
          cmd: "take-screenshot",
          tabId: 3,
          fullPage: true,
          correlationId: "err",
        } as ServerMessageRequest)
      ).rejects.toThrow("image readback failed");
    });
  });

  describe("upload-file command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("runs the isolated-world upload function (no page <script>) and replies action-result ok:true", async () => {
      // upload-file runs `performFileUpload` directly in the isolated
      // content-script world via a single executeScript call (no page-world
      // <script> injection, so a strict page CSP can't block it) and reads the
      // {ok,error} envelope from results[0]. The real File/DataTransfer assignment
      // is browser-only (jsdom is incomplete), so it is mocked here and exercised
      // directly in upload-script.test.ts.
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([{ ok: true }]);

      const request: ServerMessageRequest = {
        cmd: "upload-file",
        tabId: 123,
        uid: "e5",
        filename: "report.pdf",
        mimeType: "application/pdf",
        base64: "QUJD",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      // Exactly one executeScript call, carrying the isolated-world upload
      // function and the embedded args — and NOT an injected page <script>.
      expect(
        (browser.tabs.executeScript as jest.Mock).mock.calls.length
      ).toBe(1);
      const code = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1]
        .code;
      expect(code).toContain("performFileUpload");
      expect(code).toContain("report.pdf");
      expect(code).toContain("QUJD");
      expect(code).not.toContain("createElement('script')");

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
        error: undefined,
      });
    });

    it("replies action-result ok:false with the error when the uid is not found", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        {
          ok: false,
          error: "Element uid 'e9' not found — take a fresh snapshot.",
        },
      ]);

      const request: ServerMessageRequest = {
        cmd: "upload-file",
        tabId: 123,
        uid: "e9",
        filename: "a.txt",
        mimeType: "text/plain",
        base64: "QQ==",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: false,
        error: "Element uid 'e9' not found — take a fresh snapshot.",
      });
    });

    it("throws when the tab URL domain is in the deny list (no script injected)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });

      const request: ServerMessageRequest = {
        cmd: "upload-file",
        tabId: 123,
        uid: "e5",
        filename: "a.txt",
        mimeType: "text/plain",
        base64: "QQ==",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "upload-file",
        tabId: 123,
        uid: "e5",
        filename: "a.txt",
        mimeType: "text/plain",
        base64: "QQ==",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });
  });

  describe("automation mode gate", () => {
    it("blocks an automation command when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request = {
        cmd: "take-snapshot",
        tabId: 1,
        correlationId: "c1",
      } as unknown as ServerMessageRequest;

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
    });

    it("allows a non-automation command when automation mode is disabled", async () => {
      (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 7 });

      const request: ServerMessageRequest = {
        cmd: "open-tab",
        url: "https://example.com",
        correlationId: "c2",
      };

      await messageHandler.handleDecodedMessage(request);
      expect(browser.tabs.create).toHaveBeenCalledWith({
        url: "https://example.com",
        active: false,
      });
    });
  });

  describe("get-console-messages command", () => {
    // Console capture is an independent opt-in on top of Automation Mode, so the
    // happy-path tests must set BOTH flags.
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
      consoleCapture: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      // Start each test from an empty buffer for the tabs we use.
      clearConsoleEntries(700);
      clearConsoleEntries(701);
    });

    it("replies with the tab's buffered console entries when automation mode is enabled", async () => {
      addConsoleEntry(700, { level: "log", text: "hello", timestamp: 10 });
      addConsoleEntry(700, { level: "error", text: "boom", timestamp: 20 });

      const request: ServerMessageRequest = {
        cmd: "get-console-messages",
        tabId: 700,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "console-messages",
        correlationId: "test-correlation-id",
        entries: [
          { level: "log", text: "hello", timestamp: 10 },
          { level: "error", text: "boom", timestamp: 20 },
        ],
      });
      // It is a pure buffer read — no page scripting.
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("respects the limit, returning only the most-recent entries", async () => {
      for (let i = 0; i < 5; i++) {
        addConsoleEntry(701, { level: "log", text: `m${i}`, timestamp: i });
      }

      const request: ServerMessageRequest = {
        cmd: "get-console-messages",
        tabId: 701,
        limit: 2,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "console-messages",
        correlationId: "test-correlation-id",
        entries: [
          { level: "log", text: "m3", timestamp: 3 },
          { level: "log", text: "m4", timestamp: 4 },
        ],
      });
    });

    it("replies with an empty list when nothing was captured for the tab", async () => {
      const request: ServerMessageRequest = {
        cmd: "get-console-messages",
        tabId: 700,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "console-messages",
        correlationId: "test-correlation-id",
        entries: [],
      });
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "get-console-messages",
        tabId: 700,
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
    });

    // Capture is off by default. Returning an empty list in that state is a lie
    // by omission — the agent reads it as "the page logged nothing" and moves on.
    // It must fail loudly and say how to turn capture on.
    describe("when console capture is disabled", () => {
      const captureOffConfig = {
        secret: "test-secret",
        ports: [8089],
        domainDenyList: [] as string[],
        auditLog: [],
        automationMode: true,
      };

      beforeEach(() => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: captureOffConfig,
        });
      });

      it("throws instead of silently returning an empty list", async () => {
        const request: ServerMessageRequest = {
          cmd: "get-console-messages",
          tabId: 700,
          correlationId: "test-correlation-id",
        };

        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow(/console capture is disabled/i);

        expect(mockClient.sendResourceToServer).not.toHaveBeenCalledWith(
          expect.objectContaining({ resource: "console-messages" })
        );
      });

      it("throws even when the buffer happens to hold stale entries", async () => {
        addConsoleEntry(700, { level: "log", text: "stale", timestamp: 1 });

        const request: ServerMessageRequest = {
          cmd: "get-console-messages",
          tabId: 700,
          correlationId: "test-correlation-id",
        };

        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow(/console capture is disabled/i);
      });

      it("names the exact options toggle and the required page reload", async () => {
        const request: ServerMessageRequest = {
          cmd: "get-console-messages",
          tabId: 700,
          correlationId: "test-correlation-id",
        };

        const err = await messageHandler
          .handleDecodedMessage(request)
          .then(() => null)
          .catch((e: Error) => e);

        expect(err).toBeInstanceOf(Error);
        const msg = (err as Error).message;
        // The exact options-page toggle label.
        expect(msg).toContain("Capture page console output");
        // Enabling alone is not enough: registration is document_start, so a page
        // already loaded is not captured until it is reloaded.
        expect(msg).toMatch(/reload/i);
        // And it must say this is the default, not a malfunction.
        expect(msg).toMatch(/default/i);
      });
    });
  });

  describe("get-network-requests command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    // Seed a finalized record into a tab's buffer via the pure updaters (the
    // live webRequest flow is browser-only; this is the same path the listeners
    // drive).
    function seed(
      tabId: number,
      requestId: string,
      url: string,
      type: string,
      status: number
    ) {
      onBeforeRequestRecord({ requestId, url, method: "GET", type, tabId, timeStamp: 1000 });
      onCompletedRecord({
        requestId,
        url,
        method: "GET",
        type,
        tabId,
        statusCode: status,
        timeStamp: 1100,
      });
    }

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      clearNetworkRequests(800);
      clearNetworkRequests(801);
    });

    it("replies with the tab's captured network records when automation mode is enabled", async () => {
      seed(800, "n1", "https://example.com/api/users", "xmlhttprequest", 200);

      const request: ServerMessageRequest = {
        cmd: "get-network-requests",
        tabId: 800,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      const call = (mockClient.sendResourceToServer as jest.Mock).mock.calls[0][0];
      expect(call.resource).toBe("network-requests");
      expect(call.correlationId).toBe("test-correlation-id");
      expect(call.requests).toHaveLength(1);
      expect(call.requests[0]).toMatchObject({
        requestId: "n1",
        url: "https://example.com/api/users",
        method: "GET",
        type: "xmlhttprequest",
        statusCode: 200,
        durationMs: 100,
      });
      // It is a pure buffer read — no page scripting.
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("honors filter (resource type) and limit", async () => {
      seed(801, "a1", "https://example.com/api/users", "xmlhttprequest", 200);
      seed(801, "a2", "https://cdn.example.com/app.js", "script", 200);
      seed(801, "a3", "https://example.com/api/orders", "xmlhttprequest", 500);

      const request: ServerMessageRequest = {
        cmd: "get-network-requests",
        tabId: 801,
        filter: "xmlhttprequest",
        limit: 1,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      const call = (mockClient.sendResourceToServer as jest.Mock).mock.calls[0][0];
      // Two match the type; the single most-recent is a3.
      expect(call.requests.map((r: { requestId: string }) => r.requestId)).toEqual([
        "a3",
      ]);
    });

    it("replies with an empty list when nothing was captured for the tab", async () => {
      const request: ServerMessageRequest = {
        cmd: "get-network-requests",
        tabId: 800,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "network-requests",
        correlationId: "test-correlation-id",
        requests: [],
      });
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "get-network-requests",
        tabId: 800,
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
    });

    // BUG E (Firefox twin) — the tool is tab-scoped but the body-capture flag it
    // flips is a module global, so one includeBody:true call silently starts
    // capturing bodies for EVERY tab in the browser.
    describe("includeBody scoping (per-tab, not global)", () => {
      function seedPost(tabId: number, requestId: string) {
        onBeforeRequestRecord({
          requestId,
          url: "https://example.com/api",
          method: "POST",
          type: "xmlhttprequest",
          tabId,
          timeStamp: 1000,
          requestBody: { formData: { field: ["value"] } },
        });
        onCompletedRecord({
          requestId,
          url: "https://example.com/api",
          method: "POST",
          type: "xmlhttprequest",
          tabId,
          statusCode: 200,
          timeStamp: 1100,
        });
      }

      beforeEach(() => {
        clearAllNetworkState();
      });

      afterEach(() => {
        clearAllNetworkState();
      });

      it("does not turn on body capture for other tabs", async () => {
        await messageHandler.handleDecodedMessage({
          cmd: "get-network-requests",
          tabId: 810,
          includeBody: true,
          correlationId: "fb1",
        } as ServerMessageRequest);

        seedPost(811, "other-tab");

        expect(getNetworkRequests(811)[0].requestBody).toBeUndefined();
      });

      it("does turn on body capture for the tab that asked", async () => {
        await messageHandler.handleDecodedMessage({
          cmd: "get-network-requests",
          tabId: 810,
          includeBody: true,
          correlationId: "fb2",
        } as ServerMessageRequest);

        seedPost(810, "asked-tab");

        expect(getNetworkRequests(810)[0].requestBody).toBe(
          JSON.stringify({ field: ["value"] })
        );
      });

      it("includeBody:false turns capture off again for that tab only", async () => {
        for (const [tabId, correlationId] of [
          [810, "fb3"],
          [812, "fb4"],
        ] as const) {
          await messageHandler.handleDecodedMessage({
            cmd: "get-network-requests",
            tabId,
            includeBody: true,
            correlationId,
          } as ServerMessageRequest);
        }
        await messageHandler.handleDecodedMessage({
          cmd: "get-network-requests",
          tabId: 810,
          includeBody: false,
          correlationId: "fb5",
        } as ServerMessageRequest);

        seedPost(810, "off-tab");
        seedPost(812, "still-on-tab");

        expect(getNetworkRequests(810)[0].requestBody).toBeUndefined();
        expect(getNetworkRequests(812)[0].requestBody).toBe(
          JSON.stringify({ field: ["value"] })
        );
      });
    });
  });

  describe("drag-element command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
      inputRealismMode: "off",
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("injects the drag action carrying both uids and replies action-result ok:true", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true },
      ]);

      const request: ServerMessageRequest = {
        cmd: "drag-element",
        tabId: 123,
        fromUid: "e1",
        toUid: "e2",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      const call = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1];
      expect(call.code).toContain('"action":"drag"');
      expect(call.code).toContain('"fromUid":"e1"');
      expect(call.code).toContain('"toUid":"e2"');
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
        error: undefined,
      });
    });

    it("replies action-result ok:false with the error when a uid is not found", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        {
          ok: false,
          error:
            "Element uid 'e9' not found — take a fresh snapshot (uids are reassigned each snapshot).",
        },
      ]);

      const request: ServerMessageRequest = {
        cmd: "drag-element",
        tabId: 123,
        fromUid: "e9",
        toUid: "e2",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: false,
        error:
          "Element uid 'e9' not found — take a fresh snapshot (uids are reassigned each snapshot).",
      });
    });

    it("throws if the tab URL domain is in the deny list (no script injected)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });

      const request: ServerMessageRequest = {
        cmd: "drag-element",
        tabId: 123,
        fromUid: "e1",
        toUid: "e2",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "drag-element",
        tabId: 123,
        fromUid: "e1",
        toUid: "e2",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });
  });

  describe("resize-window command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
    });

    it("resizes the tab's window and replies action-result ok:true", async () => {
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
        windowId: 5,
      });
      (browser.windows.update as jest.Mock).mockResolvedValue(undefined);

      const request: ServerMessageRequest = {
        cmd: "resize-window",
        tabId: 123,
        width: 1024,
        height: 768,
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(browser.tabs.get).toHaveBeenCalledWith(123);
      expect(browser.windows.update).toHaveBeenCalledWith(5, {
        width: 1024,
        height: 768,
      });
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
      });
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "resize-window",
        tabId: 123,
        width: 800,
        height: 600,
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
      expect(browser.windows.update).not.toHaveBeenCalled();
    });
  });

  describe("handle-dialog command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("injects the page-world dialog script, polls the result, and replies action-result ok:true", async () => {
      // First executeScript call is the injector (returns [true]); the next is
      // the poller, which returns the serialized in-page envelope. The actual
      // dialog suppression (alert/confirm/prompt override) is browser-only, so
      // the injected script is exercised through the mock here plus the builder's
      // structural tests in page-world.test.ts.
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce([JSON.stringify({ ok: true })]);

      const request: ServerMessageRequest = {
        cmd: "handle-dialog",
        tabId: 123,
        action: "accept",
        promptText: "answer",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      // The injector executeScript carries the page-world dialog script, which
      // overrides window.confirm/prompt/alert. They are nested two JSON layers
      // deep (page script inside injector), so assert on recognizable content.
      const injectorCode = (browser.tabs.executeScript as jest.Mock).mock
        .calls[0][1].code;
      expect(injectorCode).toContain("createElement('script')");
      expect(injectorCode).toContain("window.confirm");
      expect(injectorCode).toContain("answer");

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
        error: undefined,
      });
    });

    it("replies action-result ok:false when the page script reports an error", async () => {
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce([
          JSON.stringify({ ok: false, error: "boom" }),
        ]);

      const request: ServerMessageRequest = {
        cmd: "handle-dialog",
        tabId: 123,
        action: "dismiss",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: false,
        error: "boom",
      });
    });

    it("throws when the tab URL domain is in the deny list (no script injected)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });

      const request: ServerMessageRequest = {
        cmd: "handle-dialog",
        tabId: 123,
        action: "accept",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "handle-dialog",
        tabId: 123,
        action: "accept",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });
  });

  describe("emulate command", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      clearTabUserAgent(123);
    });

    afterEach(() => {
      clearTabUserAgent(123);
    });

    it("injects the page-world emulate script, polls the result, and replies action-result ok:true", async () => {
      // The navigator overrides and webRequest UA rewrite are browser-only; the
      // injected script is exercised through the mock here plus the builder's
      // structural tests in page-world.test.ts.
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce([JSON.stringify({ ok: true })]);

      const request: ServerMessageRequest = {
        cmd: "emulate",
        tabId: 123,
        geolocation: { latitude: 12.5, longitude: -77.25, accuracy: 30 },
        userAgent: "Custom/9.9",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      const injectorCode = (browser.tabs.executeScript as jest.Mock).mock
        .calls[0][1].code;
      expect(injectorCode).toContain("createElement('script')");
      expect(injectorCode).toContain("navigator.geolocation");
      expect(injectorCode).toContain("Custom/9.9");

      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
        error: undefined,
      });
    });

    it("registers the userAgent in the per-tab map so server-visible requests are rewritten", async () => {
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce([JSON.stringify({ ok: true })]);

      const request: ServerMessageRequest = {
        cmd: "emulate",
        tabId: 123,
        userAgent: "Custom/9.9",
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      // The handler stored the UA override for the tab, which the
      // onBeforeSendHeaders rewriter consults at request time.
      expect(getTabUserAgent(123)).toBe("Custom/9.9");
    });

    it("does not touch the UA map when no userAgent is given (geolocation only)", async () => {
      (browser.tabs.executeScript as jest.Mock)
        .mockResolvedValueOnce([true])
        .mockResolvedValueOnce([JSON.stringify({ ok: true })]);

      const request: ServerMessageRequest = {
        cmd: "emulate",
        tabId: 123,
        geolocation: { latitude: 1, longitude: 2 },
        correlationId: "test-correlation-id",
      };

      await messageHandler.handleDecodedMessage(request);

      expect(getTabUserAgent(123)).toBeUndefined();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result",
        correlationId: "test-correlation-id",
        ok: true,
        error: undefined,
      });
    });

    it("throws when the tab URL domain is in the deny list (no script injected, no UA set)", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { ...automationConfig, domainDenyList: ["example.com"] },
      });

      const request: ServerMessageRequest = {
        cmd: "emulate",
        tabId: 123,
        userAgent: "Custom/9.9",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("Domain in tab URL is in the deny list");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      expect(getTabUserAgent(123)).toBeUndefined();
    });

    it("is blocked when automation mode is disabled", async () => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: { secret: "test-secret", ports: [8089], automationMode: false },
      });

      const request: ServerMessageRequest = {
        cmd: "emulate",
        tabId: 123,
        userAgent: "Custom/9.9",
        correlationId: "test-correlation-id",
      };

      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow("requires Automation Mode");
      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    });
  });

  describe("coordinate tools — CDP engine rejected on Firefox (Phase 3)", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
      inputRealismMode: "off",
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 123,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("click-at engine:cdp replies ok:false with the Firefox-unsupported error and never injects", async () => {
      await messageHandler.handleDecodedMessage({
        cmd: "click-at",
        tabId: 123,
        x: 1,
        y: 2,
        engine: "cdp",
        correlationId: "fxcdp",
      } as ServerMessageRequest);

      expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "point-action-result",
        correlationId: "fxcdp",
        ok: false,
        error: expect.stringMatching(/not supported on Firefox/),
      });
    });

    it("synthetic (default) still injects performPointAction", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, element: { tag: "div", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: false } },
      ]);
      await messageHandler.handleDecodedMessage({
        cmd: "click-at",
        tabId: 123,
        x: 1,
        y: 2,
        correlationId: "fxsyn",
      } as ServerMessageRequest);
      expect(browser.tabs.executeScript).toHaveBeenCalled();
    });
  });

  describe("coordinate tools (Task 2+)", () => {
    const automationConfig = {
      secret: "test-secret",
      ports: [8089],
      domainDenyList: [] as string[],
      auditLog: [],
      automationMode: true,
    };

    beforeEach(() => {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: automationConfig,
      });
      (browser.tabs.get as jest.Mock).mockResolvedValue({
        id: 9,
        url: "https://example.com",
      });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    });

    it("click-at injects performPointAction with the click-at args and replies point-action-result", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, element: { tag: "div", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: false } },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "click-at",
        tabId: 9,
        x: 12,
        y: 34,
        correlationId: "fx",
      } as ServerMessageRequest);

      const code = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1].code;
      expect(code).toContain('"action":"click-at"');
      expect(code).toContain('"x":12');
      expect(code).toContain('"y":34');
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "point-action-result",
        correlationId: "fx",
        ok: true,
        element: { tag: "div", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: false },
      });
    });

    it("type-at injects performPointAction with the type-at args and replies point-action-result", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, element: { tag: "textarea", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: true } },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "type-at",
        tabId: 9,
        x: 5,
        y: 6,
        text: "hello",
        submit: true,
        correlationId: "ft",
      } as ServerMessageRequest);

      const code = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1].code;
      expect(code).toContain('"action":"type-at"');
      expect(code).toContain('"text":"hello"');
      expect(code).toContain('"submit":true');
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "point-action-result",
        correlationId: "ft",
        ok: true,
        element: { tag: "textarea", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: true },
      });
    });

    it("hover-at injects performPointAction with the hover-at args and replies point-action-result", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, element: { tag: "div", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: false } },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "hover-at",
        tabId: 9,
        x: 7,
        y: 8,
        correlationId: "fh",
      } as ServerMessageRequest);

      const code = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1].code;
      expect(code).toContain('"action":"hover-at"');
      expect(code).toContain('"x":7');
      expect(code).toContain('"y":8');
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "point-action-result",
        correlationId: "fh",
        ok: true,
        element: { tag: "div", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: false },
      });
    });

    it("scroll-at injects performPointAction with the scroll-at args and replies point-action-result", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
        { ok: true, element: { tag: "div", id: "panel", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: false } },
      ]);

      await messageHandler.handleDecodedMessage({
        cmd: "scroll-at",
        tabId: 9,
        x: 5,
        y: 6,
        dx: 0,
        dy: 250,
        correlationId: "fs",
      } as ServerMessageRequest);

      const code = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1].code;
      expect(code).toContain('"action":"scroll-at"');
      expect(code).toContain('"dy":250');
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "point-action-result",
        correlationId: "fs",
        ok: true,
        element: { tag: "div", id: "panel", classes: [], rect: { x: 0, y: 0, w: 0, h: 0 }, editable: false },
      });
    });

    it("scroll-into-view injects scrollElementIntoView and replies action-result", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue([{ ok: true }]);
      await messageHandler.handleDecodedMessage({
        cmd: "scroll-into-view", tabId: 9, uid: "e5", correlationId: "sv",
      } as ServerMessageRequest);
      const code = (browser.tabs.executeScript as jest.Mock).mock.calls[0][1].code;
      expect(code).toContain('"e5"');
      expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
        resource: "action-result", correlationId: "sv", ok: true,
      });
    });
  });
});
