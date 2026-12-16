// shared.js - one place for host normalisation and level range rules.
// Loaded as a content script (before early.js / content.js), imported by
// background.js, and included by popup.html and blocked.html.
// Before this file, the popup saved "www.youtube.com" while the blocked-domain
// list stored "youtube.com", so a MAX override on a www host never matched.
(function (root) {
  "use strict";

  const MAX_LEVEL = 3;

  function clampLevel(value, fallback) {
    const fb = typeof fallback === "number" ? fallback : 0;
    const n = typeof value === "number" ? value : parseInt(value, 10);
    if (!isFinite(n)) return Math.min(MAX_LEVEL, Math.max(0, fb));
    return Math.min(MAX_LEVEL, Math.max(0, Math.round(n)));
  }

  // Host name only: lower case, no scheme, user info, port, path, query,
  // trailing dot, or "www." prefix. Site overrides and the blocked domain list
  // both use this key, so the two always agree.
  function normalizeHost(input) {
    let s = input === null || input === undefined ? "" : String(input);
    s = s.trim().toLowerCase();
    if (!s) return "";
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    s = s.split("#")[0].split("?")[0].split("/")[0];
    const at = s.lastIndexOf("@");
    if (at !== -1) s = s.slice(at + 1);
    s = s.replace(/:\d+$/, "").replace(/\.+$/, "").replace(/^www\./, "");
    return s;
  }

  function normalizeDomain(input) {
    const s = normalizeHost(input);
    if (!s) return null;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s)) return null;
    return s;
  }

  function normalizeDomains(list) {
    const out = [];
    const seen = new Set();
    for (const item of list || []) {
      const d = normalizeDomain(item);
      if (!d || seen.has(d)) continue;
      seen.add(d);
      out.push(d);
    }
    return out;
  }

  // Split a list into accepted and rejected rows, so the options page can tell
  // the user which lines were dropped.
  function splitDomains(list) {
    const valid = [];
    const invalid = [];
    const seen = new Set();
    for (const item of list || []) {
      const raw = String(item === null || item === undefined ? "" : item).trim();
      if (!raw) continue;
      const d = normalizeDomain(raw);
      if (!d) {
        invalid.push(raw);
      } else if (!seen.has(d)) {
        seen.add(d);
        valid.push(d);
      }
    }
    return { valid, invalid };
  }

  // Rebuild the override map with normalised keys and levels in 0..3.
  // Old saved values of 4 are read back as 3 (MAX) by clampLevel.
  function normalizeOverrides(map) {
    const out = {};
    if (!map || typeof map !== "object") return out;
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      const v = map[key];
      const n = typeof v === "number" ? v : parseInt(v, 10);
      if (!isFinite(n)) continue;
      out[host] = clampLevel(n, 0);
    }
    return out;
  }

  function levelFor(overrides, host, globalLevel) {
    const key = normalizeHost(host);
    const v = overrides ? overrides[key] : undefined;
    if (typeof v === "number") return clampLevel(v, 0);
    return clampLevel(globalLevel, 0);
  }

  // A blocked domain covers its subdomains: "youtube.com" matches
  // "music.youtube.com". The DNR filter "||youtube.com^" already works that
  // way, so every other path uses the same rule.
  function hostMatchesDomain(host, domain) {
    const h = normalizeHost(host);
    const d = normalizeHost(domain);
    if (!h || !d) return false;
    return h === d || h.slice(-(d.length + 1)) === "." + d;
  }

  // Public suffixes with two labels. An override on "co.jp" or "com.au" must
  // never apply to every site under it.
  const MULTI_LABEL_SUFFIXES = new Set([
    "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "ed.jp", "gr.jp",
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk",
    "com.au", "net.au", "org.au", "co.nz", "co.kr", "or.kr",
    "com.br", "com.cn", "com.tw", "com.hk", "com.sg", "com.mx",
    "co.in", "co.za", "com.tr", "com.ar", "com.pl", "co.id",
    "co.th", "com.vn", "com.my", "com.ph", "co.il",
  ]);

  // Overrides are inherited from parent domains, the same way blocking is.
  // The walk stops at the registrable domain (eTLD+1): a single label ("com")
  // and a two-label public suffix ("co.jp") are never looked up.
  // Returns { key, level } for the override that applies to host (direct or
  // inherited from a parent domain), or null when the global level applies.
  function findOverrideForHost(overrides, host) {
    let key = normalizeHost(host);
    if (!key) return null;
    // Single-label hosts (localhost) and IP addresses have no parent domain to
    // inherit from, so only a direct override applies.
    if (key.indexOf(".") === -1 || /^\d{1,3}(\.\d{1,3}){3}$/.test(key)) {
      const v = overrides ? overrides[key] : undefined;
      if (typeof v === "number") return { key: key, level: clampLevel(v, 0) };
      return null;
    }
    while (key) {
      if (key.indexOf(".") === -1) break;
      if (MULTI_LABEL_SUFFIXES.has(key)) break;
      const v = overrides ? overrides[key] : undefined;
      if (typeof v === "number") return { key: key, level: clampLevel(v, 0) };
      key = key.slice(key.indexOf(".") + 1);
    }
    return null;
  }

  function levelForHost(overrides, host, globalLevel) {
    const found = findOverrideForHost(overrides, host);
    if (found) return found.level;
    return clampLevel(globalLevel, 0);
  }

  const CUSTOM_FEATURES = ["mono", "favicon", "animStop", "imageFrame", "imageRemove", "mediaMute", "shortsBlock", "videoCanvasBlock", "webglDisable"];

  function mergeCustomSettings(globalObj, siteObj) {
    const base = normalizeCustomSettings(globalObj);
    const site = siteObj && typeof siteObj === "object" ? siteObj : {};
    for (const f of CUSTOM_FEATURES) {
      if (Object.prototype.hasOwnProperty.call(site, f)) base[f] = !!site[f];
    }
    return base;
  }

  function normalizeSiteCustomSettings(map) {
    const out = {};
    if (!map || typeof map !== "object") return out;
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      const v = map[key];
      if (!v || typeof v !== "object") continue;
      const partial = {};
      for (const f of CUSTOM_FEATURES) {
        if (Object.prototype.hasOwnProperty.call(v, f)) partial[f] = !!v[f];
      }
      if (Object.keys(partial).length) out[host] = partial;
    }
    return out;
  }

  function normalizeCustomSettings(obj) {
    const out = {};
    for (const f of CUSTOM_FEATURES) out[f] = !!(obj && obj[f]);
    return out;
  }

  // Level-like strength of a custom feature set. Used where a level number is
  // needed (attribute, site blocker) while the actual effects use the features.
  function syntheticLevelFromFeatures(obj) {
    const cs = normalizeCustomSettings(obj);
    if (cs.imageRemove || cs.videoCanvasBlock || cs.webglDisable) return 3;
    if (cs.imageFrame || cs.mediaMute) return 2;
    if (cs.mono || cs.favicon || cs.animStop || cs.shortsBlock) return 1;
    return 0;
  }

  // Site custom settings are keyed by exact host (no parent inheritance),
  // unlike level overrides. This keeps partial feature sets from leaking across
  // domains.
  function findSiteCustomSettingsForHost(map, host) {
    const key = normalizeHost(host);
    if (!key || !map || typeof map !== "object") return null;
    const v = map[key];
    if (!v || typeof v !== "object") return null;
    return v;
  }

  function logEvent(type, host, details) {
    try {
      if (!chrome || !chrome.storage || !chrome.storage.local) return;
      const entry = {
        t: new Date().toISOString(),
        type: String(type || ""),
        host: normalizeHost(host),
        details: (details && typeof details === "object" && !Array.isArray(details)) ? details : (details === undefined ? {} : { value: details }),
      };
      chrome.storage.local.get(["dbLogs"], (res) => {
        try {
          const list = (res && Array.isArray(res.dbLogs)) ? res.dbLogs : [];
          list.push(entry);
          const trimmed = list.length > 500 ? list.slice(list.length - 500) : list;
          chrome.storage.local.set({ dbLogs: trimmed }, () => { void (chrome.runtime && chrome.runtime.lastError); });
        } catch (e) {}
      });
    } catch (e) {}
  }

  const api = {
    MAX_LEVEL,
    clampLevel,
    normalizeHost,
    normalizeDomain,
    normalizeDomains,
    splitDomains,
    normalizeOverrides,
    levelFor,
    levelForHost,
    findOverrideForHost,
    hostMatchesDomain,
    normalizeCustomSettings,
    mergeCustomSettings,
    normalizeSiteCustomSettings,
    findSiteCustomSettingsForHost,
    syntheticLevelFromFeatures,
    CUSTOM_FEATURES,
    log: logEvent,
  };

  root.DBShared = api;
  if (typeof globalThis !== "undefined") globalThis.DBShared = api;
  const logApi = { log: logEvent, key: "dbLogs", max: 500 };
  root.DBLog = logApi;
  if (typeof globalThis !== "undefined") globalThis.DBLog = logApi;
})(typeof self !== "undefined" ? self : this);
