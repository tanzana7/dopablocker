// early.js - isolated world, document_start.
// Sets the dopamine level attribute before page scripts run, so inject.js can use it.
// chrome.storage is async: a page script that creates a WebGL context in the first
// few milliseconds can still beat this read. inject.js re-checks the attribute on
// every getContext call, and we set it again at DOMContentLoaded.
(function () {
  "use strict";

  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : fb);
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));
  const findSiteCustomSettingsForHost = (m, h) => (S.findSiteCustomSettingsForHost ? S.findSiteCustomSettingsForHost(m, h) : (m && m[h]) || null);
  const findOverrideForHost = (o, h) => (S.findOverrideForHost ? S.findOverrideForHost(o, h) : null);
  const normalizeDisabledSites = (m) => (S.normalizeDisabledSites ? S.normalizeDisabledSites(m) : (m || {}));
  const isHostDisabled = (m, h) => (S.isHostDisabled ? S.isHostDisabled(m, h) : false);
  const normalizeSiteCustomModes = (m) => (S.normalizeSiteCustomModes ? S.normalizeSiteCustomModes(m) : (m || {}));
  const isSiteCustomMode = (m, h) => (S.isSiteCustomMode ? S.isSiteCustomMode(m, h) : false);

  const resolveEffective = (data, host, now) => (S.resolveEffective ? S.resolveEffective(data, host, now) : null);

  function webglDisabled(data) {
    const d = data || {};
    if (d.enabled === false) return false;
    // Iframe: base the decision on the top frame's host when it is readable;
    // otherwise fall back to this frame's own host.
    let hostName = "";
    try {
      if (window.top && window.top !== window.self && window.top.location) {
        hostName = window.top.location.hostname || "";
      } else {
        hostName = location.hostname || "";
      }
    } catch (e) {
      hostName = location.hostname || "";
    }
    const host = normalizeHost(hostName);
    const eff = resolveEffective(d, host, Date.now());
    return !!(eff && eff.enabled && eff.features && eff.features.webglDisable);
  }

  // Write only when the value differs: same-value setAttribute still fires a
  // mutation in Chrome and fed the html observer / content self-heal loop.
  function setAttrIfChanged(name, value) {
    try {
      const html = document.documentElement;
      if (!html) return false;
      if (html.getAttribute(name) === value) return false;
      html.setAttribute(name, value);
      return true;
    } catch (e) { return false; }
  }

  function apply(data) {
    const wd = webglDisabled(data);
    // Only the webgl attribute is ours. data-dopamine-level belongs to
    // content.js (synthetic custom level); writing 3/0 here stomped it.
    setAttrIfChanged("data-dopamine-webgl", wd ? "1" : "0");
  }

  // Single-instance takeover: a stale copy's storage listener would
  // keep rewriting the level/webgl attributes on every settings change,
  // fighting content.js. The newest copy wins; older ones go inert.
  let instanceDead = false;
  try {
    const prev = self.__dbEarlyInstance;
    if (prev && typeof prev.teardown === "function") { try { prev.teardown(); } catch (e) {} }
    self.__dbEarlyInstance = { teardown: function () { instanceDead = true; } };
  } catch (e) {}

  const MODEL_CAP_TTL_MS = 10 * 60 * 1000;

  // Model caps live in session storage and go stale quickly. Session storage
  // can be unavailable; then there is simply no cap.
  function readModelCaps(cb) {
    try {
      chrome.storage.session.get(["modelCaps"], (res) => {
        if (chrome.runtime.lastError) { cb({}); return; }
        const raw = (res && res.modelCaps && typeof res.modelCaps === "object") ? res.modelCaps : {};
        const now = Date.now();
        const caps = {};
        for (const key of Object.keys(raw)) {
          const v = raw[key];
          if (!v || typeof v !== "object") continue;
          if (typeof v.at !== "number" || now - v.at > MODEL_CAP_TTL_MS) continue;
          const host = normalizeHost(key);
          if (!host) continue;
          caps[host] = clampLevel(v.level, 0);
        }
        cb(caps);
      });
    } catch (e) { cb({}); }
  }

  let loadGen = 0;
  function load() {
    if (instanceDead) return;
    const gen = ++loadGen;
    try {
      chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "mode", "customSettings", "escapeOverrides", "powerDefaultOnV2", "classifierMode"], (data) => {
        if (instanceDead || gen !== loadGen) return;
        // Before the one-time default-ON migration runs, stale saved OFF
        // entries must not switch a never-configured site off.
        if (data && data.powerDefaultOnV2 !== true) { data = Object.assign({}, data, { enabled: true, disabledSites: {} }); }
        if (!data || data.classifierMode !== "model") { apply(data); return; }
        readModelCaps((modelCaps) => {
          if (instanceDead || gen !== loadGen) return;
          apply(Object.assign({}, data, { modelCaps: modelCaps }));
        });
      });
    } catch (e) {}
  }

  load();
  try {
    document.addEventListener("DOMContentLoaded", load, { once: true });
  } catch (e) {}
  // Settings keys that affect the early attributes. Logs (dbLogs) and other
  // unrelated keys must not trigger a storage re-read and attribute rewrite.
  const EARLY_KEYS = ["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "mode", "customSettings", "escapeOverrides", "powerDefaultOnV2", "classifierMode"];
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (instanceDead) return;
      if (area === "session") {
        if (changes && changes.modelCaps) { try { load(); } catch (e) {} }
        return;
      }
      if (area !== "local" || !changes) return;
      let relevant = false;
      for (const k of EARLY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(changes, k)) { relevant = true; break; }
      }
      if (!relevant) return;
      try { load(); } catch (e) {}
    });
  } catch (e) {}
})();