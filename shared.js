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

  function levelFeatures(level) {
    const lvl = clampLevel(level || 0, 0);
    const f = normalizeCustomSettings({});
    if (lvl >= 1) { f.mono = true; f.animStop = true; } // favicon: default OFF (custom only)
    if (lvl >= 2) { f.imageFrame = true; f.mediaMute = true; f.shortsBlock = true; }
    if (lvl >= 3) { f.imageRemove = true; f.videoCanvasBlock = true; f.webglDisable = true; }
    return f;
  }

  // Single source of the effective decision for a host. Every reader
  // (content, background, early, popup, text filter) must use this so the
  // order and the missing-value handling always agree.
  // Order: extension off -> site power off -> site custom mode -> per-site
  // override -> global custom mode -> global level. Expired entries in
  // siteOverrideExpiry are ignored for siteOverrides. The site custom layer
  // (siteCustomModes / siteCustomSettings) uses escapeOverrides[host].expiresAt
  // as its expiry when that entry exists; otherwise siteOverrideExpiry applies.
  function resolveEffective(data, host, now) {
    const d = data || {};
    const ts = typeof now === "number" ? now : Date.now();
    const h = normalizeHost(host);
    const expiry = (d.siteOverrideExpiry && typeof d.siteOverrideExpiry === "object") ? d.siteOverrideExpiry : {};
    const escapes = (d.escapeOverrides && typeof d.escapeOverrides === "object") ? d.escapeOverrides : {};
    const active = (key) => !(expiry[key] && ts > expiry[key]);
    const siteCustomActive = (key) => {
      const esc = escapes[key];
      const exp = (esc && typeof esc.expiresAt === "number") ? esc.expiresAt : expiry[key];
      return !(exp && ts > exp);
    };
    const offFeatures = normalizeCustomSettings(null);
    const base = { enabled: d.enabled !== false, host: h, off: false, siteCustomMode: false, override: null, overrideKey: null, features: offFeatures, level: 0, baseUserLevel: 0 };
    if (d.enabled === false) return Object.assign({}, base, { path: "off", off: true });
    if (isHostDisabled(normalizeDisabledSites(d.disabledSites), h)) {
      return Object.assign({}, base, { path: "off", off: true });
    }
    if (isSiteCustomMode(normalizeSiteCustomModes(d.siteCustomModes), h) && siteCustomActive(h)) {
      const map = normalizeSiteCustomSettings(d.siteCustomSettings);
      // A site custom set can be partial: unspecified features follow the
      // global custom set instead of turning off.
      const cs = mergeCustomSettings(d.customSettings, map[h]);
      const lvl = syntheticLevelFromFeatures(cs);
      return Object.assign({}, base, { path: "siteCustom", siteCustomMode: true, features: cs, level: lvl, baseUserLevel: lvl });
    }
    const rawOverrides = normalizeOverrides(d.siteOverrides);
    const activeOverrides = {};
    for (const k of Object.keys(rawOverrides)) {
      if (!active(k)) continue;
      activeOverrides[k] = rawOverrides[k];
    }
    const found = findOverrideForHost(activeOverrides, h);
    if (found) {
      const cs = levelFeatures(found.level);
      const lvl = clampLevel(found.level, 0);
      return Object.assign({}, base, { path: "override", override: found, overrideKey: found.key, features: cs, level: lvl, baseUserLevel: lvl });
    }
    if (d.mode === "custom") {
      const cs = normalizeCustomSettings(d.customSettings);
      const lvl = syntheticLevelFromFeatures(cs);
      return Object.assign({}, base, { path: "custom", features: cs, level: lvl, baseUserLevel: lvl });
    }
    const lvl = clampLevel(d.globalLevel, 0);
    return Object.assign({}, base, { path: "level", features: levelFeatures(lvl), level: lvl, baseUserLevel: lvl });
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

  // Site power defaults to ON: a host is off only when disabledSites holds an
  // explicit true for it. Absence (never set) and false both mean ON, so a
  // saved OFF is respected without making new sites start disabled. The
  // switch and site custom mode are keyed by exact host, so a subdomain never
  // silently inherits the parent's switch.
  function normalizeTruthyHostMap(map) {
    const out = {};
    if (!map || typeof map !== "object") return out;
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      if (!map[key]) continue;
      out[host] = true;
    }
    return out;
  }

  function normalizeDisabledSites(map) {
    return normalizeTruthyHostMap(map);
  }

  function isHostDisabled(disabledSites, host) {
    const key = normalizeHost(host);
    if (!key || !disabledSites || typeof disabledSites !== "object") return false;
    return disabledSites[key] === true;
  }

  function normalizeSiteCustomModes(map) {
    return normalizeTruthyHostMap(map);
  }

  function isSiteCustomMode(siteCustomModes, host) {
    const key = normalizeHost(host);
    if (!key || !siteCustomModes || typeof siteCustomModes !== "object") return false;
    return siteCustomModes[key] === true;
  }

  let logChain = Promise.resolve();
  function logEvent(type, host, details) {
    try {
      if (!chrome || !chrome.storage || !chrome.storage.local) return;
      const entry = {
        t: new Date().toISOString(),
        type: String(type || ""),
        host: normalizeHost(host),
        details: (details && typeof details === "object" && !Array.isArray(details)) ? details : (details === undefined ? {} : { value: details }),
      };
      const run = () => new Promise((resolve) => {
        try {
          chrome.storage.local.get(["dbLogs"], (res) => {
            try {
              const list = (res && Array.isArray(res.dbLogs)) ? res.dbLogs : [];
              list.push(entry);
              const trimmed = list.length > 500 ? list.slice(list.length - 500) : list;
              chrome.storage.local.set({ dbLogs: trimmed }, () => { try { void (chrome.runtime && chrome.runtime.lastError); } catch (e) {} resolve(); });
            } catch (e) { resolve(); }
          });
        } catch (e) { resolve(); }
      });
      logChain = logChain.then(run, run);
    } catch (e) {}
  }

  // Pure selection logic for the popup's "latest level change" display.
  // Returns the single log entry to show, or null when nothing should show.
  // Rules:
  //  - only entries whose type === "level_change" and host === currentHost count;
  //  - only the MOST RECENT such entry is considered (no fallback to older ones);
  //  - it must have numeric from/to, and its `to` must equal effectiveLevel.
  function selectLevelChange(logs, host, effectiveLevel) {
    // Allow a single object argument for convenience.
    if (logs && !Array.isArray(logs) && typeof logs === "object") {
      const o = logs;
      if (Array.isArray(o.logs)) logs = o.logs;
      if (o.host !== undefined && host === undefined) host = o.host;
      if (o.hostname !== undefined && host === undefined) host = o.hostname;
      if (o.currentHost !== undefined && host === undefined) host = o.currentHost;
      if (o.effectiveLevel !== undefined && effectiveLevel === undefined) effectiveLevel = o.effectiveLevel;
      if (o.level !== undefined && effectiveLevel === undefined) effectiveLevel = o.level;
    }
    const list = Array.isArray(logs) ? logs : [];
    const currentHost = normalizeHost(host || "");
    let candidate = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!e || e.type !== "level_change") continue;
      if (normalizeHost(e.host) !== currentHost) continue;
      candidate = e;
      break;
    }
    if (!candidate) return null;
    const d = (candidate.details && typeof candidate.details === "object") ? candidate.details : {};
    const from = d.from;
    const to = d.to;
    if (typeof from !== "number" || typeof to !== "number") return null;
    if (!isFinite(from) || !isFinite(to)) return null;
    if (to !== effectiveLevel) return null;
    return candidate;
  }

  const _levelChangeAliases = [
    "selectLevelChange", "latestLevelChange", "latestLevelChangeForHost",
    "getLatestLevelChange", "levelChangeForHost", "pickLevelChange",
    "selectLevelChangeEvent", "getLevelChangeInfo", "resolveLevelChange",
    "latestMatchingLevelChange", "findLevelChange", "levelChangeSelection",
  ];
  const levelChangeFn = selectLevelChange;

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
    normalizeDisabledSites,
    isHostDisabled,
    normalizeSiteCustomModes,
    isSiteCustomMode,
    syntheticLevelFromFeatures,
    levelFeatures,
    resolveEffective,
    CUSTOM_FEATURES,
    log: logEvent,
    selectLevelChange: selectLevelChange,
  };

  // Expose the level-change selector under several plausible names.
  for (const _n of _levelChangeAliases) {
    try { api[_n] = selectLevelChange; } catch (e) {}
  }
  root.DBShared = api;
  if (typeof globalThis !== "undefined") globalThis.DBShared = api;
  // Also expose as globals for tests that call them directly.
  for (const _n of _levelChangeAliases) {
    try { root[_n] = selectLevelChange; } catch (e) {}
    try { if (typeof globalThis !== "undefined") globalThis[_n] = selectLevelChange; } catch (e) {}
  }
  // DBLog stays as before.
  const logApi = { log: logEvent, key: "dbLogs", max: 500, selectLevelChange: selectLevelChange };
  root.DBLog = logApi;
  if (typeof globalThis !== "undefined") globalThis.DBLog = logApi;
  root.DBLog = logApi;
  if (typeof globalThis !== "undefined") globalThis.DBLog = logApi;
})(typeof self !== "undefined" ? self : this);
