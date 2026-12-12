/**
 * Shadow-aware page text / selector probes for wait-for-text and navigate-tab's
 * waitForText/waitForSelector (ISOLATED world, CSP-immune).
 *
 * `document.body.innerText` never enters a shadow root, so a needle that only
 * exists inside a web component's shadow tree (App Store Connect's <amp-nav>
 * labels, for one) never matched and the wait burned its whole budget. These
 * probes keep the native read as the fast path — innerText is exact for
 * everything it can see — and only walk the flat tree when a reachable shadow
 * root is actually present:
 *
 *   - `pageHasText(doc, needles)` returns the first needle found. Fast path:
 *     `body.innerText`. Shadow path: assemble text over the composed tree
 *     (slots flattened, shadow content at its rendered position) and test —
 *     `textContent` would also see unslotted light children and
 *     `display:none` subtrees, which innerText correctly hides, so the
 *     composed walk itself is the semantics ("text as rendered").
 *   - `deepMatches(doc, selector)` answers "does any element matching this
 *     selector exist in the document or any reachable shadow tree" (open
 *     roots first, closed roots on a miss — the same two-phase order the uid
 *     resolvers use). A user selector still cannot CROSS a shadow boundary
 *     (standard CSS); this only finds matches that live wholly in one tree.
 *
 * Included in both extensions' injected sets; fully self-contained (inner
 * helpers only — guarded by self-containment.test.ts and mirror.test.ts).
 * Used two ways like the other injected fns: imported + unit-tested in jsdom,
 * and run in the isolated world (Chrome calls it from its content script;
 * Firefox stringifies it via `.toString()` into executeScript).
 */
export function pageHasText(
  doc: Document,
  needles: string[]
): string | null {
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
  function isInShadowTree(n: Node): boolean {
    const r = n.getRootNode ? n.getRootNode() : null;
    return !!r && r.nodeType === 11 && !!(r as any).host;
  }
  // Native accessors, read once per call. A <form> exposes its controls as named properties that SHADOW
  // built-ins ([LegacyOverrideBuiltIns]): `<form><select name="children">` makes `form.children` return the
  // select, and `<input name="parentNode">` makes `form.parentNode` return that input, which turns every walk
  // up through the form into a cycle. Prototype getters are immune; where an environment lacks one, the plain
  // property is read. Documents and shadow roots have no such named properties.
  function protoGetter(proto: () => object, name: string): ((this: unknown) => unknown) | undefined {
    try { const d = Object.getOwnPropertyDescriptor(proto(), name); return d && d.get; } catch (_) { return undefined; }
  }
  const nativeChildNodes = protoGetter(() => Node.prototype, "childNodes");
  // FLAT-TREE children: a host renders its shadow root's children (its light children only via slots);
  // a <slot> inside a shadow tree renders assignedNodes({flatten:true}). Light children that are not
  // assigned to any slot do not render and must not contribute text.
  function composedChildNodes(el: Element): Node[] {
    const sr = shadowRootOf(el);
    if (sr) return Array.from(sr.childNodes);
    if (el.localName === "slot" && typeof (el as any).assignedNodes === "function" && isInShadowTree(el)) {
      return Array.from((el as HTMLSlotElement).assignedNodes({ flatten: true }));
    }
    return Array.from(nativeChildNodes ? (nativeChildNodes.call(el) as NodeListOf<ChildNode>) : el.childNodes);
  }
  const SKIP_TAGS: Record<string, true> = { script: true, style: true, template: true, noscript: true };

  // Is there any reachable shadow root at all? (Open roots are free to read;
  // a closed-root probe is only spent on a miss in the loop below.)
  function hasAnyShadowRoot(root: Document | ShadowRoot): boolean {
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      if ((all[i] as any).shadowRoot) return true;
    }
    return false;
  }

  // Text as rendered, over the flat tree: text nodes in composed order, with
  // block boundaries as newlines. Deliberately NOT innerText-faithful about
  // rendered-vs-hidden subtrees beyond the skip set: a wait-for-text needle
  // inside a `display:none` panel is still "on the page" for gating purposes,
  // and matching it is harmless (the agent re-reads state with take-snapshot,
  // which applies its own visibility rules).
  function flatText(root: Element): string {
    let out = "";
    const stack: Node[] = composedChildNodes(root).slice().reverse();
    while (stack.length) {
      const n = stack.pop() as Node;
      if (n.nodeType === 3) {
        out += (n as Text).data;
      } else if (n.nodeType === 1) {
        const el = n as Element;
        if (SKIP_TAGS[el.localName]) continue;
        const kids = composedChildNodes(el);
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        if (el.localName === "p" || el.localName === "br") out += "\n";
      }
    }
    return out;
  }

  const body = doc.body as HTMLElement | null;
  if (!body) return null;

  const inner = (body as { innerText?: string }).innerText;
  if (typeof inner === "string") {
    for (let i = 0; i < needles.length; i++) {
      if (inner.indexOf(needles[i]) !== -1) return needles[i];
    }
  }
  // Reached when innerText missed every needle — or innerText does not exist
  // at all (jsdom; some embedded contexts). Decide whether a composed walk
  // could add anything:
  //   - open shadow root present → walk (shadow content is invisible above);
  //   - none open → probe closed roots before giving up (a closed-root-only
  //     page must still match, or this probe is no better than innerText);
  //   - no innerText at all → walk regardless (it is the only text source).
  let needsWalk = typeof inner !== "string";
  if (!needsWalk && hasAnyShadowRoot(doc)) {
    needsWalk = true;
  } else if (!needsWalk) {
    const all = doc.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      if (shadowRootOf(all[i])) {
        needsWalk = true;
        break;
      }
    }
  }
  if (!needsWalk) return null;
  // Needle order, not text order — the same contract as the innerText fast
  // path and the old probe (the FIRST needle in the caller's list that is
  // present wins), so `matched` never depends on which path answered.
  const text = flatText(body);
  for (let i = 0; i < needles.length; i++) {
    if (text.indexOf(needles[i]) !== -1) return needles[i];
  }
  return null;
}

