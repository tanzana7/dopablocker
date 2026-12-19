// shared.js - one place for host normalisation and level range rules.
// Loaded as a content script (before early.js / content.js), imported by
// background.js, and included by popup.html and blocked.html.
// Before this file, the popup saved "www.youtube.com" while the blocked-domain
// list stored "youtube.com", so a MAX override on a www host never matched.
(function (root) {
  "use strict";

  const MAX_LEVEL = 3;
  // Single source of the content build id. background.js, content.js and
  // popup.js compare this value for the re-injection handshake; a mismatch in
  // popup.js made the popup tear the tab's instance down on every open.
  const DB_BUILD = "2026-12-19-levelshadow1";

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

  // Timed escapes: { host: { maxLevel, expiresAt } }. Entries without a numeric
  // expiresAt never expire; expired ones are dropped.
  function normalizeEscapeOverrides(map, now) {
    const ts = typeof now === "number" ? now : Date.now();
    const out = {};
    if (!map || typeof map !== "object") return out;
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      const entry = map[key];
      if (!entry || typeof entry !== "object") continue;
      if (entry.expiresAt && ts > entry.expiresAt) continue;
      out[host] = {
        maxLevel: clampLevel(entry.maxLevel, 2),
        expiresAt: typeof entry.expiresAt === "number" ? entry.expiresAt : null,
        restored: entry.restored === true,
      };
    }
    return out;
  }

  // DNR regex for one exact host (any scheme, optional www, optional port), so
  // a parent-domain filter cannot widen an allow/block to subdomains.
  function buildExactHostRegex(host) {
    const escaped = normalizeHost(host).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return "^https?://(www\\.)?" + escaped + "\\.?(?::\\d+)?(?:[/?#]|$)";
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

  const CUSTOM_FEATURES = ["mono", "favicon", "animStop", "imageFrame", "imageRemove", "mediaMute", "shortsBlock", "videoCanvasBlock", "webglDisable", "badgeHide", "scrollStop", "shortsHide"];

  function mergeCustomSettings(globalObj, siteObj) {
    const base = normalizeCustomSettings(globalObj);
    const site = siteObj && typeof siteObj === "object" ? siteObj : {};
    for (const f of CUSTOM_FEATURES) {
      if (Object.prototype.hasOwnProperty.call(site, f)) base[f] = !!site[f];
    }
    // imageFrame/imageRemove are exclusive. An explicit site choice wins
    // over the inherited global one; otherwise imageRemove wins.
    if (base.imageFrame && base.imageRemove) {
      if (site.imageFrame === true && site.imageRemove !== true) base.imageRemove = false;
      else base.imageFrame = false;
    }
    return base;
  }

  function normalizeSiteCustomSettings(map) {
    const byHost = new Map();
    if (!map || typeof map !== "object") return {};
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      const v = map[key];
      if (!v || typeof v !== "object") continue;
      // Keys that normalise to the same host (www.x / x) merge instead of
      // the later one silently replacing the earlier partial set.
      const partial = byHost.get(host) || {};
      for (const f of CUSTOM_FEATURES) {
        if (Object.prototype.hasOwnProperty.call(v, f)) partial[f] = !!v[f];
      }
      if (partial.imageFrame && partial.imageRemove) partial.imageFrame = false;
      if (Object.keys(partial).length) byHost.set(host, partial);
    }
    return Object.fromEntries(byHost);
  }

  function normalizeCustomSettings(obj) {
    const out = {};
    for (const f of CUSTOM_FEATURES) out[f] = !!(obj && obj[f]);
    if (out.imageFrame && out.imageRemove) out.imageFrame = false;
    return out;
  }

  // Level-like strength of a custom feature set. Used where a level number is
  // needed (attribute, site blocker) while the actual effects use the features.
  function syntheticLevelFromFeatures(obj) {
    const cs = normalizeCustomSettings(obj);
    if (cs.imageRemove || cs.videoCanvasBlock || cs.webglDisable) return 3;
    if (cs.imageFrame || cs.mediaMute) return 2;
    if (cs.mono || cs.favicon || cs.animStop || cs.shortsBlock || cs.badgeHide || cs.scrollStop || cs.shortsHide) return 1;
    return 0;
  }

  function levelFeatures(level) {
    const lvl = clampLevel(level || 0, 0);
    const f = normalizeCustomSettings({});
    if (lvl >= 1) { f.mono = true; f.animStop = true; } // favicon/badgeHide/scrollStop/shortsHide: default OFF (custom only)
    if (lvl >= 2) { f.imageFrame = true; f.mediaMute = true; f.shortsBlock = true; }
    if (lvl >= 3) { f.imageRemove = true; f.videoCanvasBlock = true; f.webglDisable = true; }
    return f;
  }

  // Model caps arrive either as plain levels or as { level, at } with a
  // timestamp. findOverrideForHost only reads numbers, so reduce both shapes.
  function normalizeModelCaps(map) {
    const out = {};
    if (!map || typeof map !== "object") return out;
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      const v = map[key];
      const level = (v && typeof v === "object") ? v.level : v;
      const n = typeof level === "number" ? level : parseInt(level, 10);
      if (!isFinite(n)) continue;
      out[host] = clampLevel(n, 0);
    }
    return out;
  }

  // Single source of the effective decision for a host. Every reader
  // (content, background, early, popup, text filter) must use this so the
  // order and the missing-value handling always agree.
  // Order: extension off -> site power off -> site custom mode -> per-site
  // override -> global custom mode -> global level. Expired entries in
  // siteOverrideExpiry are ignored for siteOverrides and siteCustomModes;
  // escapeOverrides is a separate layer applied last, to any non-off result.
  function resolveEffective(data, host, now) {
    const d = data || {};
    const ts = typeof now === "number" ? now : Date.now();
    const h = normalizeHost(host);
    const expiry = (d.siteOverrideExpiry && typeof d.siteOverrideExpiry === "object") ? d.siteOverrideExpiry : {};
    const active = (key) => !(expiry[key] && ts > expiry[key]);
    const offFeatures = normalizeCustomSettings(null);
    const base = { enabled: d.enabled !== false, host: h, off: false, siteCustomMode: false, override: null, overrideKey: null, escaped: false, levelDriven: false, features: offFeatures, level: 0, baseUserLevel: 0 };
    let result;
    if (d.enabled === false) {
      result = Object.assign({}, base, { path: "off", off: true });
    } else if (isHostDisabled(normalizeDisabledSites(d.disabledSites), h)) {
      result = Object.assign({}, base, { path: "off", off: true });
    } else if (isSiteCustomMode(normalizeSiteCustomModes(d.siteCustomModes), h) && active(h)) {
      const map = normalizeSiteCustomSettings(d.siteCustomSettings);
      // A site custom set can be partial: unspecified features follow the
      // global custom set instead of turning off.
      const cs = mergeCustomSettings(d.customSettings, map[h]);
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
        const lvl = clampLevel(found.level, 0);
        result = Object.assign({}, base, { path: "override", override: found, overrideKey: found.key, features: levelFeatures(lvl), level: lvl, baseUserLevel: lvl });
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
    // The classifier's per-host model cap only lowers level-driven decisions.
    if (result.levelDriven && d.classifierMode === "model" && d.modelCaps) {
      const cap = findOverrideForHost(normalizeModelCaps(d.modelCaps), h);
      if (cap) {
        result.level = Math.min(result.level, cap.level);
        result.baseUserLevel = result.level;
        result.features = levelFeatures(result.level);
      }
    }
    if (result.path !== "off") {
      const escape = normalizeEscapeOverrides(d.escapeOverrides, ts)[h];
      if (escape) {
        result.escaped = true;
        const cap = clampLevel(escape.maxLevel, 2);
        if (result.levelDriven) {
          result.level = Math.min(result.level, cap);
          result.baseUserLevel = Math.min(result.baseUserLevel, cap);
          result.features = levelFeatures(result.level);
        } else if (result.path === "siteCustom" || result.path === "custom") {
          // A custom feature set has no level to lower, so drop the features a
          // lower level would not have enabled.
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

  // Build one DNR rule set for the given main_frame block targets.
  // A blocked domain blocks every subdomain. Timed escapes only lower the
  // level; blocking still follows the effective level, so an escaped host that
  // is still at/above MAX needs an exact-host allow rule.
  function buildDnrRules(opts) {
    const o = opts || {};
    const state = o.state || {};
    const blockedUrl = o.blockedUrl;
    const now = o.now;
    const ts = typeof now === "number" ? now : Date.now();
    const rules = [];
    if (state.enabled === false || state.siteBlockerEnabled === false || !blockedUrl) return rules;
    const levelOf = (host) => {
      const eff = resolveEffective(state, host, ts);
      return eff ? eff.level : 0;
    };
    const domains = (typeof normalizeDomains === "function") ? normalizeDomains(o.blockedDomains) : [];
    if (!domains.length) return rules;
    const expiry = (state.siteOverrideExpiry && typeof state.siteOverrideExpiry === "object") ? state.siteOverrideExpiry : {};
    const live = (key) => !(expiry[key] && ts > expiry[key]);
    const candidates = [];
    for (const k of Object.keys(normalizeOverrides(state.siteOverrides))) if (live(k)) candidates.push(k);
    for (const k of Object.keys(state.modelCaps && typeof state.modelCaps === "object" ? state.modelCaps : {})) candidates.push(k);
    for (const k of Object.keys(normalizeSiteCustomSettings(state.siteCustomSettings))) if (live(k)) candidates.push(k);
    for (const k of Object.keys(normalizeSiteCustomModes(state.siteCustomModes))) if (live(k)) candidates.push(k);
    for (const k of Object.keys(normalizeDisabledSites(state.disabledSites))) candidates.push(k);
    for (const k of Object.keys(normalizeEscapeOverrides(state.escapeOverrides, ts))) candidates.push(k);
    const hosts = normalizeDomains(candidates);
    const redirected = new Set();
    const allowed = new Set();
    let id = 0;
    for (const domain of domains) {
      const targets = [domain].concat(hosts.filter((host) => host !== domain && hostMatchesDomain(host, domain)));
      for (const host of targets) {
        const subLvl = levelOf("__sub__." + host);
        const selfLvl = levelOf(host);
        if (subLvl >= 3 && !redirected.has(host)) {
          redirected.add(host);
          const excluded = [];
          for (const k of hosts) {
            if (k === host || !hostMatchesDomain(k, host)) continue;
            if (levelOf("__sub__." + k) >= 3) continue;
            const d = normalizeDomain(k);
            if (d) excluded.push(d);
          }
          const rule = {
            id: ++id,
            priority: 1,
            action: { type: "redirect", redirect: { url: blockedUrl } },
            condition: { urlFilter: "||" + host + "^", resourceTypes: ["main_frame"] },
          };
          if (excluded.length) rule.condition.excludedRequestDomains = excluded;
          rules.push(rule);
        } else if (subLvl < 3 && selfLvl >= 3 && !redirected.has(host)) {
          redirected.add(host);
          rules.push({
            id: ++id,
            priority: 1,
            action: { type: "redirect", redirect: { url: blockedUrl } },
            condition: { regexFilter: buildExactHostRegex(host), isUrlFilterCaseSensitive: false, resourceTypes: ["main_frame"] },
          });
        }
        if (subLvl >= 3 && selfLvl < 3 && !allowed.has(host)) {
          allowed.add(host);
          rules.push({
            id: ++id,
            priority: 2,
            action: { type: "allow" },
            condition: { regexFilter: buildExactHostRegex(host), isUrlFilterCaseSensitive: false, resourceTypes: ["main_frame"] },
          });
        }
      }
    }
    return rules;
  }

  // Earliest moment at which some time-limited setting stops applying, so the
  // worker can schedule a rebuild instead of polling.
  function nextExpiryTimestamp(opts) {
    const o = opts || {};
    const ts = typeof o.now === "number" ? o.now : Date.now();
    const ttl = typeof o.modelCapTtlMs === "number" ? o.modelCapTtlMs : 10 * 60 * 1000;
    let best = null;
    const consider = (t) => {
      if (typeof t !== "number" || !isFinite(t)) return;
      if (t <= ts) return;
      if (best === null || t < best) best = t;
    };
    const expiry = o.siteOverrideExpiry;
    if (expiry && typeof expiry === "object") {
      for (const k of Object.keys(expiry)) consider(expiry[k]);
    }
    const escapes = o.escapeOverrides;
    if (escapes && typeof escapes === "object") {
      for (const k of Object.keys(escapes)) {
        const e = escapes[k];
        if (e && typeof e === "object") consider(e.expiresAt);
      }
    }
    const caps = o.modelCaps;
    if (caps && typeof caps === "object") {
      for (const k of Object.keys(caps)) {
        const v = caps[k];
        if (v && typeof v === "object" && typeof v.at === "number") consider(v.at + ttl);
      }
    }
    return best;
  }

  // Convert pre-escapeOverrides escapes (a weakened site custom mode / site
  // override recorded per host) into the current { maxLevel, expiresAt } shape.
  // Pure: the input map is copied, never mutated.
  function migrateLegacyEscapes(data, now) {
    const d = data || {};
    const ts = typeof now === "number" ? now : Date.now();
    const result = { changed: false, patch: {}, expiredHosts: [] };
    const src = (d.escapeOverrides && typeof d.escapeOverrides === "object") ? d.escapeOverrides : null;
    if (!src) return result;
    const keys = Object.keys(src).filter((k) => {
      const e = src[k];
      return !!(e && typeof e === "object" && typeof e.maxLevel !== "number");
    });
    if (!keys.length) return result;
    const escapes = Object.assign({}, src);
    const modes = normalizeSiteCustomModes(d.siteCustomModes);
    const settings = normalizeSiteCustomSettings(d.siteCustomSettings);
    const expiry = (d.siteOverrideExpiry && typeof d.siteOverrideExpiry === "object") ? Object.assign({}, d.siteOverrideExpiry) : {};
    const overrides = normalizeOverrides(d.siteOverrides);
    let touchedModes = false;
    let touchedSettings = false;
    let touchedOverrides = false;
    let touchedExpiry = false;
    const dropExpiry = (h, exp) => {
      if (Object.prototype.hasOwnProperty.call(expiry, h) && expiry[h] === exp) {
        delete expiry[h];
        touchedExpiry = true;
      }
    };
    for (const key of keys) {
      const entry = src[key];
      const h = normalizeHost(key);
      if (!h) continue;
      if (key !== h) delete escapes[key];
      const exp = typeof entry.expiresAt === "number" ? entry.expiresAt : null;
      const stillActive = exp === null || ts <= exp;
      if (entry.prev && typeof entry.prev === "object" && entry.prev.has) {
        // Prompt 54+: the escape backed up the previous site custom set.
        if (entry.prev.mode) modes[h] = true;
        else delete modes[h];
        touchedModes = true;
        const prevSettings = entry.prev.settings;
        if (prevSettings && typeof prevSettings === "object") settings[h] = prevSettings;
        else delete settings[h];
        touchedSettings = true;
        dropExpiry(h, exp);
      } else if (modes[h] === true) {
        // Prompt 51/52: the escape only turned site custom mode on; the level
        // override it replaced is still in siteOverrides and stays there.
        delete modes[h];
        delete settings[h];
        touchedModes = true;
        touchedSettings = true;
        dropExpiry(h, exp);
      } else if (!modes[h]) {
        // Pre-Prompt 51: the escape lowered siteOverrides itself.
        const hasExpiry = Object.prototype.hasOwnProperty.call(expiry, h);
        if (!hasExpiry || expiry[h] === exp) {
          if (overrides[h] === 2) {
            delete overrides[h];
            touchedOverrides = true;
          }
          if (Object.prototype.hasOwnProperty.call(settings, h)) {
            delete settings[h];
            touchedSettings = true;
          }
          dropExpiry(h, exp);
        }
      }
      if (stillActive) escapes[h] = { maxLevel: 2, expiresAt: exp, restored: true };
      else {
        delete escapes[h];
        if (typeof exp === "number") result.expiredHosts.push({ host: h, expiresAt: exp });
      }
    }
    result.changed = true;
    result.patch.escapeOverrides = escapes;
    if (touchedModes) result.patch.siteCustomModes = modes;
    if (touchedSettings) result.patch.siteCustomSettings = settings;
    if (touchedOverrides) result.patch.siteOverrides = overrides;
    if (touchedExpiry) result.patch.siteOverrideExpiry = expiry;
    return result;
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
    const byHost = new Map();
    if (!map || typeof map !== "object") return {};
    for (const key of Object.keys(map)) {
      const host = normalizeHost(key);
      if (!host) continue;
      if (!map[key]) continue;
      byHost.set(host, true);
    }
    return Object.fromEntries(byHost);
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
    DB_BUILD,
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
    nextExpiryTimestamp,
    migrateLegacyEscapes,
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
