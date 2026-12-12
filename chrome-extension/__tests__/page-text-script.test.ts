/**
 * pageHasText / deepMatches / pageTextProbe / deepMatchesProbed
 * (injected/page-text-script.ts).
 *
 * The regression these pin: wait-for-text and navigate-tab's
 * waitForText/waitForSelector probed `document.body.innerText` /
 * `document.querySelector`, neither of which enters a shadow root — a needle
 * or selector that only exists inside a web component never matched and the
 * wait burned its whole budget (2026-11-19 audit, CLAUDE.md known gaps).
 *
 * jsdom caveats: no layout (innerText is undefined — the probes fall back to
 * textContent-based paths), attachShadow works, closed roots cannot be
 * created in jsdom (mode:"closed" roots ARE creatable but the extension-only
 * openOrClosedShadowRoot APIs do not exist there — closed-root behaviour is
 * covered by the read-element-rect / action-script stubs, not here).
 */
import {
  pageHasText,
  deepMatches,
  pageTextProbe,
  deepMatchesProbed,
} from "../injected/page-text-script";

function hostWithShadow(innerHtml: string): HTMLElement {
  const host = document.createElement("div");
  host.id = "host";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = innerHtml;
  document.body.appendChild(host);
  return host;
}

describe("pageHasText", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("finds a needle that only exists inside a shadow root", () => {
    hostWithShadow(`<span>ShadowOnlyNeedle</span>`);
    expect(pageHasText(document, ["ShadowOnlyNeedle"])).toBe("ShadowOnlyNeedle");
  });

  it("finds a needle in light DOM (fast path still works)", () => {
    document.body.innerHTML = `<p>LightNeedle</p>`;
    expect(pageHasText(document, ["LightNeedle"])).toBe("LightNeedle");
  });

  it("returns null when nothing matches", () => {
    hostWithShadow(`<span>something else</span>`);
    expect(pageHasText(document, ["Absent"])).toBeNull();
  });

  it("returns the FIRST matching needle in needle order", () => {
    hostWithShadow(`<span>Second</span>`);
    // Append (not innerHTML +=, which re-parses and detaches the host's
    // shadow root).
    const p = document.createElement("p");
    p.textContent = "First";
    document.body.appendChild(p);
    expect(pageHasText(document, ["First", "Second"])).toBe("First");
    expect(pageHasText(document, ["Second", "First"])).toBe("Second");
  });

  it("an empty-string needle matches like innerText did (indexOf semantics preserved)", () => {
    document.body.innerHTML = `<p>x</p>`;
    expect(pageHasText(document, [""])).toBe("");
  });

  it("sees slotted light-DOM text at its rendered position", () => {
    // Host renders <slot></slot> only: the light child renders through the slot.
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<section><slot></slot></section>`;
    host.innerHTML = `<span>SlottedNeedle</span>`;
    document.body.appendChild(host);
    expect(pageHasText(document, ["SlottedNeedle"])).toBe("SlottedNeedle");
  });

  it("does NOT see unslotted light DOM (it does not render)", () => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<div>rendered shell</div>`;
    host.innerHTML = `<span>UnrenderedNeedle</span>`;
    document.body.appendChild(host);
    expect(pageHasText(document, ["UnrenderedNeedle"])).toBeNull();
  });
});

describe("pageTextProbe (single-needle func shape)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("agrees with pageHasText on shadow content", () => {
    hostWithShadow(`<span>ProbeNeedle</span>`);
    expect(pageTextProbe("ProbeNeedle")).toBe(true);
    expect(pageTextProbe("Absent")).toBe(false);
  });
});

describe("deepMatches", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("matches a selector that only exists inside a shadow tree", () => {
    hostWithShadow(`<button class="shadow-btn">Go</button>`);
    expect(deepMatches(document, ".shadow-btn")).toBe(true);
    expect(deepMatchesProbed(".shadow-btn")).toBe(true);
  });

  it("matches light-DOM selectors as before", () => {
    document.body.innerHTML = `<button class="light-btn">Go</button>`;
    expect(deepMatches(document, ".light-btn")).toBe(true);
  });

  it("returns false for an absent selector, true/false agree on twins", () => {
    hostWithShadow(`<span>x</span>`);
    expect(deepMatches(document, ".nope")).toBe(false);
    expect(deepMatchesProbed(".nope")).toBe(false);
  });

  it("an invalid selector matches nothing instead of throwing", () => {
    document.body.innerHTML = `<p>x</p>`;
    expect(deepMatches(document, "!!!not-a-selector")).toBe(false);
    expect(deepMatchesProbed("!!!not-a-selector")).toBe(false);
  });

  it("does not match across a shadow boundary (standard CSS)", () => {
    // `div span` where the span is in a shadow root under a light div: the
    // combinator cannot cross, so this must NOT match — only whole-selector
    // matches within a single tree count.
    const wrap = document.createElement("div");
    const host = document.createElement("section");
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<span>inside</span>`;
    wrap.appendChild(host);
    document.body.appendChild(wrap);
    expect(deepMatches(document, "div span")).toBe(false);
    expect(deepMatches(document, "span")).toBe(true);
  });
});
