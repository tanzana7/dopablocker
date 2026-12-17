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
  const mergeCustomSettings = (g, s) => (S.mergeCustomSettings ? S.mergeCustomSettings(g, s) : Object.assign({}, normalizeCustomSettings(g), s || {}));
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

  function apply(data) {
    const wd = webglDisabled(data);
    try {
      document.documentElement.setAttribute("data-dopamine-level", wd ? "3" : "0");
      document.documentElement.setAttribute("data-dopamine-webgl", wd ? "1" : "0");
    } catch (e) {}
  }

  const MODEL_CAP_TTL_MS = 10 * 60 * 1000;

  // Same per-host caps content.js caches for the model classifier. Anything
  // unreadable (session storage unavailable or empty) resolves to {}, so the
  // stored settings stay the only input, exactly as before.
  function readModelCaps(done) {
    const finish = (map) => {
      const caps = {};
      try {
        const all = (map && typeof map === "object") ? map : {};
        const ts = Date.now();
        for (const h of Object.keys(all)) {
          if (!h) continue;
          const v = all[h];
          if (!v || typeof v.level !== "number" || typeof v.at !== "number") continue;
          if (ts - v.at > MODEL_CAP_TTL_MS) continue;
          caps[h] = clampLevel(v.level, 0);
        }
      } catch (e) {}
      done(caps);
    };
    try {
      if (!(chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === "function")) { finish({}); return; }
      chrome.storage.session.get(["modelCaps"], (r) => finish(r && r.modelCaps));
    } catch (e) { finish({}); }
  }

  function load() {
    try {
      chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "mode", "customSettings", "escapeOverrides", "classifierMode"], (data) => {
        // The model cap only ever lowers the level, so the attribute written
        // before page scripts run has to use it as well.
        if (data && data.classifierMode === "model") {
          readModelCaps((modelCaps) => apply(Object.assign({}, data, { modelCaps })));
          return;
        }
        apply(data);
      });
    } catch (e) {}
  }

  load();
  try {
    document.addEventListener("DOMContentLoaded", load, { once: true });
  } catch (e) {}
})();