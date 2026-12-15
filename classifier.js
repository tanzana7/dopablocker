// classifier.js
// Pluggable classifier interface for "is this a dopamine-heavy page?".
// MVP ships a rule-based implementation. A future model-based implementation
// can replace it without changing callers, as long as it implements:
//   async classify(pageContext) => { level: number, reasons: string[] }
// pageContext: { url, hostname, title, counts: { images, videos, canvases, ... } }

const RuleBasedClassifier = {
  async classify(pageContext) {
    const reasons = [];
    let level = 0;
    const host = (pageContext && pageContext.hostname) || "";
    const blocked = (pageContext && pageContext.blockedDomains) || [];
    if (blocked.indexOf(host) !== -1) {
      reasons.push("domain is in the blocked list");
      level = 4; // MAX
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
    const host = (pageContext && pageContext.hostname) || "";
    const title = (pageContext && pageContext.title) || "";
    const counts = (pageContext && pageContext.counts) || {};
    const images = counts.images || 0;
    const videos = counts.videos || 0;
    const canvases = counts.canvases || 0;

    // Read credentials from storage (never hard-coded).
    let apiKey = "";
    let model = "";
    try {
      const data = await new Promise((resolve) => {
        try {
          chrome.storage.local.get(["adaptionApiKey", "adaptionModel"], (r) => resolve(r || {}));
        } catch (e) {
          resolve({});
        }
      });
      apiKey = (data && data.adaptionApiKey) ? String(data.adaptionApiKey) : "";
      model = (data && data.adaptionModel) ? String(data.adaptionModel) : "";
    } catch (e) {}

    if (!apiKey) {
      const r = await RuleBasedClassifier.classify(pageContext);
      const reasons = (Array.isArray(r.reasons) ? r.reasons.slice() : []).concat(
        "Adaption API key not configured; fell back to rule classifier"
      );
      return { level: r.level, reasons };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const input =
        "ページをドーパミン刺激の強さで分類し、推奨ブロックレベル(0〜4)をJSONのみで返してください。形式: {\"level\": number, \"reasons\": string[]}\n" +
        "hostname: " + host + "\n" +
        "title: " + title + "\n" +
        "images: " + images + "\n" +
        "videos: " + videos + "\n" +
        "canvases: " + canvases;
      const res = await fetch("https://api.prod.adaptionlabs.ai/api/v1/responses", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: model || "gemma-4-31b-it",
          input: input,
          max_output_tokens: 200,
          temperature: 0,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();

      let text = "";
      if (data && typeof data.output_text === "string") {
        text = data.output_text;
      } else if (Array.isArray(data && data.output)) {
        const parts = [];
        for (const o of data.output) {
          if (o && Array.isArray(o.content)) {
            for (const c of o.content) {
              if (c && typeof c.text === "string") parts.push(c.text);
            }
          }
        }
        text = parts.join("");
      }

      const m = text.match(/\{[\s\S]*\}/);
      if (!m) throw new Error("no JSON in response");
      const parsed = JSON.parse(m[0]);
      let level = parsed && parsed.level;
      if (typeof level !== "number") level = parseInt(level, 10);
      if (!isFinite(level)) level = 0;
      level = Math.max(0, Math.min(4, Math.round(level)));
      const reasons = Array.isArray(parsed && parsed.reasons)
        ? parsed.reasons.map((r) => String(r))
        : [];
      return { level, reasons };
    } catch (e) {
      clearTimeout(timer);
      const r = await RuleBasedClassifier.classify(pageContext);
      const reasons = (Array.isArray(r.reasons) ? r.reasons.slice() : []).concat(
        "Adaption request failed (" + (e && e.message ? e.message : e) + "); fell back to rule classifier"
      );
      return { level: r.level, reasons };
    }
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
