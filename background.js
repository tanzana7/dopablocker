// background.js - service worker
importScripts("shared.js");

(function () {
  "use strict";

  const S = self.DBShared;
  const DBLog = (self.DBLog && typeof self.DBLog.log === "function") ? self.DBLog : { log: function () {} };
  const clampLevel = S.clampLevel;
  const normalizeHost = S.normalizeHost;
  const normalizeDomains = S.normalizeDomains;
  const splitDomains = S.splitDomains;
  const normalizeOverrides = S.normalizeOverrides;
  const levelForHost = S.levelForHost;
  const hostMatchesDomain = S.hostMatchesDomain;
  const normalizeCustomSettings = S.normalizeCustomSettings || ((o) => (o || {}));
  const mergeCustomSettings = S.mergeCustomSettings || ((g, s) => Object.assign({}, normalizeCustomSettings(g), s || {}));
  const normalizeSiteCustomSettings = S.normalizeSiteCustomSettings || ((m) => (m || {}));
  const findOverrideForHost = S.findOverrideForHost || ((o, h) => {
    const k = normalizeHost(h);
    if (o && typeof o[k] === "number") return { key: k, level: clampLevel(o[k], 0) };
    return null;
  });
  const syntheticLevelFromFeatures = S.syntheticLevelFromFeatures || ((o) => {
    const cs = normalizeCustomSettings(o);
    if (cs.imageRemove || cs.videoCanvasBlock || cs.webglDisable) return 3;
    if (cs.imageFrame || cs.mediaMute) return 2;
    if (cs.mono || cs.favicon || cs.animStop || cs.shortsBlock) return 1;
    return 0;
  });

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

  const RULE_KEYS = ["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "blockedDomains", "siteBlockerEnabled", "mode", "customSettings", "classifierMode"];
  const SETTINGS_KEYS = ["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "blockedDomains", "siteBlockerEnabled", "mode", "customSettings", "classifierMode"];

  // Model results are cached per host by content.js (modelCap_<host>). The
  // model only lowers the effective level, so the blocker must use the same cap.
  const MODEL_CAP_TTL_MS = 10 * 60 * 1000;
  async function sessionGet(keys) {
    return new Promise((resolve) => {
      try { chrome.storage.session.get(keys, (r) => resolve(r || {})); } catch (e) { resolve({}); }
    });
  }
  async function readModelCaps() {
    const all = await new Promise((resolve) => {
      try {
        chrome.storage.session.get(null, (r) => {
          if (chrome.runtime.lastError) {
            try { DBLog.log("error", "", { where: "session.get", message: chrome.runtime.lastError.message }); } catch (e) {}
            resolve({});
            return;
          }
          resolve(r || {});
        });
      } catch (e) {
        try { DBLog.log("error", "", { where: "session.get", message: String(e && e.message ? e.message : e) }); } catch (e2) {}
        resolve({});
      }
    });
    const caps = {};
    const now = Date.now();
    for (const k of Object.keys(all)) {
      if (k.indexOf("modelCap_") !== 0) continue;
      let host = "";
      try { host = decodeURIComponent(k.slice("modelCap_".length)); } catch (e) { continue; }
      if (!host) continue;
      const v = all[k];
      if (!v || typeof v.level !== "number" || typeof v.at !== "number") continue;
      if (now - v.at > MODEL_CAP_TTL_MS) continue;
      caps[host] = clampLevel(v.level, 0);
    }
    return caps;
  }

  function settingsOf(data) {
    return {
      enabled: data.enabled !== false,
      mode: data.mode === "custom" ? "custom" : "level",
      classifierMode: data.classifierMode === "model" ? "model" : "rule",
      customSettings: data.customSettings,
      siteCustomSettings: normalizeSiteCustomSettings(data.siteCustomSettings),
    };
  }

  // Effective level that matches content.js: custom mode uses the feature set,
  // level mode uses overrides, and model mode is capped by the model result.
  function effectiveLevelForHost(settings, host, overrides, globalLevel, caps) {
    if (!settings.enabled) return 0;
    if (settings.mode === "custom") {
      const siteCustom = (S.findSiteCustomSettingsForHost ? S.findSiteCustomSettingsForHost(settings.siteCustomSettings, host) : (settings.siteCustomSettings && settings.siteCustomSettings[host]));
      const merged = mergeCustomSettings(settings.customSettings, siteCustom);
      return syntheticLevelFromFeatures(merged);
    }
    const base = levelForHost(overrides, host, globalLevel);
    if (settings.classifierMode === "model" && caps) {
      const found = findOverrideForHost(caps, host);
      if (found) return Math.min(base, found.level);
    }
    return base;
  }

  async function getStorage(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (res) => {
          if (chrome.runtime.lastError) {
            try { DBLog.log("error", "", { where: "storage.get", message: chrome.runtime.lastError.message }); } catch (e) {}
            resolve({});
            return;
          }
          resolve(res || {});
        });
      } catch (e) {
        try { DBLog.log("error", "", { where: "storage.get", message: String(e && e.message ? e.message : e) }); } catch (e2) {}
        resolve({});
      }
    });
  }

  async function setDefaults() {
    const data = await getStorage(Object.keys(DEFAULTS));
    const patch = {};
    for (const k of Object.keys(DEFAULTS)) {
      if (data[k] === undefined) patch[k] = DEFAULTS[k];
    }
    if (Object.keys(patch).length) {
      try {
        chrome.storage.local.set(patch, () => {
          if (chrome.runtime.lastError) try { DBLog.log("error", "", { where: "storage.set", message: chrome.runtime.lastError.message }); } catch (e) {}
        });
      } catch (e) {
        try { DBLog.log("error", "", { where: "storage.set", message: String(e && e.message ? e.message : e) }); } catch (e2) {}
      }
    }
  }

  // One rebuild at a time: the storage listener and the blocked page can both
  // ask for one, and two updateDynamicRules calls must not overlap.
  let rebuildChain = Promise.resolve();
  function queueRebuild() {
    rebuildChain = rebuildChain.then(rebuildRules, rebuildRules);
    return rebuildChain;
  }

  async function rebuildRules() {
    const data = await getStorage(SETTINGS_KEYS);
    const settings = settingsOf(data);
    const enabled = settings.enabled;
    const blockerOn = data.siteBlockerEnabled !== false;
    const globalLevel = clampLevel(data.globalLevel, 0);
    const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const now = Date.now();
    const rawOverrides = normalizeOverrides(data.siteOverrides);
    const overrides = {};
    for (const k of Object.keys(rawOverrides)) {
      if (expiryMap[k] && now > expiryMap[k]) continue;
      overrides[k] = rawOverrides[k];
    }
    const filteredSiteCustom = {};
    for (const k of Object.keys(settings.siteCustomSettings || {})) {
      if (expiryMap[k] && now > expiryMap[k]) continue;
      filteredSiteCustom[k] = settings.siteCustomSettings[k];
    }
    settings.siteCustomSettings = filteredSiteCustom;
    const blockedDomains = normalizeDomains(data.blockedDomains || []);
    const caps = settings.classifierMode === "model" ? await readModelCaps() : null;
    const effLevel = (host) => effectiveLevelForHost(settings, host, overrides, globalLevel, caps);

    let existing = [];
    try {
      existing = await chrome.declarativeNetRequest.getDynamicRules();
    } catch (e) {}
    const removeIds = existing.map((r) => r.id);

    const candidateKeys = Array.from(new Set([
      ...Object.keys(overrides),
      ...Object.keys(settings.siteCustomSettings || {}),
      ...(caps ? Object.keys(caps) : []),
    ]));
    const addRules = [];
    const seenTargets = new Set();
    if (enabled && blockerOn) {
      let id = 1;
      for (const domain of blockedDomains) {
        // A blocked domain is blocked when its own effective level is MAX.
        // An override on a subdomain can also raise it to MAX (raise only).
        const targets = [];
        if (effLevel(domain) >= 3) {
          targets.push(domain);
        } else {
          for (const key of candidateKeys) {
            if (key === domain) continue;
            if (!hostMatchesDomain(key, domain)) continue;
            if (effLevel(key) >= 3) targets.push(key);
          }
        }
        for (const target of targets) {
          if (seenTargets.has(target)) continue;
          seenTargets.add(target);
          // A subdomain with a lower effective level must escape the rule,
          // or the user is sent back to blocked.html in a loop.
          const excluded = candidateKeys.filter((key) =>
            key !== target && hostMatchesDomain(key, target) && effLevel(key) < 3
          );
          const condition = {
            urlFilter: "||" + target + "^",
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
    }

    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: removeIds,
        addRules: addRules,
      });
      try { chrome.storage.local.remove("dnrError"); } catch (e) {}
    } catch (e) {
      console.error("DNR update failed", e);
      try { chrome.storage.local.set({ dnrError: String(e && e.message ? e.message : e) }); } catch (e2) {}
      try { DBLog.log("error", "", { where: "dnr.update", message: String(e && e.message ? e.message : e) }); } catch (e3) {}
    }
  }

  // ---------- Original URL of a blocked tab ----------
  // chrome.storage.session is the source of truth. An in-memory cache was
  // removed because it could disagree with session after a worker restart.
  function blockedKey(tabId) {
    return "blockedUrl_" + tabId;
  }
  function rememberBlockedUrl(tabId, url) {
    sessionSet({ [blockedKey(tabId)]: url });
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
    try {
      const tracked = ["globalLevel", "siteOverrides", "mode", "customSettings", "siteBlockerEnabled", "classifierMode"];
      const changed = tracked.filter((k) => Object.prototype.hasOwnProperty.call(changes, k));
      if (changed.length) {
        const details = {};
        for (const k of changed) details[k] = changes[k].newValue;
        DBLog.log("settings_change", "", details);
      }
    } catch (e) {}
    queueBlockerTabs();
  });

  // Rebuild rules and make open tabs match the current settings: redirect
  // blocked tabs to blocked.html, and send blocked.html tabs back to their
  // original URL when the level drops, the blocker turns off, or the
  // extension is disabled.
  let blockerChain = Promise.resolve();
  function queueBlockerTabs() {
    blockerChain = blockerChain.then(reconcileBlockerTabs, reconcileBlockerTabs);
    return blockerChain;
  }

  let reconcileGen = 0;
  async function reconcileBlockerTabs() {
    const myGen = ++reconcileGen;
    try {
      await queueRebuild();
      if (myGen !== reconcileGen) return;
      const data = await getStorage(SETTINGS_KEYS);
      if (myGen !== reconcileGen) return;
      const settings = settingsOf(data);
      const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
      const now = Date.now();
      const rawOverrides = normalizeOverrides(data.siteOverrides);
      const overrides = {};
      for (const k of Object.keys(rawOverrides)) {
        if (expiryMap[k] && now > expiryMap[k]) continue;
        overrides[k] = rawOverrides[k];
      }
      const filteredSiteCustom = {};
      for (const k of Object.keys(settings.siteCustomSettings || {})) {
        if (expiryMap[k] && now > expiryMap[k]) continue;
        filteredSiteCustom[k] = settings.siteCustomSettings[k];
      }
      settings.siteCustomSettings = filteredSiteCustom;
      const active = settings.enabled && data.siteBlockerEnabled !== false;
      const blockedUrl = chrome.runtime.getURL("blocked.html");
      const blockedDomains = normalizeDomains(data.blockedDomains || []);
      const globalLevel = clampLevel(data.globalLevel, 0);
      const caps = settings.classifierMode === "model" ? await readModelCaps() : null;
      if (myGen !== reconcileGen) return;
      const shouldBlock = (host) => {
        if (!active || !host) return false;
        if (!blockedDomains.some((d) => hostMatchesDomain(host, d))) return false;
        return effectiveLevelForHost(settings, host, overrides, globalLevel, caps) >= 3;
      };

      const tabs = await new Promise((resolve) => {
        try { chrome.tabs.query({}, (list) => resolve(list || [])); } catch (e) { resolve([]); }
      });
      for (const tab of tabs) {
        if (myGen !== reconcileGen) return;
        if (!tab || typeof tab.id !== "number") continue;
        // tabs.get failure: skip this tab.
        let tabInfo = null;
        try { tabInfo = await new Promise((resolve) => { try { chrome.tabs.get(tab.id, (r) => resolve(r || null)); } catch (e) { resolve(null); } }); } catch (e) { tabInfo = null; }
        if (!tabInfo) continue;
        let currentUrl = (typeof tabInfo.url === "string") ? tabInfo.url : tab.url;
        if (typeof currentUrl !== "string") continue;

        if (currentUrl.indexOf(blockedUrl) === 0) {
          const res = await sessionGet([blockedKey(tab.id)]);
          if (myGen !== reconcileGen) return;
          const orig = res[blockedKey(tab.id)];
          if (!orig) continue;
          let host = "";
          try { host = normalizeHost(new URL(orig).hostname); } catch (e) { continue; }
          if (shouldBlock(host)) continue;
          // Re-check URL immediately before updating.
          let latest = null;
          try { latest = await new Promise((resolve) => { try { chrome.tabs.get(tab.id, (r) => resolve(r || null)); } catch (e) { resolve(null); } }); } catch (e) { latest = null; }
          if (!latest || latest.url !== currentUrl) continue;
          await sessionRemove([blockedKey(tab.id)]);
          try { chrome.tabs.update(tab.id, { url: orig }, () => { void chrome.runtime.lastError; }); } catch (e) {}
        } else if (active && new RegExp('^https?://').test(currentUrl)) {
          let host = "";
          try { host = normalizeHost(new URL(currentUrl).hostname); } catch (e) { continue; }
          if (!shouldBlock(host)) continue;
          let latest = null;
          try { latest = await new Promise((resolve) => { try { chrome.tabs.get(tab.id, (r) => resolve(r || null)); } catch (e) { resolve(null); } }); } catch (e) { latest = null; }
          if (!latest || latest.url !== currentUrl) continue;
          await sessionSet({ [blockedKey(tab.id)]: currentUrl });
          try { chrome.tabs.update(tab.id, { url: blockedUrl }, () => { void chrome.runtime.lastError; }); } catch (e) {}
        }
      }
    } catch (e) {
      try { DBLog.log("error", "", { where: "reconcileBlockerTabs", message: String(e && e.message ? e.message : e) }); } catch (e2) {}
    }
  }

  // Store the original URL before the DNR redirect replaces it.
  try {
    chrome.webNavigation.onBeforeNavigate.addListener((details) => {
      if (details.frameId !== 0) return;
      let host = "";
      try { host = normalizeHost(new URL(details.url).hostname); } catch (e) {}
      if (!host) return;
      if (details.url.indexOf(chrome.runtime.getURL("blocked.html")) === 0) return;
      getStorage(SETTINGS_KEYS).then(async (data) => {
        const settings = settingsOf(data);
        if (!settings.enabled || data.siteBlockerEnabled === false) return;
        const blockedDomains = normalizeDomains(data.blockedDomains || []);
        // The DNR filter also covers subdomains, so match them here too.
        if (!blockedDomains.some((d) => hostMatchesDomain(host, d))) return;
        const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
        const now = Date.now();
        const rawOverrides = normalizeOverrides(data.siteOverrides);
        const overrides = {};
        for (const k of Object.keys(rawOverrides)) {
          if (expiryMap[k] && now > expiryMap[k]) continue;
          overrides[k] = rawOverrides[k];
        }
        const globalLevel = clampLevel(data.globalLevel, 0);
        const caps = settings.classifierMode === "model" ? await readModelCaps() : null;
        if (effectiveLevelForHost(settings, host, overrides, globalLevel, caps) < 3) return;
        rememberBlockedUrl(details.tabId, details.url);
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
      queueBlockerTabs().then(
        () => sendResponse({ ok: true }),
        () => sendResponse({ ok: false })
      );
      return true;
    }

    // Model classification runs here so page CSP/CORS do not affect it.
    if (msg.type === "classifyPage") {
      (async () => {
        const classifyStartedAt = Date.now();
        try {
          const d = await getStorage(["adaptionApiKey", "adaptionModel", "adaptionStackId", "stackId", "model"]);
          const key = d.adaptionApiKey;
          if (!key) { try { DBLog.log("model_classify", normalizeHost((() => { try { return new URL(msg.url || "").hostname; } catch (e) { return ""; } })()), { ok: false, reason: "no key", durationMs: Date.now() - classifyStartedAt }); } catch (e) {} sendResponse({ ok: false, reason: "no key" }); return; }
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
            "title: " + JSON.stringify(String(msg.title || "").slice(0, 200)) + "\n" +
            "images: " + Number((msg.counts && msg.counts.images) || 0) + "\n" +
            "videos: " + Number((msg.counts && msg.counts.videos) || 0) + "\n" +
            "canvases: " + Number((msg.counts && msg.counts.canvases) || 0);

          const res = await fetch("https://api.prod.adaptionlabs.ai/api/v1/responses", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
            body: JSON.stringify({ model: model, input: prompt, max_output_tokens: 200, temperature: 0 }),
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) {
            try { DBLog.log("model_classify", host, { ok: false, reason: "http " + res.status, durationMs: Date.now() - classifyStartedAt }); } catch (e) {}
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
            try { DBLog.log("model_classify", host, { ok: false, reason: "no level in response", durationMs: Date.now() - classifyStartedAt }); } catch (e) {}
            sendResponse({ ok: false, reason: "no level in response" });
            return;
          }
          level = clampLevel(level, 0);
          try { DBLog.log("model_classify", host, { ok: true, level: level, durationMs: Date.now() - classifyStartedAt }); } catch (e) {}
          sendResponse({ ok: true, level: level, reason: String(text).slice(0, 200) });
        } catch (e) {
          try { DBLog.log("model_classify", normalizeHost((() => { try { return new URL(msg.url || "").hostname; } catch (err) { return ""; } })()), { ok: false, reason: String(e && e.message ? e.message : e), durationMs: Date.now() - classifyStartedAt }); } catch (e2) {}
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
      chrome.storage.session.get([blockedKey(tabId)], (res) => {
        if (chrome.runtime.lastError) {
          sendResponse({ url: null, error: chrome.runtime.lastError.message || String(chrome.runtime.lastError) });
          return;
        }
        sendResponse({ url: (res && res[blockedKey(tabId)]) || null });
      });
      return true;
    }

    return false;
  });

  // setDefaults runs only from onInstalled (see above); calling it here raced
  // with a user write of level 0 and overwrote it with the default 1.
  queueRebuild();
})();
