// classifier.js
// Pluggable classifier interface for "is this a dopamine-heavy page?".
// MVP ships a rule-based implementation. A future model-based implementation
// can replace it without changing callers, as long as it implements:
//   async classify(pageContext) => { level: number, reasons: string[] }
// pageContext: { url, hostname, counts: { images, videos, canvases, ... } }

// IIFE: this file is re-injected into tabs that may already have a copy
// (orphan/stale-tab recovery, or recovery racing the manifest's own
// document_idle injection). Top-level const declarations would throw
// "Identifier 'SharedApi' has already been declared" on the second load,
// reported at line 1 in chrome://extensions. Keep every declaration
// scoped; only DopamineClassifier is published.
(function () {
  "use strict";

  const SharedApi = (typeof self !== "undefined" && self.DBShared) || (typeof globalThis !== "undefined" && globalThis.DBShared) || {};

  function hostMatchesBlockedDomain(host, domain) {
    const h = SharedApi.normalizeHost ? SharedApi.normalizeHost(host) : String(host || "").toLowerCase();
    if (SharedApi.hostMatchesDomain) return SharedApi.hostMatchesDomain(h, domain);
    const d = SharedApi.normalizeHost ? SharedApi.normalizeHost(domain) : String(domain || "").toLowerCase();
    if (!h || !d) return false;
    return h === d || h.slice(-(d.length + 1)) === "." + d;
  }

  const RuleBasedClassifier = {
    async classify(pageContext) {
      const reasons = [];
      let level = 0;
      const host = (pageContext && pageContext.hostname) || "";
      const blocked = (pageContext && pageContext.blockedDomains) || [];
      if (blocked.some((d) => hostMatchesBlockedDomain(host, d))) {
        reasons.push("domain is in the blocked list");
        level = 3; // MAX
      }
      const counts = (pageContext && pageContext.counts) || {};
      if (level === 0 && (counts.videos || 0) > 3) {
        reasons.push("many videos on page");
        level = 2;
      }
      if (level === 0 && (counts.images || 0) > 40) {
        reasons.push("many images on page");
        level = 1;
      }
      if (reasons.length === 0) reasons.push("no rule triggered");
      return { level, reasons };
    },
  };

  function getClassifier(mode) {
    return RuleBasedClassifier;
  }

  const api = { getClassifier, RuleBasedClassifier };
  if (typeof window !== "undefined") {
    window.DopamineClassifier = api;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.DopamineClassifier = api;
  }
})();
