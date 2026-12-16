// background.js - service worker
importScripts("shared.js");

(function () {
  "use strict";

  const S = self.DBShared;
  const clampLevel = S.clampLevel;
  const normalizeHost = S.normalizeHost;
  const normalizeDomains = S.normalizeDomains;
  const splitDomains = S.splitDomains;
  const normalizeOverrides = S.normalizeOverrides;
  const levelForHost = S.levelForHost;
  const hostMatchesDomain = S.hostMatchesDomain;
  const normalizeCustomSettings = S.normalizeCustomSettings || ((o) => (o || {}));

  const DEFAULTS = {
    enabled: true,
    globalLevel: 1,
    siteOverrides: {},
    blockedDomains: [],
    classifierMode: "rule",
    mode: "level",
    customSettings: {},
    readingImages: true,
    siteBlockerEnabled: true,
  };

  const RULE_KEYS = ["enabled", "globalLevel", "siteOverrides", "blockedDomains", "siteBlockerEnabled"];

  async function getStorage(keys) {
    return new Promise((resolve) => {
      chrome.storage.local.get(keys, (res) => resolve(res || {}));
    });
  }

  async function setDefaults() {
    const data = await getStorage(Object.keys(DEFAULTS));
    const patch = {};
    for (const k of Object.keys(DEFAULTS)) {
      if (data[k] === undefined) patch[k] = DEFAULTS[k];
    }
    if (Object.keys(patch).length) chrome.storage.local.set(patch);
  }

  // One rebuild at a time: the storage listener and the blocked page can both
  // ask for one, and two updateDynamicRules calls must not overlap.
  let rebuildChain = Promise.resolve();
  function queueRebuild() {
    rebuildChain = rebuildChain.then(rebuildRules, rebuildRules);
    return rebuildChain;
  }

  async function rebuildRules() {
    const data = await getStorage(["enabled", "globalLevel", "siteOverrides", "blockedDomains", "siteBlockerEnabled"]);
    const enabled = data.enabled !== false;
    const blockerOn = data.siteBlockerEnabled !== false;
    const globalLevel = clampLevel(data.globalLevel, 1);
    // Override keys are normalised here, so "www.youtube.com" and "youtube.com"
    // both match the normalised blocked domain.
    const overrides = normalizeOverrides(data.siteOverrides);
    const blockedDomains = normalizeDomains(data.blockedDomains || []);

    let existing = [];
    try {
      existing = await chrome.declarativeNetRequest.getDynamicRules();
    } catch (e) {}
    const removeIds = existing.map((r) => r.id);

    const overrideKeys = Object.keys(overrides);
    const addRules = [];
    if (enabled && blockerOn) {
      let id = 1;
      for (const domain of blockedDomains) {
        const eff = levelForHost(overrides, domain, globalLevel);
        if (eff < 3) continue;
        // A subdomain with a lower override must escape the rule, or the user
        // is sent back to blocked.html in a loop after lowering the level.
        const excluded = overrideKeys.filter((key) =>
          key !== domain && hostMatchesDomain(key, domain) && overrides[key] < 3
        );
        const condition = {
          urlFilter: "||" + domain + "^",
          resourceTypes: ["main_frame"],
        };
        if (excluded.length) condition.excludedRequestDomains = excluded;
        addRules.push({
          id: id++,
          priority: 1,
          action: {
            type: "redirect",
            redirect: { url: chrome.runtime.getURL("blocked.html") },
          },
          condition: condition,
        });
      }
    }

    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: removeIds,
        addRules: addRules,
      });
    } catch (e) {
      console.error("DNR update failed", e);
    }
  }

  // ---------- Original URL of a blocked tab ----------
  // chrome.storage.session survives a sleeping service worker; a memory Map does not.
  function blockedKey(tabId) {
    return "blockedUrl_" + tabId;
  }

  function sessionGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.session.get(keys, (res) => resolve(res || {}));
      } catch (e) {
        resolve({});
      }
    });
  }

  function sessionSet(obj) {
    return new Promise((resolve) => {
      try {
        chrome.storage.session.set(obj, () => resolve());
      } catch (e) {
        resolve();
      }
    });
  }

  function sessionRemove(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.session.remove(keys, () => resolve());
      } catch (e) {
        resolve();
      }
    });
  }

  function enableSessionAccess() {
    try {
      if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.setAccessLevel === "function") {
        chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" }, () => { void chrome.runtime.lastError; });
      }
    } catch (e) {}
  }
  enableSessionAccess();

  chrome.runtime.onInstalled.addListener(() => {
    enableSessionAccess();
    setDefaults().then(queueRebuild);
  });
  chrome.runtime.onStartup.addListener(() => {
    enableSessionAccess();
    queueRebuild();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    // Content scripts and the popup touch other keys; only rebuild for ours.
    if (!RULE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(changes, k))) return;
    queueRebuild();
    if (changes.siteBlockerEnabled) {
      const on = changes.siteBlockerEnabled.newValue !== false;
      queueBlockerTabs(on);
    }
  });

  // Apply the site blocker toggle to tabs that are already open.
  let blockerChain = Promise.resolve();
  function queueBlockerTabs(on) {
    blockerChain = blockerChain.then(() => applyBlockerToTabs(on), () => applyBlockerToTabs(on));
    return blockerChain;
  }

  async function applyBlockerToTabs(on) {
    try {
      await queueRebuild();
      const data = await getStorage(["enabled", "globalLevel", "siteOverrides", "blockedDomains", "siteBlockerEnabled"]);
      const blockedUrl = chrome.runtime.getURL("blocked.html");
      const tabs = await new Promise((resolve) => {
        try { chrome.tabs.query({}, (list) => resolve(list || [])); } catch (e) { resolve([]); }
      });
      if (!on) {
        // Send tabs stuck on blocked.html back to their original URL.
        for (const tab of tabs) {
          if (!tab || typeof tab.id !== "number" || typeof tab.url !== "string") continue;
          if (tab.url.indexOf(blockedUrl) !== 0) continue;
          const res = await sessionGet([blockedKey(tab.id)]);
          const orig = res[blockedKey(tab.id)];
          if (!orig) continue;
          try { chrome.tabs.update(tab.id, { url: orig }, () => { void chrome.runtime.lastError; }); } catch (e) {}
        }
        return;
      }
      if (data.enabled === false || data.siteBlockerEnabled === false) return;
      const blockedDomains = normalizeDomains(data.blockedDomains || []);
      if (!blockedDomains.length) return;
      const overrides = normalizeOverrides(data.siteOverrides);
      const globalLevel = clampLevel(data.globalLevel, 1);
      for (const tab of tabs) {
        if (!tab || typeof tab.id !== "number" || typeof tab.url !== "string") continue;
        if (!/^https?:\/\//i.test(tab.url)) continue;
        if (tab.url.indexOf(blockedUrl) === 0) continue;
        let host = "";
        try { host = normalizeHost(new URL(tab.url).hostname); } catch (e) { continue; }
        if (!host) continue;
        if (!blockedDomains.some((d) => hostMatchesDomain(host, d))) continue;
        if (levelForHost(overrides, host, globalLevel) < 3) continue;
        await sessionSet({ [blockedKey(tab.id)]: tab.url });
        try { chrome.tabs.update(tab.id, { url: blockedUrl }, () => { void chrome.runtime.lastError; }); } catch (e) {}
      }
    } catch (e) {}
  }

  // Store the original URL before the DNR redirect replaces it.
  try {
    chrome.webNavigation.onBeforeNavigate.addListener((details) => {
      if (details.frameId !== 0) return;
      let host = "";
      try { host = normalizeHost(new URL(details.url).hostname); } catch (e) {}
      if (!host) return;
      if (details.url.indexOf(chrome.runtime.getURL("blocked.html")) === 0) return;
      getStorage(["enabled", "globalLevel", "siteOverrides", "blockedDomains", "siteBlockerEnabled"]).then((data) => {
        if (data.siteBlockerEnabled === false) return;
        const blockedDomains = normalizeDomains(data.blockedDomains || []);
        // The DNR filter also covers subdomains, so match them here too.
        if (!blockedDomains.some((d) => hostMatchesDomain(host, d))) return;
        const enabled = data.enabled !== false;
        const globalLevel = clampLevel(data.globalLevel, 1);
        const overrides = normalizeOverrides(data.siteOverrides);
        if (!enabled || levelForHost(overrides, host, globalLevel) < 3) return;
        sessionSet({ [blockedKey(details.tabId)]: details.url });
      });
    });
  } catch (e) {}

  chrome.tabs.onRemoved.addListener((tabId) => {
    sessionRemove([blockedKey(tabId)]);
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return false;

    if (msg.type === "normalizeDomains") {
      const res = splitDomains(msg.domains || msg.lines || []);
      sendResponse({ ok: true, domains: res.valid, invalid: res.invalid });
      return true;
    }

    // The blocked page waits for this before it navigates back, so the old
    // rule cannot redirect it a second time.
    if (msg.type === "rebuildRules") {
      queueRebuild().then(
        () => sendResponse({ ok: true }),
        () => sendResponse({ ok: false })
      );
      return true;
    }

    // Model classification runs here so page CSP/CORS do not affect it.
    if (msg.type === "classifyPage") {
      (async () => {
        try {
          const d = await getStorage(["adaptionApiKey", "adaptionModel", "adaptionStackId", "stackId", "model"]);
          const key = d.adaptionApiKey;
          if (!key) { sendResponse({ ok: false, reason: "no key" }); return; }
          let model = "gemma-4-31b-it";
          const stackId = d.adaptionStackId || d.stackId;
          const modelInput = d.adaptionModel || d.model;
          if (stackId) {
            const s = String(stackId).trim();
            model = (s.indexOf("stack:") === 0 || s.indexOf("stack/") === 0) ? s : ("stack:" + s);
          } else if (modelInput) {
            const m = String(modelInput).trim();
            if (m) model = m;
          }
          if (!model) model = "gemma-4-31b-it";

          let host = "";
          try { host = normalizeHost(new URL(msg.url || "").hostname); } catch (e) {}
          const prompt = "ページをドーパミン刺激の強さで分類し、推奨ブロックレベル(0〜3)をJSONのみで返してください。形式: {\"level\": number, \"reasons\": string[]}\n" +
            "hostname: " + host + "\n" +
            "title: " + (msg.title || "") + "\n" +
            "images: " + (((msg.counts && msg.counts.images) || 0)) + "\n" +
            "videos: " + (((msg.counts && msg.counts.videos) || 0)) + "\n" +
            "canvases: " + (((msg.counts && msg.counts.canvases) || 0));

          const res = await fetch("https://api.prod.adaptionlabs.ai/api/v1/responses", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
            body: JSON.stringify({ model: model, input: prompt, max_output_tokens: 200, temperature: 0 }),
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) {
            sendResponse({ ok: false, reason: "http " + res.status });
            return;
          }
          const json = await res.json();
          const text = (json && (json.output_text ||
            (json.output && json.output[0] && json.output[0].content &&
             json.output[0].content[0] && json.output[0].content[0].text))) || "";

          let level = NaN;
          const raw = String(text).trim();
          try { const j = JSON.parse(raw); if (j && j.level !== undefined) level = parseInt(j.level, 10); } catch (e) {}
          if (!isFinite(level)) {
            const m = raw.match(/\{[\s\S]*\}/);
            if (m) {
              try { const j = JSON.parse(m[0]); if (j && j.level !== undefined) level = parseInt(j.level, 10); } catch (e) {}
            }
          }
          if (!isFinite(level)) {
            if (/^\s*[0-3]\s*$/.test(raw)) level = parseInt(raw.trim(), 10);
          }
          if (!isFinite(level)) {
            sendResponse({ ok: false, reason: "no level in response" });
            return;
          }
          level = clampLevel(level, 0);
          sendResponse({ ok: true, level: level, reason: String(text).slice(0, 200) });
        } catch (e) {
          sendResponse({ ok: false, reason: String(e && e.message ? e.message : e) });
        }
      })();
      return true;
    }

    if (msg.type === "getBlockedUrl") {
      const tabId = sender && sender.tab ? sender.tab.id : msg.tabId;
      if (typeof tabId !== "number") {
        sendResponse({ url: null });
        return true;
      }
      sessionGet([blockedKey(tabId)]).then((res) => {
        sendResponse({ url: res[blockedKey(tabId)] || null });
      });
      return true;
    }

    return false;
  });

  setDefaults().then(queueRebuild);
})();