/**
 * Single-needle boolean form of `pageHasText` for `executeScript({ func })`
 * call sites (Chrome's navigate waits), which pass each probe argument
 * directly instead of a document. It re-states the same protocol — native
 * innerText first, composed flat-tree text when a shadow root is present —
 * in the (needle) shape. `pageHasText` itself takes `(doc, needles)` for the
 * content-script / stringified call sites; a closure capturing it would not
 * survive `func` serialization, so this twin exists for the func shape.
 * Keep the two in step; page-text-script.test.ts pins both against the same
 * shadow fixtures.
 */
export function pageTextProbe(needle: string): boolean {
  const body = document.body as HTMLElement | null;
  if (!body) return false;
  const inner = (body as { innerText?: string }).innerText;
  if (typeof inner === "string" && inner.indexOf(needle) !== -1) return true;
  // Shadow path: any open root, else a closed-root probe via the
  // extension-only APIs (content-script world only — these APIs do not exist
  // in the page world, and executeScript's default world IS the isolated
  // content-script world, so they are available here).
  const tagOk = (el: Element): boolean => {
    const t = el.localName;
    return (
      t.indexOf("-") >= 0 ||
      t === "article" || t === "aside" || t === "blockquote" || t === "body" ||
      t === "div" || t === "footer" || t === "h1" || t === "h2" || t === "h3" ||
      t === "h4" || t === "h5" || t === "h6" || t === "header" || t === "main" ||
      t === "nav" || t === "p" || t === "section" || t === "span"
    );
  };
  function rootOf(el: Element): ShadowRoot | null {
    const open = (el as any).shadowRoot as ShadowRoot | null | undefined;
    if (open) return open;
    if (!tagOk(el)) return null;
    try { const ff = (el as any).openOrClosedShadowRoot; if (ff) return ff as ShadowRoot; } catch (_) {}
    try {
      const dom = (globalThis as any).chrome && (globalThis as any).chrome.dom;
      if (dom && typeof dom.openOrClosedShadowRoot === "function") return (dom.openOrClosedShadowRoot(el) as ShadowRoot) || null;
    } catch (_) {}
    return null;
  }
  function inShadow(n: Node): boolean {
    const r = n.getRootNode ? n.getRootNode() : null;
    return !!r && r.nodeType === 11 && !!(r as any).host;
  }
  function kidsOf(el: Element): Node[] {
    const sr = rootOf(el);
    if (sr) return Array.from(sr.childNodes);
    if (el.localName === "slot" && typeof (el as any).assignedNodes === "function" && inShadow(el)) {
      return Array.from((el as HTMLSlotElement).assignedNodes({ flatten: true }));
    }
    return Array.from(el.childNodes);
  }
  let anyShadow = false;
  const hosts = document.querySelectorAll("*");
  for (let i = 0; i < hosts.length; i++) {
    if (rootOf(hosts[i])) { anyShadow = true; break; }
  }
  if (!anyShadow) return false;
  const SKIP: Record<string, true> = { script: true, style: true, template: true, noscript: true };
  let out = "";
  const stack: Node[] = kidsOf(body).slice().reverse();
  while (stack.length) {
    const n = stack.pop() as Node;
    if (n.nodeType === 3) {
      out += (n as Text).data;
    } else if (n.nodeType === 1) {
      const el = n as Element;
      if (SKIP[el.localName]) continue;
      const kids = kidsOf(el);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      if (el.localName === "p" || el.localName === "br") out += "\n";
    }
  }
  return out.indexOf(needle) !== -1;
}

