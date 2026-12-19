// classifier.js
// Pluggable classifier interface for "is this a dopamine-heavy page?".
// MVP ships a rule-based implementation. A future model-based implementation
// can replace it without changing callers, as long as it implements:
//   async classify(pageContext) => { level: number, reasons: string[] }
// pageContext: { url, hostname, counts: { images, videos, canvases, ... } }

// This file must never throw at load time, in any frame, however often it
// is (re-)injected. chrome://extensions reports a load-time throw here as
// "classifier.js:1 (anonymous function)" and the tab loses its classifier.
// Known ways a plain version can throw:
//   - top-level const redeclaration on the second load (pre-IIFE version)
//   - "use strict" assignment to a non-writable / getter-only
//     window.DopamineClassifier left by an earlier load or another script
//   - a throwing getter on self.DBShared / window
//   - DBShared not loaded yet (injection order / partial re-injection)
// So: everything is IIFE-scoped, every global access is guarded, shared
// helpers are looked up lazily at classify time (not captured at load),
// classify() itself never rejects, and publishing falls back to
// defineProperty, then to keeping any already-usable previous API.
(function () {
  "use strict";

  function safeGet(obj, key) {
    try {
      return obj ? obj[key] : undefined;
    } catch (e) {
      return undefined;
    }
  }

  function sharedApi() {
    const candidates = [];
    try { candidates.push(typeof self !== "undefined" ? self : null); } catch (e) {}
    try { candidates.push(typeof globalThis !== "undefined" ? globalThis : null); } catch (e) {}
    try { candidates.push(typeof window !== "undefined" ? window : null); } catch (e) {}
    for (const root of candidates) {
      const api = safeGet(root, "DBShared");
      if (api && typeof api === "object") return api;
    }
    return {};
  }

  function normalizeHostFallback(input) {
    let s = input === null || input === undefined ? "" : String(input);
    s = s.trim().toLowerCase();
    if (!s) return "";
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    s = s.split("#")[0].split("?")[0].split("/")[0];
    const at = s.lastIndexOf("@");
    if (at !== -1) s = s.slice(at + 1);
    return s.replace(/:\d+$/, "").replace(/\.+$/, "").replace(/^www\./, "");
  }

  function normalizeHost(input) {
    const fn = safeGet(sharedApi(), "normalizeHost");
    if (typeof fn === "function") {
      try {
        const out = fn(input);
        if (typeof out === "string") return out;
      } catch (e) { /* fall through to the local copy */ }
    }
    try {
      return normalizeHostFallback(input);
    } catch (e) {
      return "";
    }
  }

  function hostMatchesBlockedDomain(host, domain) {
    try {
      const h = normalizeHost(host);
      const d = normalizeHost(domain);
      if (!h || !d) return false;
      const fn = safeGet(sharedApi(), "hostMatchesDomain");
      if (typeof fn === "function") {
        try {
          return !!fn(h, d);
        } catch (e) { /* fall through to the local check */ }
      }
      return h === d || h.slice(-(d.length + 1)) === "." + d;
    } catch (e) {
      return false;
    }
  }

  function countOf(counts, key) {
    try {
      const n = Number(counts ? counts[key] : 0);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch (e) {
      return 0;
    }
  }

  const RuleBasedClassifier = {
    // Never rejects: a broken page context or a broken DBShared must
    // degrade to "no rule triggered", not kill the caller's apply chain.
    async classify(pageContext) {
      try {
        const reasons = [];
        let level = 0;
        const host = (pageContext && pageContext.hostname) || "";
        const blocked = pageContext && Array.isArray(pageContext.blockedDomains)
          ? pageContext.blockedDomains
          : [];
        if (blocked.some((d) => hostMatchesBlockedDomain(host, d))) {
          reasons.push("domain is in the blocked list");
          level = 3; // MAX
        }
        const counts = (pageContext && pageContext.counts) || {};
        if (level === 0 && countOf(counts, "videos") > 3) {
          reasons.push("many videos on page");
          level = 2;
        }
        if (level === 0 && countOf(counts, "images") > 40) {
          reasons.push("many images on page");
          level = 1;
        }
        if (reasons.length === 0) reasons.push("no rule triggered");
        return { level, reasons };
      } catch (e) {
        return { level: 0, reasons: ["classifier fallback"] };
      }
    },
  };

  function getClassifier(mode) {
    return RuleBasedClassifier;
  }

  const api = { getClassifier, RuleBasedClassifier };

  function publish(root) {
    if (!root || (typeof root !== "object" && typeof root !== "function")) return;
    try {
      root.DopamineClassifier = api;
      return;
    } catch (e) { /* non-writable / getter-only: try defineProperty */ }
    try {
      Object.defineProperty(root, "DopamineClassifier", {
        value: api,
        writable: true,
        configurable: true,
      });
    } catch (e) { /* keep whatever usable API is already there */ }
  }

  const roots = [];
  try { if (typeof window !== "undefined") roots.push(window); } catch (e) {}
  try { if (typeof globalThis !== "undefined") roots.push(globalThis); } catch (e) {}
  try { if (typeof self !== "undefined") roots.push(self); } catch (e) {}
  for (const root of roots) {
    if (roots.indexOf(root) === roots.lastIndexOf(root) || safeGet(root, "DopamineClassifier") !== api) {
      publish(root);
    }
  }
})();
