// classifier.js
// Pluggable classifier interface for "is this a dopamine-heavy page?".
// MVP ships a rule-based implementation. A future model-based implementation
// can replace it without changing callers, as long as it implements:
//   async classify(pageContext) => { level: number, reasons: string[] }
// pageContext: { url, hostname, counts: { images, videos, canvases, ... } }

const RuleBasedClassifier = {
  async classify(pageContext) {
    const reasons = [];
    let level = 0;
    const host = (pageContext && pageContext.hostname) || "";
    const blocked = (pageContext && pageContext.blockedDomains) || [];
    if (blocked.indexOf(host) !== -1) {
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

const ModelClassifier = {
  async classify(pageContext) {
    return { level: 0, reasons: ["model classifier not implemented"] };
  },
};

function getClassifier(mode) {
  if (mode === "model") return ModelClassifier;
  return RuleBasedClassifier;
}

const api = { getClassifier, RuleBasedClassifier, ModelClassifier };
if (typeof window !== "undefined") {
  window.DopamineClassifier = api;
}
if (typeof globalThis !== "undefined") {
  globalThis.DopamineClassifier = api;
}
