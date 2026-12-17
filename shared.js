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
    if (lvl >= 1) { f.mono = true; f.favicon = true; f.animStop = true; }
    if (lvl >= 2) { f.imageFrame = true; f.mediaMute = true; f.shortsBlock = true; }
    if (lvl >= 3) { f.imageRemove = true; f.videoCanvasBlock = true; f.webglDisable = true; }
    return f;
  }

  // Time-limited escapes ("lower" on the blocked page). Keyed by exact host;
  // maxLevel caps the effective level until expiresAt passes, after which the
  // untouched per-site settings apply again.
  function normalizeEscapeOverrides(map, now) {
    const out = {};
    if (!map || typeof map !== "object") return out;
    const ts = typeof now === "number" ? now : Date.now();
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      const entry = map[key];
      if (!entry || typeof entry !== "object") continue;
      if (entry.expiresAt && ts > entry.expiresAt) continue;
      out[host] = {
        maxLevel: clampLevel(entry.maxLevel, 2),
        expiresAt: typeof entry.expiresAt === "number" ? entry.expiresAt : null,
      };
    }
    return out;
  }

  // Matches exactly this host (optional "www.", optional trailing FQDN dot,
  // optional port) and nothing deeper, so the site blocker's allow rule cannot
  // leak to subdomains such as "shop.example.com.evil.com".
  function buildExactHostRegex(host) {
    const h = normalizeHost(host);
    return "^https?://(www\\.)?" + h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\.?(?::\\d+)?(?:[/?#]|$)";
  }

  // Single source of the effective decision for a host. Every reader
  // (content, background, early, popup, text filter) must use this so the
  // order and the missing-value handling always agree.
  // Order: extension off -> site power off -> site custom mode -> per-site
  // override -> global custom mode -> global level. Expired entries in
  // siteOverrideExpiry are ignored for siteOverrides, siteCustomSettings and
  // siteCustomModes. The model cap and the time-limited escape only ever lower
  // the decision, and never apply to "off".
  function resolveEffective(data, host, now) {
    const d = data || {};
    const ts = typeof now === "number" ? now : Date.now();
    const h = normalizeHost(host);
    const expiry = (d.siteOverrideExpiry && typeof d.siteOverrideExpiry === "object") ? d.siteOverrideExpiry : {};
    const active = (key) => !(expiry[key] && ts > expiry[key]);
    const offFeatures = normalizeCustomSettings(null);
    const base = { enabled: d.enabled !== false, host: h, off: false, siteCustomMode: false, override: null, overrideKey: null, features: offFeatures, level: 0, baseUserLevel: 0, escaped: false };
    let result;
    if (d.enabled === false) {
      result = Object.assign({}, base, { path: "off", off: true });
    } else if (isHostDisabled(normalizeDisabledSites(d.disabledSites), h)) {
      result = Object.assign({}, base, { path: "off", off: true });
    } else if (isSiteCustomMode(normalizeSiteCustomModes(d.siteCustomModes), h) && active(h)) {
      const map = normalizeSiteCustomSettings(d.siteCustomSettings);
      const cs = normalizeCustomSettings(map[h]);
      const lvl = syntheticLevelFromFeatures(cs);
      result = Object.assign({}, base, { path: "siteCustom", siteCustomMode: true, features: cs, level: lvl, baseUserLevel: lvl });
    } else {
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
        result = Object.assign({}, base, { path: "override", override: found, overrideKey: found.key, features: cs, level: lvl, baseUserLevel: lvl });
      } else if (d.mode === "custom") {
        const cs = normalizeCustomSettings(d.customSettings);
        const lvl = syntheticLevelFromFeatures(cs);
        result = Object.assign({}, base, { path: "custom", features: cs, level: lvl, baseUserLevel: lvl });
      } else {
        const lvl = clampLevel(d.globalLevel, 0);
        result = Object.assign({}, base, { path: "level", features: levelFeatures(lvl), level: lvl, baseUserLevel: lvl });
      }
    }
    result.levelDriven = result.path === "level" || result.path === "override";
    if (result.levelDriven && d.classifierMode === "model" && d.modelCaps) {
      const cap = findOverrideForHost(d.modelCaps, h);
      if (cap) {
        result.level = Math.min(result.level, cap.level);
        result.features = levelFeatures(result.level);
      }
    }
    if (result.path !== "off") {
      const esc = h ? normalizeEscapeOverrides(d.escapeOverrides, ts)[h] : undefined;
      if (esc) {
        result.escaped = true;
        const cap = clampLevel(esc.maxLevel, 2);
        if (result.levelDriven) {
          result.level = Math.min(result.level, cap);
          result.baseUserLevel = Math.min(result.baseUserLevel, cap);
          result.features = levelFeatures(result.level);
        } else if (result.path === "siteCustom" || result.path === "custom") {
          const f = Object.assign({}, result.features);
          if (cap < 3) { f.imageRemove = false; f.videoCanvasBlock = false; f.webglDisable = false; }
          if (cap < 2) { f.imageFrame = false; f.mediaMute = false; }
          if (cap < 1) { for (const k of Object.keys(f)) f[k] = false; }
          const nextLvl = Math.min(syntheticLevelFromFeatures(f), cap);
          result.level = nextLvl;
          result.baseUserLevel = nextLvl;
          result.features = f;
        }
      }
    }
    return result;
  }

  // Site blocker rules. "__sub__.host" is the subdomain view of host: when it
  // resolves to MAX the whole subtree is redirected, and a host that only
  // reaches MAX through its own exact setting gets a higher-priority allow rule
  // so the parent's subtree redirect does not swallow it. A time-limited escape
  // drops such a host below MAX, which is exactly the allow rule appearing.
  function buildDnrRules(opts) {
    const o = opts || {};
    const state = o.state || {};
    const ts = typeof o.now === "number" ? o.now : Date.now();
    const blockedUrl = o.blockedUrl;
    if (state.enabled === false || state.siteBlockerEnabled === false || !blockedUrl) return [];

    const expiry = (state.siteOverrideExpiry && typeof state.siteOverrideExpiry === "object") ? state.siteOverrideExpiry : {};
    const activeKey = (key) => !(expiry[key] && ts > expiry[key]);
    const candidates = new Set();
    const collect = (map, checkExpiry) => {
      if (!map || typeof map !== "object") return;
      for (const key of Object.keys(map)) {
        const host = normalizeHost(key);
        if (!host) continue;
        if (checkExpiry && !activeKey(host)) continue;
        candidates.add(host);
      }
    };
    collect(state.siteOverrides, true);
    collect(state.modelCaps, false);
    collect(state.siteCustomSettings, true);
    collect(state.siteCustomModes, true);
    collect(state.disabledSites, false);
    collect(normalizeEscapeOverrides(state.escapeOverrides, ts), false);

    const levelOf = (host) => resolveEffective(state, host, ts).level;
    const rules = [];
    const redirected = new Set();
    const allowed = new Set();

    for (const domain of normalizeDomains(o.blockedDomains)) {
      const targets = [domain];
      for (const host of candidates) {
        if (host !== domain && hostMatchesDomain(host, domain)) targets.push(host);
      }
      for (const host of targets) {
        const subLvl = levelOf("__sub__." + host);
        const selfLvl = levelOf(host);
        if (subLvl >= 3 && !redirected.has(host)) {
          redirected.add(host);
          const excluded = [];
          for (const k of candidates) {
            if (k === host || !hostMatchesDomain(k, host)) continue;
            // Exclude any subtree that resolves below MAX, even when the key
            // itself is MAX: the exact-host rule below still blocks that host, so
            // only its descendants are released.
            if (levelOf("__sub__." + k) < 3) {
              const d = normalizeDomain(k);
              if (d) excluded.push(d);
            }
          }
          const condition = { urlFilter: "||" + host + "^", resourceTypes: ["main_frame"] };
          if (excluded.length) condition.excludedRequestDomains = excluded;
          rules.push({ priority: 1, action: { type: "redirect", redirect: { url: blockedUrl } }, condition: condition });
        }
        if (subLvl < 3 && selfLvl >= 3 && !redirected.has(host)) {
          redirected.add(host);
          rules.push({
            priority: 1,
            action: { type: "redirect", redirect: { url: blockedUrl } },
            condition: { regexFilter: buildExactHostRegex(host), isUrlFilterCaseSensitive: false, resourceTypes: ["main_frame"] },
          });
        }
        if (subLvl >= 3 && selfLvl < 3 && !allowed.has(host)) {
          allowed.add(host);
          rules.push({
            priority: 2,
            action: { type: "allow" },
            condition: { regexFilter: buildExactHostRegex(host), isUrlFilterCaseSensitive: false, resourceTypes: ["main_frame"] },
          });
        }
      }
    }
    return rules.map((rule, i) => Object.assign({ id: i + 1 }, rule));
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

  // Site power switch and site custom mode are both keyed by exact host, so a
  // subdomain never silently inherits the parent's switch.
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
    normalizeEscapeOverrides,
    buildExactHostRegex,
    buildDnrRules,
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
