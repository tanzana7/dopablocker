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

  const RULE_KEYS = ["enabled", "globalLevel", "siteOverrides", "siteCustomSettings", "blockedDomains", "siteBlockerEnabled", "mode", "customSettings", "classifierMode"];
  const SETTINGS_KEYS = ["enabled", "globalLevel", "siteOverrides", "siteCustomSettings", "blockedDomains", "siteBlockerEnabled", "mode", "customSettings", "classifierMode"];

  // Model results are cached per host by content.js (modelCap_<host>). The
  // model only lowers the effective level, so the blocker must use the same cap.
  const MODEL_CAP_TTL_MS = 10 * 60 * 1000;
  async function sessionGet(keys) {
    return new Promise((resolve) => {
      try { chrome.storage.session.get(keys, (r) => resolve(r || {})); } catch (e) { resolve({}); }
    });
  }
  async function readModelCaps() {
    const res = await sessionGet(["modelCaps"]);
    const all = (res && res.modelCaps) || {};
    const caps = {};
    const now = Date.now();
    for (const k of Object.keys(all)) {
      const v = all[k];
      if (!v || typeof v.level !== "number" || typeof v.at !== "number") continue;
      if (now - v.at > MODEL_CAP_TTL_MS) continue;
      caps[k] = clampLevel(v.level, 0);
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
      const merged = mergeCustomSettings(settings.customSettings, settings.siteCustomSettings && settings.siteCustomSettings[host]);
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
    const data = await getStorage(SETTINGS_KEYS);
    const settings = settingsOf(data);
    const enabled = settings.enabled;
    const blockerOn = data.siteBlockerEnabled !== false;
    const globalLevel = clampLevel(data.globalLevel, 1);
    // Override keys are normalised here, so "www.youtube.com" and "youtube.com"
    // both match the normalised blocked domain.
    const overrides = normalizeOverrides(data.siteOverrides);
    const blockedDomains = normalizeDomains(data.blockedDomains || []);
    const caps = settings.classifierMode === "model" ? await readModelCaps() : null;
    const effLevel = (host) => effectiveLevelForHost(settings, host, overrides, globalLevel, caps);

    let existing = [];
    try {
      existing = await chrome.declarativeNetRequest.getDynamicRules();
    } catch (e) {}
    const removeIds = existing.map((r) => r.id);

    const overrideKeys = Object.keys(overrides);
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
          for (const key of overrideKeys) {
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
          const excluded = overrideKeys.filter((key) =>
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
    }
  }

  // ---------- Original URL of a blocked tab ----------
  // chrome.storage.session survives a sleeping service worker; a memory Map does not.
  // Keep an in-memory cache too, so blocked.html can read the URL before the
  // async session write finishes.
  const blockedUrlMemory = new Map();
  function blockedKey(tabId) {
    return "blockedUrl_" + tabId;
  }
  function rememberBlockedUrl(tabId, url) {
    blockedUrlMemory.set(tabId, url);
    sessionSet({ [blockedKey(tabId)]: url });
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

  async function reconcileBlockerTabs() {
    try {
      await queueRebuild();
      const data = await getStorage(SETTINGS_KEYS);
      const settings = settingsOf(data);
      const active = settings.enabled && data.siteBlockerEnabled !== false;
      const blockedUrl = chrome.runtime.getURL("blocked.html");
      const blockedDomains = normalizeDomains(data.blockedDomains || []);
      const overrides = normalizeOverrides(data.siteOverrides);
      const globalLevel = clampLevel(data.globalLevel, 1);
      const caps = settings.classifierMode === "model" ? await readModelCaps() : null;
      const shouldBlock = (host) => {
        if (!active || !host) return false;
        if (!blockedDomains.some((d) => hostMatchesDomain(host, d))) return false;
        return effectiveLevelForHost(settings, host, overrides, globalLevel, caps) >= 3;
      };
      const tabs = await new Promise((resolve) => {
        try { chrome.tabs.query({}, (list) => resolve(list || [])); } catch (e) { resolve([]); }
      });
      for (const tab of tabs) {
        if (!tab || typeof tab.id !== "number" || typeof tab.url !== "string") continue;
        const freshData = await getStorage(SETTINGS_KEYS);
        const freshSettings = settingsOf(freshData);
        const freshActive = freshSettings.enabled && freshData.siteBlockerEnabled !== false;
        const freshBlockedDomains = normalizeDomains(freshData.blockedDomains || []);
        const freshOverrides = normalizeOverrides(freshData.siteOverrides);
        const freshGlobalLevel = clampLevel(freshData.globalLevel, 1);
        const freshCaps = freshSettings.classifierMode === "model" ? await readModelCaps() : null;
        const freshShouldBlock = (host) => {
          if (!freshActive || !host) return false;
          if (!freshBlockedDomains.some((d) => hostMatchesDomain(host, d))) return false;
          return effectiveLevelForHost(freshSettings, host, freshOverrides, freshGlobalLevel, freshCaps) >= 3;
        };
        if (tab.url.indexOf(blockedUrl) === 0) {
          let orig = blockedUrlMemory.get(tab.id);
          if (!orig) {
            const res = await sessionGet([blockedKey(tab.id)]);
            orig = res[blockedKey(tab.id)];
            if (orig) blockedUrlMemory.set(tab.id, orig);
          }
          if (!orig) continue;
          let host = "";
          try { host = normalizeHost(new URL(orig).hostname); } catch (e) {}
          if (freshShouldBlock(host)) continue;
          await sessionRemove([blockedKey(tab.id)]);
          try { chrome.tabs.update(tab.id, { url: orig }, () => { void chrome.runtime.lastError; }); } catch (e) {}
        } else if (freshActive && /^https?:\/\//i.test(tab.url)) {
          let host = "";
          try { host = normalizeHost(new URL(tab.url).hostname); } catch (e) { continue; }
          if (!freshShouldBlock(host)) continue;
          await sessionSet({ [blockedKey(tab.id)]: tab.url });
          try { chrome.tabs.update(tab.id, { url: blockedUrl }, () => { void chrome.runtime.lastError; }); } catch (e) {}
        }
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
      getStorage(SETTINGS_KEYS).then(async (data) => {
        const settings = settingsOf(data);
        if (!settings.enabled || data.siteBlockerEnabled === false) return;
        const blockedDomains = normalizeDomains(data.blockedDomains || []);
        // The DNR filter also covers subdomains, so match them here too.
        if (!blockedDomains.some((d) => hostMatchesDomain(host, d))) return;
        const globalLevel = clampLevel(data.globalLevel, 1);
        const overrides = normalizeOverrides(data.siteOverrides);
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
      if (blockedUrlMemory.has(tabId)) {
        sendResponse({ url: blockedUrlMemory.get(tabId) });
        return true;
      }
      sessionGet([blockedKey(tabId)]).then((res) => {
        const u = res[blockedKey(tabId)] || null;
        if (u) blockedUrlMemory.set(tabId, u);
        sendResponse({ url: u });
      });
      return true;
    }

    return false;
  });

  setDefaults().then(queueRebuild);
})();
