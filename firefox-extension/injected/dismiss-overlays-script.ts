/**
 * dismiss-overlays injected executor (ISOLATED world, CSP-immune, synchronous).
 *
 * Clears cookie-consent banners and modal overlays. Staged, privacy-preserving:
 *   Phase 1 — click a known reject/decline control by id.
 *   Phase 2 — click a text-matched reject/decline control inside a known
 *             consent container.
 *   Phase 3 — remove known overlay node(s) + generic aria-modal dialogs +
 *             backdrops, and restore the page's scroll lock.
 * Idempotent (a second call finds nothing left → dismissed:[]). Used two ways
 * like the other injected fns: imported + unit-tested in jsdom, and run in the
 * isolated content-script world (Firefox stringifies via `.toString()` and
 * injects it with executeScript). Fully self-contained: inner helpers only, no
 * imports / module refs (guarded by self-containment.test.ts).
 */
export function dismissOverlays(
  doc: Document
): { ok: boolean; dismissed: string[]; method?: "reject" | "remove"; error?: string } {
  try {
    const dismissed: string[] = [];
    const win = doc.defaultView as (Window & typeof globalThis) | null;

    // --- shadow-DOM reach (open + closed roots) ---
    // Consent banners/modals increasingly live inside web components; every
    // phase below queries through deepQueryAll/deepQuery instead of
    // doc.querySelector*, which never enter a shadow root. Two-phase like the
    // uid resolvers: open roots first, closed roots only on a miss.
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
    // Every element matching `sel` in `root`'s tree and, recursively, in every
    // shadow tree under it. `closed` selects which roots to enter.
    function collectAll(root: Document | ShadowRoot, sel: string, closed: boolean, out: Element[]): void {
      let hits: NodeListOf<Element>;
      try {
        hits = root.querySelectorAll(sel);
      } catch (e) {
        return; // invalid selector (internal constants only — defensive)
      }
      for (let i = 0; i < hits.length; i++) out.push(hits[i]);
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const sr = closed ? shadowRootOf(all[i]) : ((all[i] as any).shadowRoot as ShadowRoot | null);
        if (sr) collectAll(sr, sel, closed, out);
      }
    }
    function deepQueryAll(sel: string): Element[] {
      const out: Element[] = [];
      collectAll(doc, sel, false, out);
      if (out.length === 0) collectAll(doc, sel, true, out);
      return out;
    }
    function deepQuery(sel: string): Element | null {
      const ow = deepQueryAll(sel);
      return ow.length ? ow[0] : null;
    }
    // Controls inside `container` — including inside shadow trees under it —
    // matching the reject-control selector set, in document order.
    function deepControls(container: Element): Element[] {
      const sel = 'button, [role="button"], a[href], input[type="button"], input[type="submit"]';
      const out: Element[] = [];
      const own = container.querySelectorAll(sel);
      for (let i = 0; i < own.length; i++) out.push(own[i]);
      const sr = shadowRootOf(container);
      if (sr) {
        const inner = sr.querySelectorAll(sel);
        for (let i = 0; i < inner.length; i++) out.push(inner[i]);
        const hosts = sr.querySelectorAll("*");
        for (let i = 0; i < hosts.length; i++) {
          const nested = shadowRootOf(hosts[i]);
          if (nested) {
            const hits = nested.querySelectorAll(sel);
            for (let j = 0; j < hits.length; j++) out.push(hits[j]);
          }
        }
      }
      return out;
    }

    function isVisible(el: Element): boolean {
      if (win && typeof win.getComputedStyle === "function") {
        try {
          const cs = win.getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") {
            return false;
          }
        } catch (e) {
          /* ignore */
        }
      }
      return true;
    }
    function clickIfPresent(selector: string): boolean {
      const btn = deepQuery(selector) as HTMLElement | null;
      if (btn && isVisible(btn)) {
        try {
          btn.click();
          return true;
        } catch (e) {
          return false;
        }
      }
      return false;
    }
    // A reject/decline/"necessary only" control inside `container`, by text /
    // aria-label / value.
    function clickRejectByText(container: Element): boolean {
      const rejectRe =
        /(reject|decline|refuse|deny|necessary only|only necessary|essential only|reject all|decline all|do not (accept|agree))/i;
      const controls = deepControls(container);
      for (let i = 0; i < controls.length; i++) {
        const c = controls[i] as HTMLElement;
        const label =
          (c.textContent || "") +
          " " +
          (c.getAttribute("aria-label") || "") +
          " " +
          ((c as HTMLInputElement).value || "");
        if (rejectRe.test(label) && isVisible(c)) {
          try {
            c.click();
            return true;
          } catch (e) {
            /* try the next control */
          }
        }
      }
      return false;
    }
    function removeAll(selector: string): boolean {
      const nodes = deepQueryAll(selector);
      let removed = false;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n && n.parentNode) {
          n.parentNode.removeChild(n);
          removed = true;
        }
      }
      return removed;
    }
    function restoreScroll(): void {
      const body = doc.body;
      const de = doc.documentElement;
      if (body && (body as HTMLElement).style) {
        (body as HTMLElement).style.overflow = "";
        (body as HTMLElement).style.position = "";
      }
      if (de && (de as HTMLElement).style) {
        (de as HTMLElement).style.overflow = "";
      }
      const lockClasses = [
        "ot-overflow-hidden",
        "modal-open",
        "no-scroll",
        "overflow-hidden",
      ];
      for (let i = 0; i < lockClasses.length; i++) {
        if (body) {
          body.classList.remove(lockClasses[i]);
        }
        if (de) {
          de.classList.remove(lockClasses[i]);
        }
      }
    }

    // --- Phase 1: known reject/decline controls by id ---
    const idRejects: [string, string][] = [
      ["#onetrust-reject-all-handler", "OneTrust"],
      ["#CybotCookiebotDialogBodyButtonDecline", "Cookiebot"],
      [".ot-pc-refuse-all-handler", "OneTrust-pc"],
    ];
    for (let i = 0; i < idRejects.length; i++) {
      if (clickIfPresent(idRejects[i][0])) {
        dismissed.push(idRejects[i][1]);
      }
    }
    if (dismissed.length > 0) {
      return { ok: true, dismissed, method: "reject" };
    }

    // --- Phase 2: text-based reject inside a known consent container ---
    const rejectContainers: [string, string][] = [
      ["#onetrust-banner-sdk", "OneTrust"],
      ["#onetrust-pc-sdk", "OneTrust-pc"],
      ["#truste-consent-track", "TrustArc"],
      ["#truste-consent-content", "TrustArc"],
      ["#CybotCookiebotDialog", "Cookiebot"],
      [".osano-cm-window", "Osano"],
      [".qc-cmp2-container", "Quantcast"],
      ["#qc-cmp2-container", "Quantcast"],
    ];
    for (let i = 0; i < rejectContainers.length; i++) {
      const c = deepQuery(rejectContainers[i][0]);
      if (c && isVisible(c) && clickRejectByText(c)) {
        dismissed.push(rejectContainers[i][1]);
        return { ok: true, dismissed, method: "reject" };
      }
    }

    // --- Phase 3: remove known overlays + generic modals + backdrops ---
    const removeGroups: [string, string][] = [
      ["#onetrust-consent-sdk", "OneTrust"],
      ["#onetrust-banner-sdk", "OneTrust-banner"],
      ["#onetrust-pc-sdk", "OneTrust-pc"],
      [".onetrust-pc-dark-filter", "OneTrust-filter"],
      ["#truste-consent-track", "TrustArc"],
      [".truste_overlay", "TrustArc-overlay"],
      ["#CybotCookiebotDialog", "Cookiebot"],
      [".osano-cm-window", "Osano"],
      [".qc-cmp2-container", "Quantcast"],
      ["#qc-cmp2-container", "Quantcast"],
    ];
    let removedAny = false;
    for (let i = 0; i < removeGroups.length; i++) {
      if (removeAll(removeGroups[i][0])) {
        dismissed.push(removeGroups[i][1]);
        removedAny = true;
      }
    }

    // Generic aria-modal dialogs (prefer a text reject; else remove).
    const modals = deepQueryAll(
      '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'
    );
    for (let i = 0; i < modals.length; i++) {
      const m = modals[i];
      if (!isVisible(m)) {
        continue;
      }
      if (clickRejectByText(m)) {
        dismissed.push("modal:reject");
        // A reject click on a generic modal counts as reject even amid removals;
        // still fall through to backdrop cleanup below.
        continue;
      }
      if (m.parentNode) {
        m.parentNode.removeChild(m);
        dismissed.push("modal");
        removedAny = true;
      }
    }

    // Common backdrops/scrims.
    if (
      removeAll(
        '.modal-backdrop, .backdrop, .ReactModal__Overlay, [class*="overlay"][class*="backdrop"]'
      )
    ) {
      dismissed.push("backdrop");
      removedAny = true;
    }

    if (dismissed.length === 0) {
      return { ok: true, dismissed, method: undefined };
    }
    if (removedAny) {
      restoreScroll();
    }
    // method: "reject" only when EVERY dismissal was a reject click; else "remove".
    let anyReject = false;
    let anyRemove = false;
    for (let i = 0; i < dismissed.length; i++) {
      if (dismissed[i] === "modal:reject") {
        anyReject = true;
      } else {
        anyRemove = true;
      }
    }
    return {
      ok: true,
      dismissed,
      method: anyRemove ? "remove" : anyReject ? "reject" : undefined,
    };
  } catch (e) {
    return { ok: false, dismissed: [], error: String(e) };
  }
}
