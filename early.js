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

  function webglDisabled(data) {
    const enabled = data && data.enabled !== false;
    if (!enabled) return false;
    const expiry = (data && data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const now = Date.now();
    const rawSiteCustom = normalizeSiteCustomSettings(data && data.siteCustomSettings);
    const filteredSiteCustom = {};
    for (const k of Object.keys(rawSiteCustom)) { if (expiry[k] && now > expiry[k]) continue; filteredSiteCustom[k] = rawSiteCustom[k]; }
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
    if (isHostDisabled(normalizeDisabledSites(data && data.disabledSites), host)) return false;
    if (isSiteCustomMode(normalizeSiteCustomModes(data && data.siteCustomModes), host)) {
      const custom = normalizeCustomSettings(findSiteCustomSettingsForHost(filteredSiteCustom, host));
      return !!custom.webglDisable;
    }
    const overrides = normalizeOverrides(data && data.siteOverrides);
    const filteredOverrides = {};
    for (const k of Object.keys(overrides)) { if (expiry[k] && now > expiry[k]) continue; filteredOverrides[k] = overrides[k]; }
    const found = findOverrideForHost(filteredOverrides, host);
    if (found) return found.level >= 3;
    const mode = data.mode === "custom" ? "custom" : "level";
    if (mode === "custom") {
      const merged = mergeCustomSettings(data.customSettings, findSiteCustomSettingsForHost(filteredSiteCustom, host));
      return !!merged.webglDisable;
    }
    return clampLevel(data && data.globalLevel, 0) >= 3;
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
      chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "mode", "customSettings"], (data) => {
        apply(data);
      });
    } catch (e) {}
  }

  load();
  try {
    document.addEventListener("DOMContentLoaded", load, { once: true });
  } catch (e) {}
})();