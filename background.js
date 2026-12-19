// background.js - service worker
importScripts("shared.js", "llm-text-filter.js");

(function () {
  "use strict";

  const S = self.DBShared;
  const DBLog = (self.DBLog && typeof self.DBLog.log === "function") ? self.DBLog : { log: function () {} };
  const LLM = self.DBLLMTextFilter;
  const clampLevel = S.clampLevel;
  const normalizeHost = S.normalizeHost;
  const normalizeDomains = S.normalizeDomains;
  const splitDomains = S.splitDomains;
  const normalizeOverrides = S.normalizeOverrides;
  const levelForHost = S.levelForHost;
  const hostMatchesDomain = S.hostMatchesDomain;
  const normalizeCustomSettings = S.normalizeCustomSettings || ((o) => (o || {}));
  const normalizeSiteCustomSettings = S.normalizeSiteCustomSettings || ((m) => (m || {}));
  const findSiteCustomSettingsForHost = S.findSiteCustomSettingsForHost || ((m, h) => {
    const k = normalizeHost(h);
    const v = k && m ? m[k] : null;
    return (v && typeof v === "object") ? v : null;
  });
  const normalizeDisabledSites = S.normalizeDisabledSites || ((m) => (m || {}));
  const isHostDisabled = S.isHostDisabled || ((m, h) => {
    const k = normalizeHost(h);
    return !!(k && m && m[k] === true);
  });
  const normalizeSiteCustomModes = S.normalizeSiteCustomModes || ((m) => (m || {}));
  const isSiteCustomMode = S.isSiteCustomMode || ((m, h) => {
    const k = normalizeHost(h);
    return !!(k && m && m[k] === true);
  });
  const findOverrideForHost = S.findOverrideForHost || ((o, h) => {
    const k = normalizeHost(h);
    if (o && typeof o[k] === "number") return { key: k, level: clampLevel(o[k], 0) };
    return null;
  });
  const syntheticLevelFromFeatures = S.syntheticLevelFromFeatures || ((o) => {
    const cs = normalizeCustomSettings(o);
    if (cs.imageRemove || cs.videoCanvasBlock || cs.webglDisable) return 3;
    if (cs.imageFrame || cs.mediaMute) return 2;
    if (cs.mono || cs.favicon || cs.animStop || cs.shortsBlock || cs.badgeHide || cs.scrollStop || cs.shortsHide) return 1;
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
    readingImages: false,
    readingImagesDefaultOffV1: true,
    siteBlockerEnabled: true,
    disabledSites: {},
    powerDefaultOnV2: true,
    siteCustomModes: {},
    escapeOverrides: {},
    textFilterEnabled: false,
    textFilterPreset: LLM.DEFAULT_PRESET,
  };

  const RULE_KEYS = ["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "escapeOverrides", "blockedDomains", "siteBlockerEnabled", "mode", "customSettings", "classifierMode"];
  const SETTINGS_KEYS = ["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "escapeOverrides", "blockedDomains", "siteBlockerEnabled", "mode", "customSettings", "classifierMode"];

  // Model results are cached per host by content.js (modelCap_<host>). The
  // model only lowers the effective level, so the blocker must use the same cap.
  const MODEL_CAP_TTL_MS = 10 * 60 * 1000;
  async function sessionGet(keys) {
    return new Promise((resolve) => {
      try { chrome.storage.session.get(keys, (r) => resolve(r || {})); } catch (e) { resolve({}); }
    });
  }
  async function readModelCaps() {
    const data = await sessionGet(["modelCaps"]);
    const all = (data && data.modelCaps && typeof data.modelCaps === "object") ? data.modelCaps : {};
    const caps = {};
    const now = Date.now();
    for (const host of Object.keys(all)) {
      if (!host) continue;
      const v = all[host];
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
      disabledSites: normalizeDisabledSites(data.disabledSites),
      siteCustomModes: normalizeSiteCustomModes(data.siteCustomModes),
    };
  }

  const resolveEffective = S.resolveEffective;

  // Effective level that matches content.js. shared.js resolveEffective owns
  // the whole calculation, including how a model cap lowers level-driven paths.
  function effectiveLevelForHost(data, host, caps) {
    return resolveEffective(Object.assign({}, data || {}, { modelCaps: caps || {} }), host, Date.now()).level;
  }

  // A model result can only change the outcome when the level is driven by the
  // user's level and is nonzero; an override or escape already decides the page.
  function canClassifyPage(data, host) {
    if (!host) return true;
    const res = resolveEffective(data || {}, host, Date.now());
    return !!(res && res.levelDriven && res.level > 0);
  }

  // Drop model caps that outlived their TTL. Session caps are invisible to the
  // DNR rule set once stale, so leaving them makes the rules disagree with the
  // level content.js computes.
  async function pruneExpiredModelCaps() {
    try {
      const all = (await sessionGet(["modelCaps"])).modelCaps;
      if (!all || typeof all !== "object") return;
      const now = Date.now();
      const next = {};
      let changed = false;
      for (const host of Object.keys(all)) {
        const v = all[host];
        if (!v || typeof v.at !== "number" || now - v.at > MODEL_CAP_TTL_MS) { changed = true; continue; }
        next[host] = v;
      }
      if (!changed) return;
      await new Promise((resolve) => { try { chrome.storage.session.set({ modelCaps: next }, () => resolve()); } catch (e) { resolve(); } });
    } catch (e) {}
  }

  // Effective level for a host, computed from a storage snapshot. Used to
  // abort text/model requests when the host's level has dropped to 0.
  async function effectiveLevelFromData(data, host) {
    if (!host) return null;
    const caps = (data && data.classifierMode === "model") ? await readModelCaps() : null;
    return effectiveLevelForHost(data, host, caps);
  }

  // Cross-context lock (popup/options/background share one name) so a
  // read-modify-write in one context cannot be overwritten by another.
  let __dbLockDepth = 0;
  async function withStorageLock(fn) {
    if (__dbLockDepth > 0) return fn();
    const run = async () => { __dbLockDepth++; try { return await fn(); } finally { __dbLockDepth--; } };
    try {
      if (typeof navigator !== "undefined" && navigator.locks && navigator.locks.request) {
        return await navigator.locks.request("dopamine-blocker-storage", run);
      }
    } catch (e) {}
    return run();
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
    if (__dbLockDepth === 0) return withStorageLock(setDefaults);
    const data = await getStorage(Object.keys(DEFAULTS));
    const patch = {};
    for (const k of Object.keys(DEFAULTS)) {
      if (data[k] === undefined) patch[k] = DEFAULTS[k];
    }
    // One-time migration (2026-12-18): site power must default to ON.
    // Earlier builds could leave a saved OFF behind (the power button was
    // pressed while debugging / its state was misread), so a site the user
    // never deliberately switched off showed OFF on first open. Clear those
    // stale OFF entries once; explicit OFF choices made after this flag is
    // set are respected as before.
    // One-time migration (2026-12-18): reading images default OFF.
    // Earlier builds stored readingImages:true by default, so MAX reading
    // view showed images while Level 2 hid them -- the stronger level was
    // weaker. Reset once; an explicit opt-in after this flag is respected.
    if (data.readingImagesDefaultOffV1 !== true) {
      patch.readingImages = false;
      patch.readingImagesDefaultOffV1 = true;
    }
    if (data.powerDefaultOnV2 !== true) {
      patch.disabledSites = {};
      patch.enabled = true;
      patch.powerDefaultOnV2 = true;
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
    const blockedDomains = normalizeDomains(data.blockedDomains || []);
    const caps = settings.classifierMode === "model" ? await readModelCaps() : null;

    let existing = [];
    try {
      existing = await chrome.declarativeNetRequest.getDynamicRules();
    } catch (e) {}
    const removeIds = existing.map((r) => r.id);

    // shared.js owns which hosts need a redirect rule and which subdomains must
    // escape it, so the background and the content scripts cannot disagree.
    const addRules = S.buildDnrRules({
      state: Object.assign({}, data, { modelCaps: caps || {} }),
      blockedDomains,
      blockedUrl: chrome.runtime.getURL("blocked.html"),
      now: Date.now(),
    });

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

  const textCacheMemory = new Map();
  const textInFlight = new Map();
  let apiKeyGeneration = 0;
  let textFilterCacheEpoch = 0;
  let lastTextFilterInvalidKey = false;
  // The stored flag loads asynchronously after a worker restart. A verdict
  // (auth success/failure, key change) that lands before that load must win:
  // the stale load must not resurrect the old value in memory, and a verdict
  // equal to the in-memory default must still be written when the stored
  // value is not known yet.
  let textFilterInvalidKeyKnown = false;
  const textFilterInvalidKeyReady = getStorage(["textFilterInvalidKey"]).then((d) => {
    if (!textFilterInvalidKeyKnown) {
      lastTextFilterInvalidKey = !!(d && d.textFilterInvalidKey);
      textFilterInvalidKeyKnown = true;
    }
  }).catch(() => {});
  function updateTextFilterInvalidKey(bad, force) {
    bad = !!bad;
    const changed = force || !textFilterInvalidKeyKnown || bad !== lastTextFilterInvalidKey;
    lastTextFilterInvalidKey = bad;
    textFilterInvalidKeyKnown = true;
    if (changed) {
      try { chrome.storage.local.set({ textFilterInvalidKey: bad }, () => { void chrome.runtime.lastError; }); } catch (e) {}
    }
  }
  let textCacheWriteChain = Promise.resolve();
  let textUsageWriteChain = Promise.resolve();
  function runTextUsage(task) {
    const run = () => task();
    const p = textUsageWriteChain.then(run, run);
    textUsageWriteChain = p.then(() => {}, () => {});
    return p;
  }
  const TEXT_CACHE_TTL_MS = 30 * 60 * 1000;
  const TEXT_CACHE_LIMIT = 1000;
  const textPacer = new LLM.Pacer({ rpm: 22 });
  const TEXT_FILTER_DAILY_LIMIT = 1000;
  async function readTextFilterUsageUnlocked() {
    const data = await getStorage(["textFilterUsage"]);
    const day = new Date().toISOString().slice(0, 10);
    const u = data && data.textFilterUsage;
    if (!u || u.day !== day || typeof u.count !== "number") return { day: day, count: 0 };
    return { day: day, count: u.count };
  }
  async function getTextFilterUsage() {
    return runTextUsage(readTextFilterUsageUnlocked);
  }
  async function addTextFilterUsage(n) {
    return runTextUsage(async () => {
      const u = await readTextFilterUsageUnlocked();
      u.count += Math.max(0, n || 0);
      await new Promise((resolve) => { try { chrome.storage.local.set({ textFilterUsage: u }, () => resolve()); } catch (e) { resolve(); } });
    });
  }
  async function tryConsumeTextFilterCredit() {
    return runTextUsage(async () => {
      const u = await readTextFilterUsageUnlocked();
      if (u.count >= TEXT_FILTER_DAILY_LIMIT) return false;
      u.count += 1;
      await new Promise((resolve) => { try { chrome.storage.local.set({ textFilterUsage: u }, () => resolve()); } catch (e) { resolve(); } });
      return true;
    });
  }

  function textCacheKey(preset, text) { return preset + "\n" + text; }
  async function hydrateTextCache() {
    const data = await sessionGet(["textFilterCache"]);
    const stored = data.textFilterCache || {};
    const now = Date.now();
    for (const [key, value] of Object.entries(stored)) {
      if (value && (value.label === 0 || value.label === 1) && typeof value.at === "number" && now - value.at < TEXT_CACHE_TTL_MS) {
        textCacheMemory.set(key, value);
      }
    }
    pruneTextCache();
  }
  function pruneTextCache() {
    const now = Date.now();
    for (const [key, value] of textCacheMemory) {
      if (!value || now - value.at >= TEXT_CACHE_TTL_MS) textCacheMemory.delete(key);
    }
    while (textCacheMemory.size > TEXT_CACHE_LIMIT) textCacheMemory.delete(textCacheMemory.keys().next().value);
  }
  async function persistTextCache() {
    textCacheWriteChain = textCacheWriteChain.then(async () => {
      pruneTextCache();
      const packed = {};
      for (const [key, value] of textCacheMemory) packed[key] = value;
      await sessionSet({ textFilterCache: packed });
    });
    return textCacheWriteChain;
  }
  async function clearTextCache() {
    await textCacheReady;
    textFilterCacheEpoch++;
    textCacheMemory.clear();
    textInFlight.clear();
    textCacheWriteChain = textCacheWriteChain.then(() => sessionRemove(["textFilterCache"]));
    await textCacheWriteChain;
  }

  function enableSessionAccess() {
    try {
      if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.setAccessLevel === "function") {
        chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" }, () => { void chrome.runtime.lastError; });
      }
    } catch (e) {}
  }
  enableSessionAccess();

  // Escape entries that carry a backup (prev) restore the site's own custom
  // settings when the escape expires. Entries without a backup (legacy) are
  // removed together with the escape's own custom set/mode: deleting only
  // the escape entry would make that custom set permanent, because
  // resolveEffective would no longer see an expiry for it. Removing all
  // three preserves the fall-through resolveEffective already applied.
  // Stale expiredEscapeNotices are pruned on every run, even when no escape
  // expired, so they cannot accumulate between expiries. Runs are
  // serialized: startup, the expiry alarm and worker wake can all ask.
  let restoreEscapesChain = Promise.resolve();
  function restoreExpiredEscapes() {
    restoreEscapesChain = restoreEscapesChain.then(restoreExpiredEscapesOnce, restoreExpiredEscapesOnce);
    return restoreEscapesChain;
  }
  async function restoreExpiredEscapesOnce() {
    if (__dbLockDepth === 0) return withStorageLock(restoreExpiredEscapesOnce);
    try {
      const data = await getStorage(["escapeOverrides", "siteOverrideExpiry", "siteOverrides", "siteCustomSettings", "siteCustomModes", "expiredEscapeNotices"]);
      const now = Date.now();
      const expiredHosts = [];
      const patch = {};

      // Old escape shapes (Prompt 51/52, Prompt 54 prev, pre-Prompt 51) are
      // rewritten into the current one first, so the expiry sweep below only
      // has to understand a single shape.
      const migrated = S.migrateLegacyEscapes(data, now);
      let current = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
      if (migrated && migrated.changed) {
        Object.assign(patch, migrated.patch || {});
        current = (patch.escapeOverrides && typeof patch.escapeOverrides === "object") ? patch.escapeOverrides : current;
        if (Array.isArray(migrated.expiredHosts)) {
          for (const x of migrated.expiredHosts) if (x && x.host) expiredHosts.push({ host: x.host, expiresAt: x.expiresAt });
        }
      }
      // The migration may itself rewrite these maps (e.g. restoring a backup),
      // so the expiry sweep must start from the patched values, not the raw ones.
      let nextEscapes = Object.assign({}, current);
      const nextCustom = Object.assign({}, normalizeSiteCustomSettings(
        Object.prototype.hasOwnProperty.call(patch, "siteCustomSettings") ? patch.siteCustomSettings : data.siteCustomSettings
      ));
      const nextModes = Object.assign({}, normalizeSiteCustomModes(
        Object.prototype.hasOwnProperty.call(patch, "siteCustomModes") ? patch.siteCustomModes : data.siteCustomModes
      ));
      let customDirty = false;
      let modesDirty = false;
      let escapesChanged = false;
      for (const k of Object.keys(current)) {
        const e = current[k];
        if (!e || typeof e.expiresAt !== "number" || now <= e.expiresAt) continue;
        if (e.prev && e.prev.has) {
          if (e.prev.settings && typeof e.prev.settings === "object") nextCustom[k] = normalizeCustomSettings(e.prev.settings); else delete nextCustom[k];
          if (e.prev.mode) nextModes[k] = true; else delete nextModes[k];
          customDirty = true;
          modesDirty = true;
        }
        // A prev-less (current-format) escape is an independent cap layer:
        // expiring it must not delete the site's own custom set/mode, which
        // may predate the escape. Legacy shapes were migrated above.
        delete nextEscapes[k];
        expiredHosts.push({ host: k, expiresAt: e.expiresAt });
        escapesChanged = true;
      }
      if (escapesChanged) patch.escapeOverrides = nextEscapes;
      if (customDirty) patch.siteCustomSettings = nextCustom;
      if (modesDirty) patch.siteCustomModes = nextModes;
      // Stash the expired fact so blocked page can still show the reason,
      // and prune notices older than a week whether or not anything expired.
      const rawNotices = (data.expiredEscapeNotices && typeof data.expiredEscapeNotices === "object") ? data.expiredEscapeNotices : {};
      const notices = Object.assign({}, rawNotices);
      const maxAge = 7 * 24 * 60 * 60 * 1000;
      let noticesChanged = false;
      for (const k of Object.keys(notices)) {
        const n = notices[k];
        const at = (n && typeof n.at === "number") ? n.at : (n && typeof n.expiresAt === "number" ? n.expiresAt : 0);
        if (!n || typeof n.expiresAt !== "number" || now - at > maxAge) { delete notices[k]; noticesChanged = true; }
      }
      for (const x of expiredHosts) { notices[x.host] = { expiresAt: x.expiresAt, at: now }; noticesChanged = true; }
      if (noticesChanged) patch.expiredEscapeNotices = notices;
      if (!Object.keys(patch).length) return;
      await new Promise((resolve) => { try { chrome.storage.local.set(patch, () => resolve()); } catch (e) { resolve(); } });
    } catch (e) {}
  }

  // --- Re-injection / takeover for orphaned or stale tabs ---
  // A tab can be unapplied three ways: its content script was orphaned by
  // an extension reload/update (sendMessage: no receiver), it still runs
  // older code than this popup/background (files replaced on disk; the
  // old instance still answers, so nothing ever replaced it), or its main
  // thread is too busy to answer in time. The old fallback only handled
  // the first, treated a timeout as final, and -- because content.js had
  // no single-instance guard -- every retry stacked another full instance
  // (observers, capture listeners, apply chains) until the page stopped
  // responding to clicks and only closing the tab recovered.
  // Now: content.js/text-filter.js/early.js each take over from the
  // previous instance, replies carry a build id so stale code is
  // detected and replaced, timeouts retry before recovering, the
  // injection claim window stops retry loops, and if recovery still
  // fails an emergency DOM cleanup strips everything of ours that could
  // cover the page, so the tab stays clickable without being closed.
  // Bump DB_BUILD together with content.js on every content-side fix.
  const DB_BUILD = "2026-12-19-observerfix1";
  const CONTENT_FILES = ["shared.js", "early.js", "readability.js", "classifier.js", "text-filter.js", "content.js"];

  function sendToTab(tabId, msg, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      setTimeout(() => finish({ status: "timeout" }), timeoutMs);
      try {
        chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }, (res) => {
          if (chrome.runtime.lastError) { finish({ status: "no-receiver" }); return; }
          finish({ status: "reply", res: res });
        });
      } catch (e) { finish({ status: "no-receiver" }); }
    });
  }

  function replyBuild(res) {
    if (!res || typeof res !== "object") return null;
    if (typeof res.build === "string") return res.build;
    if (res.info && typeof res.info.build === "string") return res.info.build;
    return null;
  }

  // Synchronous check-and-set inside the page. Popup and background both run
  // this on the page's main thread, so they cannot both claim the same tab.
  // Returns true (claimed), false (claimed recently by another context), or
  // null (scripting refused, e.g. a restricted page). windowMs 0 = permanent.
  async function claimInjection(tabId, world, key, windowMs) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return null;
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        world: world,
        func: (k, w) => {
          const now = Date.now();
          if (self[k] && (w === 0 || now - self[k] < w)) return false;
          self[k] = now;
          return true;
        },
        args: [key, windowMs],
      });
      return !!(r && r[0] && r[0].result);
    } catch (e) { return null; }
  }

  function releaseInjection(tabId, world, key) {
    try {
      const p = chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        world: world,
        func: (k) => { try { delete self[k]; } catch (e) { self[k] = 0; } },
        args: [key],
      });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }

  // Last-resort, content-script-independent cleanup: tear down any
  // registered instance, then strip every node/class of ours that could
  // cover the page or intercept clicks. Fail-open on purpose -- a page
  // that is merely unfiltered beats a page that cannot be clicked.
  async function emergencyCleanup(tabId) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return false;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        func: () => {
          try { const p = self.__dbContentInstance; if (p && p.teardown) p.teardown(); } catch (e) {}
          try { const t = self.__dbTextFilterInstance; if (t && t.teardown) t.teardown(); } catch (e) {}
          try { const a = self.__dbEarlyInstance; if (a && a.teardown) a.teardown(); } catch (e) {}
          const q = (sel) => { try { return Array.from(document.querySelectorAll(sel)); } catch (e) { return []; } };
          q(".db-mono-overlay, .db-placeholder, #db-style, #db-text-filter-style, #db-reading-style").forEach((n) => { try { n.remove(); } catch (e) {} });
          q('[data-db-text-hidden="1"]').forEach((n) => { try { n.removeAttribute("data-db-text-hidden"); } catch (e) {} });
          q("img, video, canvas, svg").forEach((n) => {
            try { if (n.style && n.style.display === "none") n.style.display = ""; } catch (e) {}
          });
          try {
            const html = document.documentElement;
            if (html && html.classList) html.classList.remove("db-mono", "db-mono-root", "db-max", "db-no-anim");
            if (html) { html.setAttribute("data-dopamine-level", "0"); html.setAttribute("data-dopamine-webgl", "0"); }
            // A reading container only goes if the real page is still
            // there underneath; otherwise it is the only content left.
            const reading = document.getElementById("db-reading");
            if (reading && document.body &&
                Array.from(document.body.children).some((n) => n !== reading && !(n.getAttribute && n.getAttribute("data-db-internal") === "1"))) {
              reading.remove();
              if (html && html.classList) html.classList.remove("db-reading-mode");
            }
          } catch (e) {}
        },
      });
      return true;
    } catch (e) { return false; }
  }

  // What is already in the tab's isolated world: the registered content
  // build (null for pre-takeover code / no instance) and which heavy
  // globals can be skipped on re-injection.
  async function probeTab(tabId) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return null;
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        func: () => {
          try {
            return {
              build: (self.__dbContentInstance && self.__dbContentInstance.build) || null,
              readability: typeof Readability !== "undefined",
              classifier: !!self.DopamineClassifier,
            };
          } catch (e) {
            return { build: null, readability: false, classifier: false };
          }
        },
      });
      return (r && r[0] && r[0].result) || null;
    } catch (e) { return null; }
  }

  // Returns "injected", "denied" (another context is injecting this tab), or
  // "failed". Concurrent calls for the same tab share one injection. The
  // 15s claim window is the anti-death-spiral: a tab that keeps failing
  // is retried at most once per window, not on every popup poll.
  const reinjectInFlight = new Map();
  function reinjectContent(tab, probe) {
    const existing = reinjectInFlight.get(tab.id);
    if (existing) return existing;
    const p = (async () => {
      const claimed = await claimInjection(tab.id, "ISOLATED", "__dbReinjectAt", 15000);
      if (claimed === false) return "denied";
      if (claimed === null) return "failed";
      // Skip only readability.js when already there: re-parsing it (90KB)
      // on every recovery is main-thread time the page feels. classifier.js
      // is always reloaded (small, load-safe) so a stale/broken classifier
      // in the tab is replaced instead of kept. The rest take over from
      // their previous instance.
      const files = CONTENT_FILES.filter((f) =>
        !(f === "readability.js" && probe && probe.readability));
      let contentOk = false;
      for (const file of files) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: [file] });
          if (file === "content.js") contentOk = true;
        } catch (e) { /* keep going: one file must not stop content.js */ }
      }
      const hookClaimed = await claimInjection(tab.id, "MAIN", "__dbWebglHookAt", 0);
      if (hookClaimed) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, world: "MAIN", files: ["inject.js"] });
        } catch (e) { releaseInjection(tab.id, "MAIN", "__dbWebglHookAt"); }
      }
      if (!contentOk) releaseInjection(tab.id, "ISOLATED", "__dbReinjectAt");
      return contentOk ? "injected" : "failed";
    })();
    reinjectInFlight.set(tab.id, p);
    const clear = () => { if (reinjectInFlight.get(tab.id) === p) reinjectInFlight.delete(tab.id); };
    p.then(clear, clear);
    return p;
  }

  // Send to the tab's top frame, recovering the tab first when it has no
  // live receiver, runs stale code, or does not answer. Non-http(s) tabs
  // are never injected into. Resolves to the reply, or null when there is
  // no usable receiver (the page has still been left clickable).
  async function sendToTabWithReinject(tab, msg) {
    if (!tab || typeof tab.id !== "number") return null;
    let first = await sendToTab(tab.id, msg, 1200);
    if (first.status === "reply" && replyBuild(first.res) === DB_BUILD) return first.res;
    if (first.status === "timeout") {
      // Busy main thread is not a dead tab: give it one longer chance
      // before taking over.
      first = await sendToTab(tab.id, msg, 2500);
      if (first.status === "reply" && replyBuild(first.res) === DB_BUILD) return first.res;
    }
    if (!/^https?:\/\//i.test(tab.url || "")) return null;
    const probe = await probeTab(tab.id);
    // Pre-takeover code has no registered instance to tear itself down,
    // so strip its DOM blockers directly before the new instance lands.
    if (!probe || !probe.build) await emergencyCleanup(tab.id);
    const outcome = await reinjectContent(tab, probe);
    if (outcome === "denied") {
      // Another context (background/popup) is mid-injection: wait for its
      // copy to start answering instead of reporting failure.
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const retry = await sendToTab(tab.id, msg, 1000);
        if (retry.status === "reply" && replyBuild(retry.res) === DB_BUILD) return retry.res;
      }
      await emergencyCleanup(tab.id);
      return null;
    }
    if (outcome !== "injected") {
      await emergencyCleanup(tab.id);
      return null;
    }
    const second = await sendToTab(tab.id, msg, 3000);
    if (second.status === "reply" && replyBuild(second.res) === DB_BUILD) {
      // Verified live: free the claim so a later orphaning recovers at
      // once. The build check above prevents reinjection loops.
      releaseInjection(tab.id, "ISOLATED", "__dbReinjectAt");
      return second.res;
    }
    // Injected but still not answering: strip our blockers so the page
    // is clickable even though applying failed.
    await emergencyCleanup(tab.id);
    return null;
  }

  // Expiry changes no storage key that content scripts watch, so tell open
  // tabs to re-apply the settings right away. This also runs on install /
  // startup, when every already-open tab is orphaned: sendToTabWithReinject
  // re-injects those tabs instead of leaving them unapplied until reload.
  // Sequential on purpose: re-injecting many orphaned tabs at once would
  // spike CPU, and live tabs answer immediately so they cost nothing.
  async function notifyTabsReapply() {
    let tabs = [];
    try {
      tabs = await new Promise((resolve) => {
        try { chrome.tabs.query({}, (list) => resolve(list || [])); } catch (e) { resolve([]); }
      });
    } catch (e) { return; }
    for (const tab of tabs) {
      if (!tab || typeof tab.id !== "number") continue;
      if (!/^https?:\/\//i.test(tab.url || "")) continue;
      try { await sendToTabWithReinject(tab, { type: "db-apply-settings" }); } catch (e) {}
    }
  }

  // The alarm must fire near whichever expiry comes first: site overrides and
  // escapes live in local, model caps in session. Stale model caps need the
  // same alarm so the DNR rules are rebuilt when they lapse.
  function scheduleExpiryAlarm() {
    try {
      chrome.storage.local.get(["siteOverrideExpiry", "escapeOverrides"], (local) => {
        chrome.storage.session.get(["modelCaps"], (session) => {
          const now = Date.now();
          const next = S.nextExpiryTimestamp({
            siteOverrideExpiry: local && local.siteOverrideExpiry,
            escapeOverrides: local && local.escapeOverrides,
            modelCaps: session && session.modelCaps,
            modelCapTtlMs: MODEL_CAP_TTL_MS,
            now,
          });
          try {
            if (typeof next === "number" && isFinite(next)) chrome.alarms.create("db-expiry", { when: next });
            else chrome.alarms.clear("db-expiry", () => { void chrome.runtime.lastError; });
          } catch (e) {}
        });
      });
    } catch (e) {}
  }
  try {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (!alarm || alarm.name !== "db-expiry") return;
      Promise.all([restoreExpiredEscapes(), pruneExpiredModelCaps()]).then(() => {
        queueRebuild();
        queueBlockerTabs();
        scheduleExpiryAlarm();
        notifyTabsReapply();
      });
    });
  } catch (e) {}

  chrome.runtime.onInstalled.addListener(() => {
    enableSessionAccess();
    setDefaults().then(() => { restoreExpiredEscapes().then(() => { queueRebuild(); scheduleExpiryAlarm(); notifyTabsReapply(); }); });
  });
  chrome.runtime.onStartup.addListener(() => {
    enableSessionAccess();
    setDefaults().then(() => { restoreExpiredEscapes().then(() => { queueRebuild(); scheduleExpiryAlarm(); notifyTabsReapply(); }); });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    // Model caps live in session and change the level-driven DNR rules, so a
    // cap appearing, expiring or being deleted has to rebuild them.
    if (area === "session") {
      if (Object.prototype.hasOwnProperty.call(changes, "modelCaps")) {
        queueBlockerTabs();
        scheduleExpiryAlarm();
      }
      return;
    }
    if (area !== "local") return;
    if (Object.prototype.hasOwnProperty.call(changes, "adaptionApiKey")) {
      apiKeyGeneration++;
      updateTextFilterInvalidKey(false, true);
    }
    // Invalidate in-flight text-filter requests when relevant settings change.
    if (RULE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(changes, k)) ||
        Object.prototype.hasOwnProperty.call(changes, "textFilterEnabled") ||
        Object.prototype.hasOwnProperty.call(changes, "textFilterPreset") ||
        Object.prototype.hasOwnProperty.call(changes, "adaptionApiKey")) {
      textFilterCacheEpoch++;
    }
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
    // Alarm times depend on the expiry maps and the model caps; other settings
    // changes must not re-read storage or recreate the alarm on every write.
    if (Object.prototype.hasOwnProperty.call(changes, "siteOverrideExpiry") ||
        Object.prototype.hasOwnProperty.call(changes, "escapeOverrides") ||
        Object.prototype.hasOwnProperty.call(changes, "classifierMode")) {
      scheduleExpiryAlarm();
    }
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
      const active = settings.enabled && data.siteBlockerEnabled !== false;
      const blockedUrl = chrome.runtime.getURL("blocked.html");
      const blockedDomains = normalizeDomains(data.blockedDomains || []);
      const caps = settings.classifierMode === "model" ? await readModelCaps() : null;
      if (myGen !== reconcileGen) return;
      const shouldBlock = (host) => {
        if (!active || !host) return false;
        if (!blockedDomains.some((d) => hostMatchesDomain(host, d))) return false;
        return effectiveLevelForHost(data, host, caps) >= 3;
      };

      const tabs = await new Promise((resolve) => {
        try { chrome.tabs.query({}, (list) => resolve(list || [])); } catch (e) { resolve([]); }
      });
      for (const tab of tabs) {
        if (myGen !== reconcileGen) return;
        if (!tab || typeof tab.id !== "number") continue;
        // Cheap skip: a normal tab that cannot be blocked needs no tab lookup.
        const quickUrl = typeof tab.url === "string" ? tab.url : "";
        if (quickUrl && quickUrl.indexOf(blockedUrl) !== 0) {
          if (!active || blockedDomains.length === 0) continue;
          let quickHost = "";
          try { quickHost = normalizeHost(new URL(quickUrl).hostname); } catch (e) { continue; }
          if (!blockedDomains.some((d) => hostMatchesDomain(quickHost, d))) continue;
        }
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
        const eff = await effectiveLevelFromData(data, host);
        if (eff === null || eff < 3) return;
        rememberBlockedUrl(details.tabId, details.url);
      });
    });
  } catch (e) {}

  chrome.tabs.onRemoved.addListener((tabId) => {
    sessionRemove([blockedKey(tabId)]);
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return false;

    if (msg.type === "classifyTexts") {
      (async () => {
        let invalidKeyFlag = false;
        await textCacheReady;
        pruneTextCache();
        const senderHost = (function () { try { const u = (sender && (sender.url || (sender.tab && sender.tab.url))) || ""; return u ? normalizeHost(new URL(u).hostname) : ""; } catch (e) { return ""; } })();
        const data = await getStorage(SETTINGS_KEYS.concat(["textFilterEnabled", "textFilterPreset", "adaptionApiKey"]));
        const apiKey = String(data.adaptionApiKey || "").trim();
        if (data.enabled === false || data.textFilterEnabled !== true) { sendResponse({ ok: false, reason: "disabled" }); return; }
        if (!apiKey) { sendResponse({ ok: false, reason: "no key" }); return; }
        if (senderHost) {
          const eff = await effectiveLevelFromData(data, senderHost);
          if (eff === 0) { sendResponse({ ok: false, reason: "disabled" }); return; }
        }
        const preset = LLM.TEXT_FILTER_PRESETS[msg.preset] ? msg.preset :
          (LLM.TEXT_FILTER_PRESETS[data.textFilterPreset] ? data.textFilterPreset : LLM.DEFAULT_PRESET);
        const texts = Array.isArray(msg.texts) ? msg.texts : [];
        const requestApiKeyGeneration = apiKeyGeneration;
        const keys = texts.map((text) => textCacheKey(preset, LLM.sanitizeText(text)));
        const inFlightKeys = keys.map((key) => requestApiKeyGeneration + "\n" + key);
        const unique = new Map();
        const flightByKey = new Map();
        inFlightKeys.forEach((flightKey, index) => {
          const key = keys[index];
          const text = LLM.sanitizeText(texts[index]);
          if (!text || textCacheMemory.has(key)) return;
          if (textInFlight.has(flightKey)) {
            flightByKey.set(key, textInFlight.get(flightKey));
            return;
          }
          if (!unique.has(key)) {
            let resolveFlight;
            const promise = new Promise((resolve) => { resolveFlight = resolve; });
            unique.set(key, { text, promise, resolve: resolveFlight });
            textInFlight.set(flightKey, promise);
            flightByKey.set(key, promise);
          } else flightByKey.set(key, unique.get(key).promise);
        });
        const created = Array.from(unique.keys());
        const requestEpoch = textFilterCacheEpoch;
        if (created.length) {
          const chunkCount = Math.ceil(created.length / ((LLM.TEXT_FILTER_PRESETS[preset] && LLM.TEXT_FILTER_PRESETS[preset].batchSize) || 10));
          const memberCount = (LLM.TEXT_FILTER_PRESETS[preset] && Array.isArray(LLM.TEXT_FILTER_PRESETS[preset].members)) ? LLM.TEXT_FILTER_PRESETS[preset].members.length : 1;
          const estimatedCalls = chunkCount * memberCount;
          const usage = await getTextFilterUsage();
          if (usage.count + estimatedCalls > TEXT_FILTER_DAILY_LIMIT) {
            created.forEach((key) => { try { unique.get(key).resolve({ label: null, error: "credit limit" }); } catch (e) {} });
            created.forEach((key) => {
              const flightKey = requestApiKeyGeneration + "\n" + key;
              if (textInFlight.get(flightKey) === unique.get(key).promise) textInFlight.delete(flightKey);
            });
            sendResponse({ ok: false, reason: "credit limit" });
            return;
          }
          LLM.classifyTextBatch(Array.from(unique.values(), (entry) => entry.text), { apiKey, preset, pacer: textPacer, beforeRequest: async () => {
            const latest = await getStorage(SETTINGS_KEYS.concat(["textFilterEnabled", "adaptionApiKey"]));
            if (!(latest.enabled !== false && latest.textFilterEnabled === true && !!String(latest.adaptionApiKey || "").trim() && String(latest.adaptionApiKey || "").trim() === apiKey)) return false;
            if (senderHost) {
              const eff = await effectiveLevelFromData(latest, senderHost);
              if (eff === 0) return false;
            }
            return await tryConsumeTextFilterCredit();
          } })
            .then(async (results) => {
              if (LLM.consumeAuthError) {
                const bad = !!LLM.consumeAuthError();
                invalidKeyFlag = invalidKeyFlag || bad;
                updateTextFilterInvalidKey(bad);
              }
              if (requestEpoch !== textFilterCacheEpoch) {
                results.forEach((result, index) => unique.get(created[index]).resolve(result));
                return;
              }
              results.forEach((result, index) => {
                if (result && (result.label === 0 || result.label === 1)) {
                  textCacheMemory.set(created[index], { label: result.label, at: Date.now() });
                }
              });
              await persistTextCache();
              results.forEach((result, index) => unique.get(created[index]).resolve(result));
            })
            .catch((error) => created.forEach((key) => unique.get(key).resolve({ label: null, error: String(error && error.message || error) })))
            .finally(() => created.forEach((key) => {
              const flightKey = requestApiKeyGeneration + "\n" + key;
              if (textInFlight.get(flightKey) === unique.get(key).promise) textInFlight.delete(flightKey);
            }));
        }
        const results = await Promise.all(keys.map(async (key, index) => {
          const text = LLM.sanitizeText(texts[index]);
          if (!text) return { label: null, error: "empty text" };
          const cached = textCacheMemory.get(key);
          if (cached) return { label: cached.label };
          const flight = flightByKey.get(key) || textInFlight.get(inFlightKeys[index]);
          if (flight) {
            return await flight || { label: null, error: "invalid model output" };
          }
          return { label: null, error: "request failed" };
        }));
        await textFilterInvalidKeyReady;
        const creditLimited = results.some((r) => r && r.label == null && r.error === "credit limit");
        sendResponse({ ok: true, preset, results, invalidKey: invalidKeyFlag || lastTextFilterInvalidKey, reason: creditLimited ? "credit limit" : undefined });
      })().catch(() => sendResponse({ ok: false, reason: "request failed" }));
      return true;
    }

    if (msg.type === "clearTextFilterCache") {
      clearTextCache().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: true }));
      return true;
    }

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
          const d = await getStorage(SETTINGS_KEYS.concat(["adaptionApiKey", "adaptionModel", "adaptionStackId", "stackId", "model"]));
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

          if (d.enabled === false || d.classifierMode !== "model") { sendResponse({ ok: false, reason: "disabled" }); return; }
          if (!canClassifyPage(d, host)) { sendResponse({ ok: false, reason: "disabled" }); return; }
          try {
            const usage = await getTextFilterUsage();
            if (usage.count + 1 > TEXT_FILTER_DAILY_LIMIT) { sendResponse({ ok: false, reason: "credit limit" }); return; }
          } catch (e) {}
          const apiResult = await LLM.callResponsesApi(key, { model: model, input: prompt, max_output_tokens: 200, temperature: 0 }, {
            pacer: textPacer, timeoutMs: 8000,
            beforeRequest: async () => { const latest = await getStorage(SETTINGS_KEYS.concat(["enabled", "classifierMode", "adaptionApiKey"])); if (!(latest.enabled !== false && latest.classifierMode === "model" && String(latest.adaptionApiKey || "").trim() === String(key).trim())) return false; if (!canClassifyPage(latest, host)) return false; return await tryConsumeTextFilterCredit(); },
          });
          const res = apiResult.response;
          if (apiResult.requestFailed) {
            try { DBLog.log("model_classify", host, { ok: false, reason: String(apiResult.error && apiResult.error.message || "request failed"), durationMs: Date.now() - classifyStartedAt }); } catch (e) {}
            sendResponse({ ok: false, reason: String(apiResult.error && apiResult.error.message || "request failed") });
            return;
          }
          if (!res.ok) {
            if (res.status === 401 || res.status === 403) {
              updateTextFilterInvalidKey(true);
            }
            try { DBLog.log("model_classify", host, { ok: false, reason: "http " + res.status, durationMs: Date.now() - classifyStartedAt }); } catch (e) {}
            sendResponse({ ok: false, reason: "http " + res.status });
            return;
          }
          updateTextFilterInvalidKey(false);
          const json = apiResult.json;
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
  restoreExpiredEscapes().then(() => { queueRebuild(); scheduleExpiryAlarm(); }, () => { queueRebuild(); scheduleExpiryAlarm(); });
  const textCacheReady = Promise.resolve().then(hydrateTextCache);
})();
