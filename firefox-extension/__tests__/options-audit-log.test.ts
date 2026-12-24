/** @jest-environment jsdom */
import { readFileSync } from "fs";
import { join } from "path";
import * as extensionConfig from "../extension-config";

describe("options page audit log", () => {
  it("shows the container next to the domain of a tab opened in one", async () => {
    document.documentElement.innerHTML = readFileSync(
      join(__dirname, "../options.html"),
      "utf8"
    );
    // The rest of the page's start-up reads the stored config too.
    (browser.storage.local.get as jest.Mock).mockResolvedValue({});
    jest.spyOn(extensionConfig, "getAuditLog").mockResolvedValue([
      {
        toolId: "open-browser-tab",
        command: "open-tab",
        timestamp: 1,
        url: "https://example.com/inbox",
        cookieStoreId: "firefox-container-2",
      },
      {
        toolId: "open-browser-tab",
        command: "open-tab",
        timestamp: 2,
        url: "https://example.org/",
      },
    ]);

    // options.ts looks its elements up when it loads, so import it after the DOM.
    require("../options");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const cells = Array.from(
      document.querySelectorAll(".audit-log-table td.audit-log-url"),
      (cell) => cell.textContent
    );
    expect(cells).toEqual(["example.com (firefox-container-2)", "example.org"]);
  });
});