/**
 * Does any element matching `selector` exist in the document or in any
 * reachable shadow tree? Answers whole-selector matching per tree (a selector
 * still cannot cross a shadow boundary, exactly as in standard CSS), walking
 * open roots first and closed roots only on a miss.
 */
/**
 * Single-selector boolean form of `deepMatches` for `executeScript({ func })`
 * call sites, which pass the selector directly instead of a document. Same
 * protocol (open roots first, closed on a miss, per-tree whole-selector
 * matching); keep the two in step — the test pins both against the same
 * shadow fixtures.
 */
export function deepMatchesProbed(selector: string): boolean {
  const tagOk = (el: Element): boolean => {
    const t = el.localName;
    return (
      t.indexOf("-") >= 0 ||
      t === "article" || t === "aside" || t === "blockquote" || t === "body" ||
      t === "div" || t === "footer" || t === "h1" || t === "h2" || t === "h3" ||
      t === "h4" || t === "h5" || t === "h6" || t === "header" || t === "main" ||
      t === "nav" || t === "p" || t === "section" || t === "span"
    );
  };
  function rootOf(el: Element): ShadowRoot | null {
    const open = (el as any).shadowRoot as ShadowRoot | null | undefined;
    if (open) return open;
    if (!tagOk(el)) return null;
    try { const ff = (el as any).openOrClosedShadowRoot; if (ff) return ff as ShadowRoot; } catch (_) {}
    try {
      const dom = (globalThis as any).chrome && (globalThis as any).chrome.dom;
      if (dom && typeof dom.openOrClosedShadowRoot === "function") return (dom.openOrClosedShadowRoot(el) as ShadowRoot) || null;
    } catch (_) {}
    return null;
  }
  function walk(root: Document | ShadowRoot, closed: boolean): boolean {
    try {
      if (root.querySelector(selector)) return true;
    } catch (e) {
      return false;
    }
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const sr = closed ? rootOf(all[i]) : ((all[i] as any).shadowRoot as ShadowRoot | null);
      if (sr && walk(sr, closed)) return true;
    }
    return false;
  }
  return walk(document, false) || walk(document, true);
}

export function deepMatches(doc: Document, selector: string): boolean {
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

  function walk(root: Document | ShadowRoot, closed: boolean): boolean {
    try {
      if (root.querySelector(selector)) return true;
    } catch (e) {
      return false; // invalid selector — matches nothing, never throws
    }
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const sr = closed ? shadowRootOf(all[i]) : ((all[i] as any).shadowRoot as ShadowRoot | null);
      if (sr && walk(sr, closed)) return true;
    }
    return false;
  }
  return walk(doc, false) || walk(doc, true);
}
