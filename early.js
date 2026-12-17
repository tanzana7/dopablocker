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
  const levelForHost = (o, h, g) => (S.levelForHost ? S.levelForHost(o, h, g) : g);
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));
  const mergeCustomSettings = (g, s) => (S.mergeCustomSettings ? S.mergeCustomSettings(g, s) : Object.assign({}, normalizeCustomSettings(g), s || {}));
  const findSiteCustomSettingsForHost = (m, h) => (S.findSiteCustomSettingsForHost ? S.findSiteCustomSettingsForHost(m, h) : (m && m[h]) || null);

  function webglDisabled(data) {
    const enabled = data && data.enabled !== false;
    if (!enabled) return false;
    const mode = data.mode === "custom" ? "custom" : "level";
    if (mode === "custom") {
      const host = normalizeHost((function () {
        try { return (window.top && window.top !== window.self && window.top.location) ? window.top.location.hostname : location.hostname; } catch (e) { return location.hostname; }
      })());
      const expiry = (data && data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
      const now = Date.now();
      const rawSiteCustom = normalizeSiteCustomSettings(data && data.siteCustomSettings);
      const filteredSiteCustom = {};
      for (const k of Object.keys(rawSiteCustom)) { if (expiry[k] && now > expiry[k]) continue; filteredSiteCustom[k] = rawSiteCustom[k]; }
      const merged = mergeCustomSettings(data.customSettings, findSiteCustomSettingsForHost(filteredSiteCustom, host));
      return !!merged.webglDisable;
    }
    const globalLevel = clampLevel(data && data.globalLevel, 0);
    const expiry = (data && data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const now = Date.now();
    const rawOverrides = normalizeOverrides(data && data.siteOverrides);
    const overrides = {};
    for (const k of Object.keys(rawOverrides)) { if (expiry[k] && now > expiry[k]) continue; overrides[k] = rawOverrides[k]; }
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
    const level = levelForHost(overrides, host, globalLevel);
    return level >= 3;
  }

  function apply(data) {
    const wd = webglDisabled(data);
    try {
      document.documentElement.setAttribute("data-dopamine-level", wd ? "3" : "0");
      document.documentElement.setAttribute("data-dopamine-webgl", wd ? "1" : "0");
    } catch (e) {}
  }

  function load() {
    try {
      chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "mode", "customSettings"], (data) => {
        apply(data);
      });
    } catch (e) {}
  }

  load();
  try {
    document.addEventListener("DOMContentLoaded", load, { once: true });
  } catch (e) {}
})();