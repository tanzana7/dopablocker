// content.js - applies dopamine-blocking measures to the DOM.
// Responsive on large SPAs: chunked processing, throttled observer, queued mutations.
(function () {
  "use strict";

  function isTopFrame(){ try { return window.top === window.self; } catch(e){ return false; } }

  // Build handshake: popup/background compare this against their own copy
  // and re-inject (take over) when a tab still runs older code, instead of
  // leaving the stale instance in charge. Bump on every content-side fix.

  const DB_BUILD = (self.DBShared && self.DBShared.DB_BUILD) || "2026-12-20-toggle2";
  // Single-instance takeover: re-injecting content.js into a tab that
  // already has a copy (orphaned or merely stale) used to stack a second
  // full instance -- duplicate MutationObservers, capture listeners and
  // apply chains fighting over the same DOM, saturating the main thread
  // until clicks died and only closing the tab recovered. The previous
  // instance registered its teardown on the isolated-world global; call
  // it before this instance does anything, then register our own.
  // teardownOrphan is a hoisted function declaration and is only invoked
  // later, after this instance's state exists.
  let instanceDead = false;
  let contentNavHook = null;
  let contentShadowHook = null;
  try {
    const prev = self.__dbContentInstance;
    if (prev && typeof prev.teardown === "function") { try { prev.teardown(); } catch (e) {} }
    self.__dbContentInstance = { build: DB_BUILD, teardown: function () { teardownOrphan(); } };
  } catch (e) {}

  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : (typeof v === "number" ? v : fb));
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const findOverrideForHost = (o, h) => (S.findOverrideForHost ? S.findOverrideForHost(o, h) : null);
  const normalizeDisabledSites = (m) => (S.normalizeDisabledSites ? S.normalizeDisabledSites(m) : (m || {}));
  const isHostDisabled = (m, h) => (S.isHostDisabled ? S.isHostDisabled(m, h) : false);
  const normalizeSiteCustomModes = (m) => (S.normalizeSiteCustomModes ? S.normalizeSiteCustomModes(m) : (m || {}));
  const isSiteCustomMode = (m, h) => (S.isSiteCustomMode ? S.isSiteCustomMode(m, h) : false);
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));
  const resolveEffective = (data, host, now) => {
    if (S.resolveEffective) return S.resolveEffective(data, host, now);
    return { enabled: data && data.enabled !== false, path: "off", off: true, level: 0, baseUserLevel: 0, features: normalizeCustomSettings(null), override: null, overrideKey: null };
  };
  const findSiteCustomSettingsForHost = (m, h) => (S.findSiteCustomSettingsForHost ? S.findSiteCustomSettingsForHost(m, h) : ((m && m[normalizeHost(h)]) || null));
  const syntheticLevelFromFeatures = (o) => (S.syntheticLevelFromFeatures ? S.syntheticLevelFromFeatures(o) : (function () {
    const cs = normalizeCustomSettings(o);
    if (cs.imageRemove || cs.videoCanvasBlock || cs.webglDisable) return 3;
    if (cs.imageFrame || cs.mediaMute) return 2;
    if (cs.mono || cs.favicon || cs.animStop || cs.shortsBlock || cs.scrollStop || cs.shortsHide) return 1;
    return 0;
  })());
  const DBLog = (self.DBLog && typeof self.DBLog.log === "function") ? self.DBLog : { log: function () {} };
  function logEvent(type, host, details) { try { DBLog.log(type, host, details); } catch (e) {} }
  function logReading(action, reason, extra) {
    try {
      const d = { action: String(action || "") };
      if (reason) d.reason = String(reason);
      if (extra && typeof extra === "object") Object.assign(d, extra);
      logEvent("reading", hostname(), d);
    } catch (e) {}
  }

  const CHUNK_SIZE = 60;
  const THROTTLE_MS = 120;
  const MAX_SCAN_NODES_PER_PASS = 150;
  const MAX_PENDING_ROOTS = 300;
  const MAX_PENDING_CANDIDATES = 300;
  // Scrolling only defers work for this long, so a long scroll never leaves
  // new cards unprocessed.
  const MAX_SCROLL_DEFER_MS = 600;
  const DBMetrics = { scanNodes: 0, reprocessedNodes: 0, rescanCount: 0, subtreeRescanCount: 0, observerCallbacks: 0, htmlObserverCallbacks: 0, shadowObserverCallbacks: 0, processPendingRuns: 0, scheduleCalls: 0, maxScanNodes: MAX_SCAN_NODES_PER_PASS, chunkSize: CHUNK_SIZE, lastScanNodeCount: 0, maxPendingRoots: MAX_PENDING_ROOTS };
  const DBPerfLimits = { CHUNK_SIZE: CHUNK_SIZE, MAX_SCAN_NODES_PER_PASS: MAX_SCAN_NODES_PER_PASS, MAX_PENDING_ROOTS: MAX_PENDING_ROOTS, chunkSize: CHUNK_SIZE, maxScanNodes: MAX_SCAN_NODES_PER_PASS };
  try {
    const root = (typeof self !== "undefined" ? self : (typeof window !== "undefined" ? window : globalThis));
    root.DBMetrics = DBMetrics;
    root.DBPerfLimits = DBPerfLimits;
    root.DBLimits = DBPerfLimits;
    root.DBConstants = DBPerfLimits;
    root.CHUNK_SIZE = CHUNK_SIZE;
    root.MAX_SCAN_NODES_PER_PASS = MAX_SCAN_NODES_PER_PASS;
    root.MAX_PENDING_ROOTS = MAX_PENDING_ROOTS;
  } catch (e) {}
  function markReprocessed() {
    try { DBMetrics.reprocessedNodes++; DBMetrics.rescanCount++; DBMetrics.subtreeRescanCount++; } catch (e) {}
  }
  // Self-heal limits: a site that deletes our nodes must not cause a loop.
  const MAX_MONO_READDS = 5;
  const MONO_READD_INTERVAL_MS = 1000;
  const MAX_STYLE_READDS = 5;

  let enabled = true;
  let globalLevel = 1;
  let siteOverrides = {};
  let disabledSites = {};
  let siteCustomModes = {};
  let blockedDomains = [];
  let classifierMode = "rule";
  let mode = "level"; // "level" | "custom"
  let customSettings = {};
  let siteCustomSettings = {};
  let features = { mono:false, favicon:false, animStop:false, imageFrame:false, imageRemove:false, mediaMute:false, shortsBlock:false, videoCanvasBlock:false, webglDisable:false, scrollStop:false, shortsHide:false };
  let effectivePath = "level";
  let siteCustomFeatures = null;
  let resolvedPathFeatures = null;
  let currentBaseUserLevel = 0;
  let readingMode = false;
  let readingMediaModeApplied = "";
  let readingUrl = "";
  let readingAttemptKey = "";
  // User closed the reading view for this URL; do not reopen it automatically.
  let readingDismissedUrl = "";
  // Reading-view decision log: the last outcome and its reason are kept for
  // the debug info and the log page, so a missing reading view is explainable.
  let readingDecision = null;
  let lastReadingFailReason = "";
  let lastReadingFailRetryable = false;
  let readingRetryTimer = null;
  let readingRetryAttempts = 0;
  // Retry a not-yet-ready article page with growing delays (about 45s total).
  // Pages that hydrate or load the body late used to miss the three old fixed
  // retries and never show reading view until a settings apply happened.
  const READING_RETRY_DELAYS = [800, 1500, 3000, 5000, 8000, 12000, 15000];
  // Last pointer / key / scroll time, so retries do not convert the page while
  // the user is working in it.
  let lastUserInteractionAt = 0;
  let textFilterSnapshot = null;
  let lastFeatures = { mono:false, favicon:false, animStop:false, imageFrame:false, imageRemove:false, mediaMute:false, shortsBlock:false, videoCanvasBlock:false, webglDisable:false, scrollStop:false, shortsHide:false };
  // Tracks whether the set of element-scanning features changed across the last apply.
  let lastScanFeatures = false;
  let pendingScanFeatureChange = false;

  let currentLevel = 0;
  let userLevel = 0;
  let appliedEffectiveLevel = 0;
  let lastSettingsSignature = "";
  let lastAppliedUrl = "";
  let bfcacheRestoreAt = 0;
  let lastMonoDiagnosis = null;
  let classifierResult = { level: 0, reasons: ["not run"] };
  let modelRequestOk = false;
  let activeApplyGen = 0;

  let isProcessing = false;
  let processTimer = null;
  let processQueued = false;
  let lastProcessTime = 0;

  const pendingRoots = new Set();
  const dirtyPlaceholders = new Set();
  const pendingCandidates = [];
  // Element -> highest level already applied to it. A WeakSet was wrong here:
  // an image handled at Level 2 stayed "done" at MAX (3) and was never hidden.
  const processedLevels = new WeakMap();
  // Element -> the placeholder we inserted for it, and the reverse.
  const placeholderOf = new WeakMap();
  const placeholderOwner = new WeakMap();
  const createdPlaceholders = new Set();

  const BLANK_FAVICON = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  function cacheBustHref(href) {
    if (href === null || href === undefined) return null;
    const str = String(href).trim();
    if (!str) return str;
    if (str.indexOf("data:") === 0 || str.indexOf("blob:") === 0) return str;
    try {
      const u = new URL(str, location.href);
      u.searchParams.set("_dbcb", String(Date.now()));
      return u.toString();
    } catch (e) {
      const sep = str.indexOf("?") === -1 ? "?" : "&";
      return str + sep + "_dbcb=" + Date.now();
    }
  }
  let faviconWatchTimer = null;
  let faviconRestoreTimer = null;
  let faviconRestoreRetryTimer = null;
  // Bumped whenever restore timers are cancelled or a new restore is
  // scheduled, so a callback from a previous ON/OFF round can tell it has
  // been superseded and must not touch the newer pending restore.
  let faviconRestoreGen = 0;
  let pendingFaviconRestoreDescriptors = null;
  let faviconRestoreAttempts = 0;
  let imagePlaceholdersRemoved = false;
  let insertedFaviconLink = null;
  const PRUNE_INTERVAL_MS = 10000;
  let lastPruneAt = 0;

  // ---------- Restore state (undo a level drop without a reload) ----------
  // WeakMap: element -> original inline style attribute (null = none).
  const originalStyle = new WeakMap();
  const originalDims = new WeakMap();
  // Elements whose inline style we changed to hide them.
  const modifiedElements = new Set();
  const hiddenByLevel2 = new Set(); // small images hidden at Level 2
  const hiddenByLevel3 = new Set(); // canvas/video hidden at Level 3 (MAX)
  let hiddenByLevel4 = new Set(); // images/icons/svg hidden at MAX (3)
  const mutedElements = new Set();
  const mediaOriginalMuted = new WeakMap();
  const mediaOriginalAutoplay = new WeakMap();
  const mediaOriginalPaused = new WeakMap();
  const faviconOriginals = new Map();
  // Every element whose processedLevels entry was set. A WeakMap cannot be
  // iterated, so this Set lets a level/feature drop clear all records.
  const transformedElements = new Set();
  function markProcessed(el, level) {
    if (!el) return;
    processedLevels.set(el, level);
    transformedElements.add(el);
  }

  let monoReAdds = 0;
  let lastMonoReAddAt = 0;
  let styleReAdds = 0;

  // Changes that survive a lower level; the popup warns that a reload is needed.
  let maxAppliedLevel = 0;

  function hostname() {
    if (!isTopFrame()) return "";
    return normalizeHost(location.hostname || "");
  }

  let storageLastError = null;
  function storageGet(keys) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      // Never let a lost callback stall the apply chain (and with it the
      // popup's apply response) forever.
      setTimeout(() => finish({}), 2000);
      try {
        chrome.storage.local.get(keys, (res) => {
          if (chrome.runtime.lastError) { storageLastError = chrome.runtime.lastError.message || String(chrome.runtime.lastError); logEvent("error", hostname(), { where: "storage.get", message: storageLastError }); finish({}); return; }
          storageLastError = null;
          finish(res || {});
        });
      } catch (e) {
        storageLastError = String(e && e.message ? e.message : e);
        logEvent("error", hostname(), { where: "storage.get", message: storageLastError });
        finish({});
      }
    });
  }

  // Self-write tracking: every DOM write we make must be idempotent. A write
  // with an unchanged value still produces a Chrome mutation record, which
  // feeds the observer and becomes a loop. These helpers compare first and
  // remember the value we wrote so the observer can ignore our own echo.
  const selfWrittenAttrs = new WeakMap();
  function markSelfWrite(el, name) {
    if (!el || !el.getAttribute) return;
    try {
      let m = selfWrittenAttrs.get(el);
      if (!m) { m = Object.create(null); selfWrittenAttrs.set(el, m); }
      m[name] = el.getAttribute(name);
    } catch (e) {}
  }
  function isSelfWrite(el, name) {
    try {
      const m = selfWrittenAttrs.get(el);
      if (!m || !Object.prototype.hasOwnProperty.call(m, name)) return false;
      const expected = m[name];
      delete m[name];
      return expected === el.getAttribute(name);
    } catch (e) { return false; }
  }
  function setAttrIfChanged(el, name, value) {
    if (!el || !el.getAttribute || !el.setAttribute) return false;
    const str = String(value);
    try {
      if (el.getAttribute(name) === str) return false;
      el.setAttribute(name, str);
      markSelfWrite(el, name);
      return true;
    } catch (e) { return false; }
  }
  function removeAttrIfPresent(el, name) {
    if (!el || !el.getAttribute || !el.removeAttribute) return false;
    try {
      if (el.getAttribute(name) === null) return false;
      el.removeAttribute(name);
      markSelfWrite(el, name);
      return true;
    } catch (e) { return false; }
  }
  function syncHtmlClass(cls, on) {
    const html = document.documentElement;
    if (!html || !html.classList) return false;
    try {
      const has = html.classList.contains(cls);
      if (has === !!on) return false;
      if (typeof html.classList.toggle === "function") html.classList.toggle(cls, !!on);
      else if (on) html.classList.add(cls);
      else html.classList.remove(cls);
      return true;
    } catch (e) { return false; }
  }
  function setStyleProp(el, prop, value) {
    try {
      if (!el || !el.style) return false;
      if (el.style[prop] === value) return false;
      el.style[prop] = value;
      markSelfWrite(el, "style");
      return true;
    } catch (e) { return false; }
  }
  // Re-show / placeholder re-add budget: a site that removes our placeholder
  // and shows the element again must not cause an endless fight. After the
  // limit we stop for a cooldown, then allow another small burst.
  const MAX_REAPPLY_COUNT = 3;
  const REAPPLY_WINDOW_MS = 5000;
  const REAPPLY_COOLDOWN_MS = 10000;
  const reapplyBudgets = new WeakMap();
  const placeholderReaddBudgets = new WeakMap();
  function allowBudget(map, el) {
    if (!el) return false;
    const now = Date.now();
    let s = map.get(el);
    if (!s) { s = { count: 0, windowStart: now, cooldownUntil: 0 }; map.set(el, s); }
    if (s.cooldownUntil) {
      if (now < s.cooldownUntil) return false;
      s.cooldownUntil = 0; s.count = 0; s.windowStart = now;
    }
    if (now - s.windowStart > REAPPLY_WINDOW_MS) { s.windowStart = now; s.count = 0; }
    if (s.count >= MAX_REAPPLY_COUNT) { s.cooldownUntil = now + REAPPLY_COOLDOWN_MS; return false; }
    s.count++;
    return true;
  }
  function budgetBlocked(map, el) {
    const s = el && map.get(el);
    return !!(s && s.cooldownUntil && Date.now() < s.cooldownUntil);
  }
  function setLevelAttr(level) {
    try {
      setAttrIfChanged(document.documentElement, "data-dopamine-level", String(level));
    } catch (e) {}
  }

  function isInternal(el) {
    try {
      if (!el || !el.getAttribute) return false;
      if (el.getAttribute("data-db-internal") === "1") return true;
      if (el.id && el.id.indexOf("db-") === 0) return true;
      if (el.classList && Array.from(el.classList).some((c) => c.indexOf("db-") === 0)) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  // ---------- CSS injection ----------
  let lastStyleReAddAt = 0;
  function ensureStyle() {
    const existing = document.getElementById("db-style");
    if (existing) {
      try { if (existing.disabled) existing.disabled = false; } catch (e) {}
      if (existing.textContent && existing.textContent.indexOf("db-hide-shorts") !== -1) return;
      try { existing.remove(); } catch (e) {}
    }
    if (Date.now() - lastStyleReAddAt > 5000) styleReAdds = 0;
    if (styleReAdds >= MAX_STYLE_READDS) return;
    styleReAdds++;
    lastStyleReAddAt = Date.now();
    const s = document.createElement("style");
    s.id = "db-style";
    s.setAttribute("data-db-internal", "1");
    s.textContent = `
      html.db-no-anim *, html.db-no-anim *::before, html.db-no-anim *::after {
        animation: none !important;
        transition: none !important;
        scroll-behavior: auto !important;
      }
      .db-mono-overlay {
        position: fixed; inset: 0; z-index: 2147483647;
        pointer-events: none; background: transparent;
        contain: strict; transform: translateZ(0);
        backdrop-filter: grayscale(100%);
        -webkit-backdrop-filter: grayscale(100%);
      }
      /* Fallback 1: media elements. Only when backdrop-filter is unavailable,
         so the overlay and this filter do not both run (double grayscale was
         the main cause of scroll jank). */
      @supports not ((backdrop-filter: grayscale(100%)) or (-webkit-backdrop-filter: grayscale(100%))) {
        html.db-mono img, html.db-mono video, html.db-mono canvas,
        html.db-mono picture, html.db-mono iframe,
        html.db-mono [style*="background-image"] {
          filter: grayscale(100%) !important;
          -webkit-filter: grayscale(100%) !important;
        }
      }
      /* Fallback 2: root filter. Only used when backdrop-filter is unsupported.
         It breaks fixed-position elements, so it is never the default. */
      html.db-mono-root, html.db-mono-root body {
        filter: grayscale(100%) !important;
      }
      /* Fullscreen turns grey only while a level is active. */
      html.db-mono :fullscreen, html.db-mono :-webkit-full-screen,
      html.db-mono:fullscreen, html.db-mono:-webkit-full-screen {
        filter: grayscale(100%) !important;
      }
      .db-placeholder {
        pointer-events: none;
        display: inline-block; box-sizing: border-box; vertical-align: top;
        border: 1px dashed #888; padding: 2px 4px; margin: 0;
        color: #555; font-size: 12px; line-height: 1.3; background: #f2f2f2;
        word-break: break-word; overflow: hidden; max-width: 100%;
        text-align: left; border-radius: 2px;
      }
      .db-placeholder-sm {
        font-size: 10px; padding: 0 2px; border: 0; background: transparent;
        color: #888;
      }
      html.db-max img, html.db-max svg,
      html.db-max [class~="icon"], html.db-max i[class~="fa"],
      html.db-max [class*=" icon "], html.db-max [class*="icon-"] {
        display: none !important;
      }
      /* Keep controls usable: restore icons and descendants inside interactive elements. */
      html.db-max button img, html.db-max button svg, html.db-max button i,
      html.db-max button [class~="icon"], html.db-max button [class*="icon-"],
            html.db-max [role="button"] img, html.db-max [role="button"] svg, html.db-max [role="button"] i, html.db-max [role="button"] [class~="icon"],
      html.db-max [role="button"] [class*="icon-"] {
        display: inline !important;
        max-width: 2em; max-height: 2em;
      }
      /* Remove background thumbnails. Narrowed from "*" to links, buttons and
         elements with an inline background-image to reduce style recalc cost on
         large DOMs (YouTube). Class-based backgrounds on other elements may
         remain, but thumbnails are predominantly <img>/inline-style. */
      html.db-max a, html.db-max button, html.db-max [style*="background-image"] {
        background-image: none !important;
      }
      /* Hide embedded content in MAX. */
      html.db-max iframe, html.db-max object, html.db-max embed {
        display: none !important;
      }

      /* Some sites (for example YouTube's yt-img-shadow) put the image inside
         a custom element, so the document-level img rule cannot reach it.
         Hide the host itself, while keeping controls in buttons usable. */
      html.db-max yt-img-shadow:not(button yt-img-shadow):not([role="button"] yt-img-shadow),
      html.db-max ytd-merch-shelf-item-renderer #img-container,
      html.db-max ytd-merch-shelf-item-renderer .img-container,
      html.db-max ytd-product-item-renderer #image-container,
      html.db-max ytd-thumbnail,
      html.db-max yt-image,
      html.db-max yt-thumbnail-view-model,
      html.db-max .ytThumbnailViewModelImage,
      html.db-max a#thumbnail {
        display: none !important;
      }
      /* Custom only (default OFF): hide Shorts / Reels shelves and links. */
      html.db-hide-shorts a[href^="/shorts"],
      html.db-hide-shorts a[href*="/shorts/"],
      html.db-hide-shorts a[href$="/shorts"],
      html.db-hide-shorts a[href*="/reels/"],
      html.db-hide-shorts a[href$="/reels"],
      html.db-hide-shorts ytd-reel-shelf-renderer,
      html.db-hide-shorts ytd-rich-shelf-renderer[is-shorts],
      html.db-hide-shorts ytd-rich-item-renderer:has(a[href*="/shorts/"]),
      html.db-hide-shorts ytd-video-renderer:has(a[href*="/shorts/"]),
      html.db-hide-shorts ytd-compact-video-renderer:has(a[href*="/shorts/"]),
      html.db-hide-shorts ytd-grid-video-renderer:has(a[href*="/shorts/"]),
      html.db-hide-shorts ytd-reel-item-renderer {
        display: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(s);
  }

  function backdropFilterSupported() {
    try {
      if (!window.CSS || !CSS.supports) return false;
      return CSS.supports("backdrop-filter", "grayscale(100%)") ||
        CSS.supports("-webkit-backdrop-filter", "grayscale(100%)");
    } catch (e) {
      return false;
    }
  }

  function applyClasses() {
    const html = document.documentElement;
    if (!html) return;
    // Compare before writing: same-value writes still fire mutations in Chrome.
    syncHtmlClass("db-no-anim", !!features.animStop);
    syncHtmlClass("db-mono", !!features.mono);
    syncHtmlClass("db-max", !!features.imageRemove);
    syncHtmlClass("db-mono-root", !!features.mono && !backdropFilterSupported());
    syncHtmlClass("db-hide-shorts", !!features.shortsHide);
    // The level attribute must agree with the synthetic level for every
    // feature set (favicon/animStop/shortsBlock-only custom used to report
    // 0 here, videoCanvasBlock-only reported 0 instead of 3).
    setLevelAttr(currentLevelSynthetic());
    syncScrollStop();
    updateMonoOverlay(features.mono ? 1 : 0);
    try {
      setAttrIfChanged(html, "data-dopamine-webgl", features.webglDisable ? "1" : "0");
    } catch (e) {}
  }
  // The MutationObserver watches html class/data-dopamine-webgl. Only
  // reapply when the expected state is actually missing; calling applyClasses
  // unconditionally from its own attribute mutations causes an endless loop.
  function htmlClassesNeedReapply() {
    try {
      const html = document.documentElement;
      if (!html || !html.classList) return false;
      const expected = {
        "db-no-anim": !!features.animStop,
        "db-mono": !!features.mono,
        "db-max": !!features.imageRemove,
        "db-mono-root": !!features.mono && !backdropFilterSupported(),
        "db-hide-shorts": !!features.shortsHide,
      };
      for (const name of Object.keys(expected)) {
        if (html.classList.contains(name) !== expected[name]) return true;
      }
      return html.getAttribute("data-dopamine-webgl") !== (features.webglDisable ? "1" : "0");
    } catch (e) { return false; }
  }
  function htmlAttrDrifted() {
    try {
      const html = document.documentElement;
      if (!html) return false;
      if (htmlClassesNeedReapply()) return true;
      if (html.getAttribute("data-dopamine-level") !== String(currentLevelSynthetic())) return true;
      return false;
    } catch (e) { return false; }
  }

  // ---------- Favicon replacement ----------
  function blankFavicon(link) {
    if (!link || isInternal(link)) return;
    const currentHref = (function () { try { return link.getAttribute("href"); } catch (e) { return null; } })();
    const isBlank = (currentHref === BLANK_FAVICON);
    if (!faviconOriginals.has(link)) {
      let snapshot = null;
      if (!isBlank) {
        try { snapshot = link.cloneNode(false); } catch (e) { snapshot = null; }
      }
      faviconOriginals.set(link, { snapshot: snapshot, originalHref: isBlank ? null : currentHref });
    } else {
      const entry = faviconOriginals.get(link);
      // Refresh snapshot if the site changed the favicon since we last blanked.
      if (entry && currentHref && currentHref !== BLANK_FAVICON && currentHref !== entry.originalHref) {
        let snapshot = null;
        try { snapshot = link.cloneNode(false); } catch (e) { snapshot = null; }
        faviconOriginals.set(link, { snapshot: snapshot, originalHref: currentHref });
      }
      // If we ever recorded a blank href as original, normalize to null.
      if (entry && entry.originalHref === BLANK_FAVICON) {
        entry.originalHref = null;
        entry.snapshot = null;
      }
    }
    const wasBlank = (function () { try { return link.getAttribute("href") === BLANK_FAVICON; } catch (e) { return false; } })();
    // Blank the href first (guarded), then remove the link.
    // Chrome often keeps showing the old tab icon when only the href of an
    // existing <link rel=icon> is rewritten (Level 2 favicon stayed visible
    // in real use). Removing the site's icon links from the DOM and leaving
    // only our blank link forces the tab icon to update; the snapshots above
    // are what scheduleFaviconRestore re-attaches at Level 0.
    try { setAttrIfChanged(link, "href", BLANK_FAVICON); } catch (e) {}
    try { if (link.parentNode) link.remove(); } catch (e) {}
    if (!wasBlank) logEvent("favicon", hostname(), { action: "blank" });
  }

  // Runs on every pass while the favicon feature is on: a SPA can swap the
  // icon later, and that link must be blanked again.
  function replaceFavicons() {
    if (!guardAlive()) return;
    if (!features.favicon) return;
    try {
      document.querySelectorAll('link[rel*="icon" i]').forEach((link) => { blankFavicon(link); });
      if (insertedFaviconLink && !insertedFaviconLink.isConnected) insertedFaviconLink = null;
      if (!insertedFaviconLink) {
        const l = document.createElement("link");
        try { l.setAttribute("rel", "icon"); } catch (e) { l.rel = "icon"; }
        l.setAttribute("data-db-internal", "1");
        try { l.setAttribute("href", BLANK_FAVICON); } catch (e) {}
        try { l.href = BLANK_FAVICON; } catch (e) {}
        (document.head || document.documentElement).appendChild(l);
        insertedFaviconLink = l;
        logEvent("favicon", hostname(), { action: "blank", inserted: true });
      }
    } catch (e) {}
  }

  function hasBlankFaviconLink() {
    let has = false;
    try {
      document.querySelectorAll('link[rel*="icon" i]').forEach((l) => {
        try { if (l.getAttribute("href") === BLANK_FAVICON) has = true; } catch (e) {}
      });
    } catch (e) {}
    return has;
  }

  function cancelFaviconRestoreTimers() {
    if (faviconRestoreTimer) { try { clearTimeout(faviconRestoreTimer); } catch (e) {} faviconRestoreTimer = null; }
    if (faviconRestoreRetryTimer) { try { clearTimeout(faviconRestoreRetryTimer); } catch (e) {} faviconRestoreRetryTimer = null; }
    faviconRestoreGen++;
  }

  function syncFaviconWatch() {
    if (features.favicon && enabled) {
      cancelFaviconRestoreTimers();
      if (!faviconWatchTimer) {
        faviconWatchTimer = setInterval(() => { try { replaceFavicons(); } catch (e) {} }, 2000);
      }
    } else if (faviconWatchTimer) {
      clearInterval(faviconWatchTimer);
      faviconWatchTimer = null;
    }
  }

  function extensionAlive() {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
  }

  // Orphaned content script (extension reloaded/updated while the page stays
  // open): chrome.runtime.id disappears, storage/messages stop, but every
  // listener, observer, timer and DOM change below would otherwise live on
  // with the features frozen at reload time. The capture-phase click listener
  // kept preventDefault-ing /shorts links, the play listener kept pausing
  // video, the MutationObserver kept queueing scans, and a reading view left
  // the original body detached forever -- all of which reads as "clicks do
  // nothing". Every entry point therefore checks guardAlive() first; the
  // first failed check tears this instance down completely, exactly once.
  let orphanTeardownDone = false;
  // Open shadow roots are tracked per instance (re-injection must observe them
  // again). shadowHosts lets collectCandidates reach roots hosted anywhere in
  // the scope being scanned.
  const shadowHosts = new Set();
  const observedShadowRoots = new WeakSet();
  const shadowHostObservers = new Map();
  let pendingShadowDiscovery = true;
  let titleObserver = null;
  let htmlObserver = null;
  let hrefPollTimer = null;
  let orphanPollTimer = null;
  function guardAlive() {
    if (instanceDead) return false;
    if (extensionAlive()) return true;
    teardownOrphan();
    return false;
  }
  function teardownOrphan() {
    if (orphanTeardownDone) return;
    orphanTeardownDone = true;
    // A taken-over (still-live) instance must go fully inert: its
    // onMessage/storage/capture listeners stay registered, so every
    // entry point checks instanceDead via guardAlive and no-ops,
    // leaving the new instance as the only responder.
    instanceDead = true;
    // Freeze every feature off first, so any callback already queued behind
    // this one no-ops instead of re-applying effects during teardown.
    try {
      enabled = false;
      for (const k of Object.keys(features)) features[k] = false;
      lastFeatures = Object.assign({}, features);
    } catch (e) {}
    // Stop all future work from this instance.
    try { if (observer) { observer.disconnect(); observer = null; } } catch (e) {}
    try { if (htmlObserver) { htmlObserver.disconnect(); htmlObserver = null; } } catch (e) {}
    try { if (titleObserver) { titleObserver.disconnect(); titleObserver = null; } } catch (e) {}
    try { if (self.__dbContentNavHook === contentNavHook) self.__dbContentNavHook = null; } catch (e) {}
    try { if (self.__dbContentShadowHook === contentShadowHook) self.__dbContentShadowHook = null; } catch (e) {}
    try { for (const t of placeholderRetryTimers) { clearTimeout(t); } placeholderRetryTimers.clear(); } catch (e) {}
    try {
      for (const rec of shadowHostObservers.values()) { try { rec.observer.disconnect(); } catch (e) {} }
      shadowHostObservers.clear();
      shadowHosts.clear();
    } catch (e) {}
    try { if (hrefPollTimer) { clearInterval(hrefPollTimer); hrefPollTimer = null; } } catch (e) {}
    try { if (orphanPollTimer) { clearInterval(orphanPollTimer); orphanPollTimer = null; } } catch (e) {}
    try { if (faviconWatchTimer) { clearInterval(faviconWatchTimer); faviconWatchTimer = null; } } catch (e) {}
    try { if (processTimer) { clearTimeout(processTimer); processTimer = null; } } catch (e) {}
    try { if (spaTimer) { clearTimeout(spaTimer); spaTimer = null; } } catch (e) {}
    try { cancelFaviconRestoreTimers(); } catch (e) {}
    // Text filter is a separate orphan script; switching it off restores the
    // text it hid and disconnects its observer.
    try {
      if (window.DBTextFilter && window.DBTextFilter.configure) {
        window.DBTextFilter.configure({ enabled: false, url: location.href, level: 0 });
      }
    } catch (e) {}
    // Reading view: remove it and put the detached original body back.
    try {
      document.querySelectorAll("#db-reading").forEach((n) => { try { n.remove(); } catch (e) {} });
      readingContainer = null;
      if (readingSavedNodes && document.body) {
        // Always put the detached originals back, even if the site added
        // nodes to body meanwhile: discarding them deletes the app root
        // for good, which is exactly "clicks do nothing, close the tab".
        const nodes = readingSavedNodes;
        const ref = document.body.firstChild || null;
        for (const n of nodes) { try { if (!n.isConnected) document.body.insertBefore(n, ref); } catch (e) {} }
      }
      readingSavedNodes = null;
      readingMode = false;
      readingUrl = "";
      clearReadingRetry();
      const rs = document.getElementById("db-reading-style");
      if (rs) { try { rs.remove(); } catch (e) {} }
      readingStyleEl = null;
    } catch (e) {}
    // Favicons: re-attach the site's originals, drop our blank link.
    try {
      const descriptors = collectFaviconDescriptors();
      removeBlankedFaviconLinks();
      faviconOriginals.clear();
      pendingFaviconRestoreDescriptors = null;
      const head = document.head || document.documentElement;
      for (const d of descriptors) {
        try {
          const l = document.createElement("link");
          if (d.rel) l.setAttribute("rel", d.rel);
          const href = cacheBustHref(d.href);
          if (href) l.setAttribute("href", href);
          if (d.attrs) { for (const a of Object.keys(d.attrs)) { try { l.setAttribute(a, d.attrs[a]); } catch (e) {} } }
          head.appendChild(l);
        } catch (e) {}
      }
    } catch (e) {}
    // Membrane, placeholders, stylesheet, classes, level attributes.
    try { document.querySelectorAll(".db-mono-overlay").forEach((n) => { try { n.remove(); } catch (e) {} }); } catch (e) {}
    try { document.querySelectorAll(".db-placeholder").forEach((n) => { try { n.remove(); } catch (e) {} }); } catch (e) {}
    try { scrollStopCapY = null; const st2 = document.getElementById("db-scroll-stop-toast"); if (st2) st2.remove(); } catch (e) {}
    try { const st = document.getElementById("db-style"); if (st) st.remove(); } catch (e) {}
    try {
      const html = document.documentElement;
      if (html && html.classList) html.classList.remove("db-mono", "db-mono-root", "db-max", "db-no-anim", "db-reading-mode", "db-hide-shorts");
      if (html) { html.setAttribute("data-dopamine-level", "0"); html.setAttribute("data-dopamine-webgl", "0"); }
    } catch (e) {}
    // Restore every element we hid (modifiedElements is the superset of the
    // per-level buckets) and every media element we muted.
    try {
      for (const el of Array.from(modifiedElements)) { if (el) restoreStyle(el); }
      modifiedElements.clear();
      hiddenByLevel2.clear();
      hiddenByLevel3.clear();
      hiddenByLevel4.clear();
    } catch (e) {}
    try {
      for (const el of Array.from(mutedElements)) {
        if (!el) continue;
        const origMuted = mediaOriginalMuted.get(el);
        try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
        if (mediaOriginalAutoplay.has(el)) {
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
        }
      }
      mutedElements.clear();
    } catch (e) {}
    try {
      createdPlaceholders.clear();
      transformedElements.clear();
      pendingRoots.clear();
      pendingCandidates.length = 0;
      dirtyPlaceholders.clear();
      processQueued = false;
      monoReAdds = 0;
      lastMonoReAddAt = 0;
    } catch (e) {}
  }

  // Snapshot of the state at the moment the mono membrane is attached.
  function logMonoOverlayShown() {
    try {
      let matched = null;
      try {
        if (S.findOverrideForHost) matched = S.findOverrideForHost(siteOverrides, hostname());
      } catch (e) { matched = null; }
      const siteCustom = (S.findSiteCustomSettingsForHost ? S.findSiteCustomSettingsForHost(siteCustomSettings, hostname()) : (siteCustomSettings && siteCustomSettings[hostname()])) || null;
      logEvent("mono_overlay", hostname(), {
        reason: "mono feature active",
        effectiveLevel: currentLevelSynthetic(),
        appliedEffectiveLevel: appliedEffectiveLevel,
        currentLevel: currentLevel,
        "features.mono": !!features.mono,
        features: Object.assign({}, features),
        mode: mode,
        hostname: hostname(),
        globalLevel: globalLevel,
        userLevel: userLevel,
        siteOverrideKey: matched ? matched.key : null,
        siteOverrideLevel: matched ? matched.level : null,
        customSettings: Object.assign({}, customSettings),
        siteCustomSettings: siteCustom ? Object.assign({}, siteCustom) : null,
      });
    } catch (e) {}
  }

  const MONO_CAUSE_LABELS = {
    globalLevel_mismatch: "globalLevel が1以上（設定値と表示の食い違い）",
    site_override: "サイト別上書きが1以上",
    custom_mono: "カスタムモードでmonoだけON",
    model_cap: "モデル判定のcapが残っている",
    orphan_script: "孤児content scriptの膜残留",
    bfcache_restore: "bfcache復元で旧表示が残っている",
    storage_failure: "storage読み取り失敗のフォールバック",
    unknown: "原因不明",
  };

  async function readModelCapForHost(h) {
    try {
      const host = h || hostname();
      const caps = await readModelCapsObject();
      const v = caps[host];
      const MODEL_CAP_TTL_MS = 10 * 60 * 1000;
      if (!v || typeof v.level !== "number" || typeof v.at !== "number") return null;
      if (Date.now() - v.at > MODEL_CAP_TTL_MS) return null;
      return { key: host, level: v.level, at: v.at };
    } catch (e) { return null; }
  }

  // Find the most likely cause when the mono membrane is shown while the mono
  // feature is OFF. Saves the verdict for the popup and writes a full log entry.
  async function diagnoseMonoResidual(reason, removed) {
    try {
      const host = hostname();
      const data = await storageGet(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "mode", "customSettings", "siteCustomSettings", "disabledSites", "siteCustomModes", "escapeOverrides"]);
      const storageFailed = !!storageLastError;
      const rawOverrides = normalizeOverrides(data.siteOverrides);
      const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
      const escapeOverrides = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
      const nowTs = Date.now();
      const activeOverrides = {};
      for (const k of Object.keys(rawOverrides)) {
        const exp = expiryMap[k];
        if (exp && nowTs > exp) continue;
        activeOverrides[k] = rawOverrides[k];
      }
      const gLevel = clampLevel(data.globalLevel, 0);
      const override = S.findOverrideForHost ? S.findOverrideForHost(activeOverrides, host) : null;
      const stMode = data.mode === "custom" ? "custom" : "level";
      const stCustom = normalizeCustomSettings(data.customSettings);
      const rawSiteCustom = normalizeSiteCustomSettings(data.siteCustomSettings);
      const activeSiteCustom = {};
      for (const k of Object.keys(rawSiteCustom)) {
        // New-format escapeOverrides ({maxLevel, ...}) are an independent
        // escape layer, not a site-custom expiry; only legacy entries carry
        // expiresAt for this filter.
        const esc = escapeOverrides[k];
        const exp = (esc && typeof esc.maxLevel !== "number" && typeof esc.expiresAt === "number") ? esc.expiresAt : expiryMap[k];
        if (exp && nowTs > exp) continue;
        activeSiteCustom[k] = rawSiteCustom[k];
      }
      const siteCustom = S.findSiteCustomSettingsForHost ? S.findSiteCustomSettingsForHost(activeSiteCustom, host) : (activeSiteCustom[host] || null);
      const mergedCustom = resolveEffective({
        enabled: data.enabled, globalLevel: data.globalLevel, siteOverrides: data.siteOverrides,
        siteOverrideExpiry: data.siteOverrideExpiry, siteCustomSettings: data.siteCustomSettings,
        disabledSites: data.disabledSites, siteCustomModes: data.siteCustomModes,
        escapeOverrides: data.escapeOverrides,
        mode: data.mode, customSettings: data.customSettings,
      }, host, nowTs).features;
      void siteCustom;
      const modelCap = await readModelCapForHost(host);
      const alive = extensionAlive();

      let cause = "unknown";
      if (data.enabled !== false && gLevel >= 1) cause = "globalLevel_mismatch";
      else if (override && override.level >= 1) cause = "site_override";
      else if (stMode === "custom" && mergedCustom.mono) cause = "custom_mono";
      else if (modelCap) cause = "model_cap";
      else if (!alive) cause = "orphan_script";
      else if (bfcacheRestoreAt && (Date.now() - bfcacheRestoreAt) < 15000) cause = "bfcache_restore";
      else if (storageFailed) cause = "storage_failure";

      const causeLabel = MONO_CAUSE_LABELS[cause] || MONO_CAUSE_LABELS.unknown;
      const removedInfo = removed || { overlay: false, strayOverlayCount: 0, monoClass: false };
      const line = "モノクロ膜の原因: " + causeLabel + (removedInfo.overlay || removedInfo.strayOverlayCount || removedInfo.monoClass ? "（膜を削除済み）" : "");
      const fullState = {
        globalLevel: gLevel,
        siteOverrides: activeOverrides,
        siteOverrideMatched: override || null,
        mode: stMode,
        customSettings: stCustom,
        siteCustomSettings: activeSiteCustom,
        mergedCustomSettings: mergedCustom,
        effectiveLevel: currentLevelSynthetic(),
        appliedEffectiveLevel: appliedEffectiveLevel,
        currentLevel: currentLevel,
        userLevel: userLevel,
        features: Object.assign({}, features),
        hostname: host,
        enabled: enabled,
        modelCap: modelCap || null,
        extensionAlive: alive,
        bfcacheRestoreAt: bfcacheRestoreAt || null,
        storageFailed: storageFailed,
      };
      const record = {
        at: Date.now(),
        hostname: host,
        cause: cause,
        causeLabel: causeLabel,
        line: line,
        reason: reason || "",
        removed: removedInfo,
        fullState: fullState,
      };
      lastMonoDiagnosis = record;
      logEvent("mono_diagnosis", host, Object.assign({}, fullState, {
        cause: cause,
        causeLabel: causeLabel,
        line: line,
        reason: record.reason,
        removed: removedInfo,
        hostname: host,
      }));
      try {
        if (chrome && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ monoDiagnosis: record }, () => { void chrome.runtime.lastError; });
        }
      } catch (e) {}
      return record;
    } catch (e) { return null; }
  }

  // Monochrome OFF must never keep the mono membrane. Remove any leftover
  // overlay or mono class, log the removal, then diagnose the cause.
  let monoSelfHealLogged = false;
  let lastStrayOverlayScanAt = 0;
  function selfHealMonoResidual(reason) {
    try {
      const html = document.documentElement;
      // Fast path: nothing to heal while the overlay is expected on screen.
      if (extensionAlive() && features.mono) { monoSelfHealLogged = false; return false; }
      const hadMonoClass = !!(html && html.classList && (html.classList.contains("db-mono") || html.classList.contains("db-mono-root")));
      const ov = document.getElementById("db-mono-overlay");
      // Full class scan at most every 2s when nothing looks wrong: this runs
      // on every processPending pass, and a whole-DOM scan there starves
      // click handling on large SPAs.
      const stray = [];
      if (ov || hadMonoClass || Date.now() - lastStrayOverlayScanAt >= 2000) {
        lastStrayOverlayScanAt = Date.now();
        try { document.querySelectorAll(".db-mono-overlay").forEach((n) => { if (n !== ov) stray.push(n); }); } catch (e) {}
      }
      if (!extensionAlive()) {
        teardownOrphan();
        return true;
      }
      if (!ov && !hadMonoClass && !stray.length) { monoSelfHealLogged = false; return false; }
      if (hadMonoClass) { try { html.classList.remove("db-mono", "db-mono-root"); } catch (e) {} }
      if (ov) { try { ov.remove(); } catch (e) {} }
      for (const n of stray) { try { n.remove(); } catch (e) {} }
      monoReAdds = 0;
      lastMonoReAddAt = 0;
      const removedInfo = { overlay: !!ov, strayOverlayCount: stray.length, monoClass: hadMonoClass };
      if (!monoSelfHealLogged) {
        monoSelfHealLogged = true;
        logEvent("mono_self_heal", hostname(), {
          reason: reason || "residual with mono off",
          effectiveLevel: currentLevelSynthetic(),
          appliedEffectiveLevel: appliedEffectiveLevel,
          currentLevel: currentLevel,
          "features.mono": !!features.mono,
          mode: mode,
          hostname: hostname(),
          globalLevel: globalLevel,
          userLevel: userLevel,
          enabled: enabled,
          overlayInDom: !!ov,
          strayOverlayCount: stray.length,
          monoClass: hadMonoClass,
          removed: removedInfo,
        });
      }
      diagnoseMonoResidual(reason || "residual with mono off", removedInfo);
      return true;
    } catch (e) { return false; }
  }

  function updateMonoOverlay(level) {
    const id = "db-mono-overlay";
    if (!extensionAlive()) {
      teardownOrphan();
      return;
    }
    // Make sure the overlay's CSS exists before we create it, so a level change
    // that happens before the next processPending pass still shows grey.
    try { ensureStyle(); } catch (e) {}
    let el = document.getElementById(id);
    if (level < 1) {
      // Remove every membrane, not just the first: duplicates left by an
      // earlier content-script instance would keep covering the page.
      try { document.querySelectorAll(".db-mono-overlay").forEach((n) => { try { n.remove(); } catch (e) {} }); } catch (e) {}
      if (el) { try { el.remove(); } catch (e) {} }
      monoReAdds = 0;
      lastMonoReAddAt = 0;
      return;
    }
    if (el) {
      // The membrane must never eat clicks, even if our stylesheet was
      // removed or blocked: pin pointer-events inline on the live element
      // and drop any duplicate membranes.
      try {
        const full = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:transparent;contain:strict;transform:translateZ(0);backdrop-filter:grayscale(100%);-webkit-backdrop-filter:grayscale(100%);display:block;visibility:visible;opacity:1;";
        if (el.style.cssText !== full) { el.style.cssText = full; markSelfWrite(el, "style"); }
      } catch (e) {}
      try {
        document.querySelectorAll(".db-mono-overlay").forEach((n) => { if (n !== el) { try { n.remove(); } catch (e) {} } });
      } catch (e) {}
      return;
    }

    // Limited self-heal: at most MAX_MONO_READDS attempts, 1 per second.
    // Reset the counter after a quiet period so a site that deletes the
    // membrane repeatedly cannot permanently disable monochrome.
    const now = Date.now();
    if (now - lastMonoReAddAt > 5000) monoReAdds = 0;
    if (monoReAdds > 0) {
      if (monoReAdds >= MAX_MONO_READDS) {
        // Budget refills after a quiet period; schedule the retry instead
        // of waiting for an unrelated mutation that may never come.
        setTimeout(() => { try { if (features.mono) updateMonoOverlay(1); } catch (e) {} }, 5100);
        return;
      }
      if (now - lastMonoReAddAt < MONO_READD_INTERVAL_MS) {
        setTimeout(() => { try { if (features.mono) updateMonoOverlay(1); } catch (e) {} }, MONO_READD_INTERVAL_MS + 50);
        return;
      }
    }
    monoReAdds++;
    lastMonoReAddAt = now;

    el = document.createElement("div");
    el.id = id;
    el.className = "db-mono-overlay";
    el.setAttribute("data-db-internal", "1");
    // Inline, not only in the stylesheet: if db-style is removed/blocked an
    // unstyled fixed overlay would swallow every click on the page.
    try {
      el.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:transparent;contain:strict;transform:translateZ(0);backdrop-filter:grayscale(100%);-webkit-backdrop-filter:grayscale(100%);";
    } catch (e) {}
    // Append under <html>, not <body>: X's React root re-renders body children,
    // but the root element's own children stay.
    const root = document.documentElement || document.body;
    if (root) root.appendChild(el);
    logMonoOverlayShown();
  }

  // ---------- Media handling ----------
  // A play that starts soon after a click or key press on the player itself (or
  // a wrapper of it) is user playback. Everything else is stopped.
  const GESTURE_WINDOW_MS = 1500;
  const GESTURE_ANCESTOR_DEPTH = 3;
  const PLAYBACK_KEYS = new Set([" ", "Spacebar", "k", "K", "Enter", "MediaPlayPause", "ArrowRight", "ArrowLeft", "j", "J", "l", "L", "f", "F", "m", "M"]);
  let gestureTarget = null;
  let gestureAt = 0;
  let lastKeydownAt = 0;
  let playbackKeyTarget = null;
  let playbackKeyAt = 0;

  function isPlaybackKey(e) {
    const key = (e && (e.key || e.code)) || "";
    return PLAYBACK_KEYS.has(String(key));
  }

  function nearMedia(media, node) {
    if (!media || !node || node.nodeType !== 1) return false;
    try {
      const tag = (node.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return false;
      if (node.isContentEditable) return false;
      if (node === media) return true;
      if (media.contains(node)) return true;
      // Walk up from the input node, not only from the media, so playback UI
      // that is a sibling of the media (e.g. YouTube player controls) counts.
      // Only an ancestor that holds this single media counts, so a click in a
      // feed with many videos never becomes user playback.
      let n = node;
      for (let i = 0; n && i < 8; i++, n = n.parentElement) {
        const nt = (n.tagName || "").toLowerCase();
        if (nt === "body" || nt === "html") break;
        if (n.contains && n.contains(media)) {
          let mediaCount = 0;
          try { mediaCount = n.querySelectorAll("video,audio").length; } catch (e) { mediaCount = 0; }
          return mediaCount <= 1;
        }
      }
    } catch (e) {}
    return false;
  }

  function markGesture(e) {
    if (!guardAlive()) return;
    const t = e && e.target;
    if (!t || t.nodeType !== 1) return;
    const tag = (t.tagName || "").toLowerCase();
    // Ignore input fields: typing there must not allow autoplay.
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (t.isContentEditable) return;
    const type = e && e.type;
    if (type === "keydown" && !isPlaybackKey(e)) return;
    if (type === "keydown") {
      playbackKeyTarget = t;
      playbackKeyAt = Date.now();
      lastKeydownAt = Date.now();
    }
    const ttag = (t.tagName || "").toLowerCase();
    if (ttag !== "body" && ttag !== "html") {
      gestureTarget = t;
      gestureAt = Date.now();
    }
  }

  function setupMediaInteraction() {
    ["pointerdown", "mousedown", "touchstart", "keydown", "click"].forEach((type) => {
      document.addEventListener(type, markGesture, true);
    });
  }

  // True only when the recent input happened on the media element itself or on
  // its playback UI. Walking up from the click target was too loose: a click on
  // the page background or a key press on <body> allowed autoplay. Now the walk
  // starts at the media and stops after a few levels.
  function isUserPlayback(media) {
    // Click / pointer gesture on the player or its controls.
    if (gestureTarget && gestureAt && Date.now() - gestureAt <= GESTURE_WINDOW_MS) {
      if (nearMedia(media, gestureTarget)) return true;
    }
    // Playback key, limited to player focus / nearby controls.
    if (playbackKeyTarget && playbackKeyAt && Date.now() - playbackKeyAt <= GESTURE_WINDOW_MS) {
      const ptag = (playbackKeyTarget.tagName || "").toLowerCase();
      if (ptag === "body" || ptag === "html") return true;
      if (nearMedia(media, playbackKeyTarget)) return true;
      try {
        const atag = (document.activeElement && document.activeElement.tagName || "").toLowerCase();
        if (atag === "body" || atag === "html") return true;
        if (nearMedia(media, document.activeElement)) return true;
      } catch (e) {}
    }
    return false;
  }

  function setupPlayBlock() {
    document.addEventListener("play", function (e) {
      if (!guardAlive()) return;
      if (!features.mediaMute && !features.videoCanvasBlock) return;
      const t = e.target;
      if (!t || (t.tagName !== "VIDEO" && t.tagName !== "AUDIO")) return;
      if (features.videoCanvasBlock && t.tagName === "VIDEO") {
        // MAX hides these elements; never let them play with sound.
        try { if (!mediaOriginalMuted.has(t)) mediaOriginalMuted.set(t, !!t.muted); } catch (err) {}
        try { t.pause(); } catch (err) {}
        try { t.muted = true; } catch (err) {}
        try { mutedElements.add(t); } catch (err) {}
        return;
      }
      // videoCanvasBlock alone does not block audio; only mediaMute does.
      // (Previously an AUDIO element was paused+muted here, so it played
      // audibly until restarted and then stopped.)
      if (!features.mediaMute) return;
      if (isUserPlayback(t)) {
        // The user started playback: restore the original muted state.
        try {
          const orig = mediaOriginalMuted.get(t);
          t.muted = (orig === undefined ? false : orig);
        } catch (err) {}
        // Keep originals so turning the feature off can restore autoplay.
        return;
      }
      try { t.pause(); } catch (err) {}
    }, true);
    document.addEventListener("volumechange", function (e) {
      if (!guardAlive() || !features.mediaMute) return;
      const t = e.target;
      if (!t || (t.tagName !== "VIDEO" && t.tagName !== "AUDIO")) return;
      if (t.muted || t.paused) return;
      if (isUserPlayback(t)) return;
      // Site unmuted a playing element behind our back: re-mute.
      if (mutedElements.has(t)) { try { t.muted = true; } catch (err) {} }
    }, true);
  }

  function currentLevelSynthetic() {
    if (S.syntheticLevelFromFeatures) return S.syntheticLevelFromFeatures(features);
    if (features.imageRemove || features.videoCanvasBlock || features.webglDisable) return 3;
    if (features.imageFrame || features.mediaMute) return 2;
    if (features.mono || features.favicon || features.animStop || features.shortsBlock) return 1;
    return 0;
  }

  // ---------- Candidate selector by level ----------
  let selectorCacheKey = null;
  let selectorCacheVal = "";
  function selectorFor(level) {
    // Called per mutation / per root; rebuilding the string each time was
    // measurable on busy pages. Features are the only input.
    const key = (features.imageFrame ? 1 : 0) + (features.imageRemove ? 2 : 0) +
      (features.mediaMute ? 4 : 0) + (features.videoCanvasBlock ? 8 : 0);
    if (key === selectorCacheKey) return selectorCacheVal;
    const parts = [];
    if (features.imageFrame || features.imageRemove) parts.push("img");
    if (features.imageRemove) parts.push("svg");
    if (features.mediaMute) parts.push("audio");
    if (features.mediaMute || features.videoCanvasBlock) parts.push("video");
    if (features.videoCanvasBlock) parts.push("canvas");
    selectorCacheKey = key;
    selectorCacheVal = parts.join(", ");
    return selectorCacheVal;
  }

  function doneLevel(el) {
    return processedLevels.get(el) || 0;
  }

  function insideReading(el) {
    if (!(readingMode && readingContainer && el)) return false;
    try {
      // contains() does not cross shadow boundaries. Walk from the element's
      // root host up to the light DOM so shadow descendants of the reading
      // container are excluded too.
      let node = el;
      for (let depth = 0; node && depth < 32; depth++) {
        if (readingContainer.contains(node)) return true;
        const root = node.getRootNode ? node.getRootNode() : null;
        if (root && root.nodeType === 11 && root.host) node = root.host;
        else break;
      }
    } catch (e) {}
    return false;
  }

  function collectCandidates(root, limit, deadline) {
    const sel = selectorFor();
    const res = { items: [], truncated: false };
    if (!sel) return res;
    const lvl = currentLevelSynthetic();
    const cap = (typeof limit === "number" && limit > 0) ? limit : MAX_SCAN_NODES_PER_PASS;
    const out = res.items;
    const visitedScopes = new Set();
    try {
      const scanScope = (scope) => {
        if (!scope || res.truncated || out.length >= cap) {
          if (out.length >= cap) res.truncated = true;
          return;
        }
        if (deadline && Date.now() > deadline) { res.truncated = true; return; }
        if (visitedScopes.has(scope)) return;
        visitedScopes.add(scope);
        if (scope.nodeType === 1 && scope.matches && scope.matches(sel) &&
            !isInternal(scope) && !insideReading(scope) && doneLevel(scope) < lvl) {
          out.push(scope);
          if (out.length >= cap) { res.truncated = true; return; }
        }
        // Visit shadow scopes first: a huge light DOM may hit the deadline on
        // every pass, which must not keep shadow images permanently queued.
        if (shadowHosts.size > 0) {
          for (const host of shadowHosts) {
            if (!host || !host.isConnected) continue;
            let inside = false;
            try { inside = (scope === host) || !!(scope.contains && scope.contains(host)); } catch (e) {}
            if (!inside) continue;
            let sr = null;
            try { sr = host.shadowRoot; } catch (e) {}
            if (!sr || visitedScopes.has(sr)) continue;
            scanScope(sr);
            if (res.truncated || out.length >= cap) return;
          }
        }
        if (scope.querySelectorAll && out.length < cap) {
          const nodes = scope.querySelectorAll(sel);
          for (let i = 0; i < nodes.length; i++) {
            if (out.length >= cap) { res.truncated = true; break; }
            // Time-box the scan itself, not just the transform chunk: walking
            // a huge NodeList of already-processed nodes used to blow the
            // whole frame budget before any chunking applied. A truncated
            // root is re-queued, and processed nodes are skipped cheaply.
            if (deadline && i > 0 && (i & 255) === 0 && Date.now() > deadline) { res.truncated = true; break; }
            const el = nodes[i];
            if (!isInternal(el) && !insideReading(el) && doneLevel(el) < lvl) out.push(el);
          }
        }
      };
      scanScope(root);
    } catch (e) {}
    return res;
  }

  // ---------- Placeholder labels ----------
  // Images smaller than this in both directions are icons (avatars, sprites).
  // A text placeholder there would break the layout, so they are only hidden.
  const SMALL_IMG_PX = 48;
  const LABEL_MAX_CHARS = 140;

  function cleanLabel(text) {
    if (text === null || text === undefined) return "";
    const t = String(text).replace(/\s+/g, " ").trim();
    if (!t) return "";
    return t.length > LABEL_MAX_CHARS ? t.slice(0, LABEL_MAX_CHARS) + "…" : t;
  }

  // More images than this means we left the card and reached the whole feed,
  // where a heading would belong to some unrelated item.
  const MAX_CARD_IMAGES = 6;
  const CARD_HEADING_SEL = "h1, h2, h3, h4, h5, h6, [role='heading'], #video-title";

  // One lookup per ancestor node, shared by every image in the same card.
  // Entries expire: SPAs reuse the same node and swap the title text.
  const CARD_CACHE_TTL_MS = 5000;
  const cardCache = new WeakMap();
  const placeholderLabelCache = new WeakMap();

  function cardInfo(node) {
    const info = { images: 0, label: "", at: Date.now() };
    try {
      // Count at most 7 images: beyond that the node is a whole feed, not a
      // card. Stop early to avoid walking huge subtrees on every label lookup.
      let cnt = 0;
      const imgs = node.querySelectorAll("img");
      for (let i = 0; i < imgs.length && cnt < 7; i++) cnt++;
      info.images = cnt;
    } catch (e) { info.images = 0; }
    if (info.images > MAX_CARD_IMAGES) return info;

    let heading = null;
    try { heading = node.querySelector(CARD_HEADING_SEL); } catch (e) {}
    if (heading) {
      info.label = cleanLabel(heading.getAttribute("aria-label")) || cleanLabel(heading.textContent);
      if (info.label) return info;
    }
    // A link with visible text in the same card (YouTube title links).
    let link = null;
    try { link = node.querySelector("a[aria-label], a#video-title-link, a[title]"); } catch (e) {}
    if (link) {
      info.label = cleanLabel(link.getAttribute("aria-label")) || cleanLabel(link.getAttribute("title"));
    }
    return info;
  }

  function labelFromAncestors(el) {
    let node = el.parentElement;
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      let info = cardCache.get(node);
      if (!info || Date.now() - info.at > CARD_CACHE_TTL_MS) {
        info = cardInfo(node);
        cardCache.set(node, info);
      }
      if (info.images > MAX_CARD_IMAGES) break;
      if (info.label) return info.label;
    }
    return "";
  }

  // One cached ancestor walk shared by placeholderKey and imageLabel.
  function cachedAncestorLabel(el) {
    try {
      const cached = placeholderLabelCache.get(el);
      if (cached && Date.now() - cached.at < CARD_CACHE_TTL_MS) return cached.label;
      const label = labelFromAncestors(el) || "";
      placeholderLabelCache.set(el, { label: label, at: Date.now() });
      return label;
    } catch (e) { return ""; }
  }

  // Order: alt, aria-label/title of the image, aria-label/title of the
  // wrapping link or button, nearest heading text. "[image]" is the last resort.
  function imageLabel(el) {
    let label = cleanLabel(el.getAttribute("alt"));
    if (label) return label;
    label = cleanLabel(el.getAttribute("aria-label")) || cleanLabel(el.getAttribute("title"));
    if (label) return label;
    try {
      const holder = el.closest("a, button, [role='link'], [role='button']");
      if (holder) {
        label = cleanLabel(holder.getAttribute("aria-label")) || cleanLabel(holder.getAttribute("title"));
        if (label) return label;
      }
    } catch (e) {}
    label = cachedAncestorLabel(el);
    if (label) return label;
    return "[image]";
  }

  // ---------- Placeholders ----------
  function addPlaceholder(el, ph) {
    placeholderOf.set(el, ph);
    placeholderOwner.set(ph, el);
    createdPlaceholders.add(ph);
    try { if (ph.style) ph.style.pointerEvents = "none"; } catch (e) {}
    el.parentNode && el.parentNode.insertBefore(ph, el);
    // Document CSS does not cross a shadow boundary: give placeholders inside
    // an open shadow root the same basic look inline.
    try {
      const rn = el.getRootNode ? el.getRootNode() : null;
      if (rn && rn.nodeType === 11 && rn.host && ph.style) {
        const small = String(ph.className || "").indexOf("db-placeholder-sm") !== -1;
        ph.style.display = "inline-block";
        ph.style.boxSizing = "border-box";
        ph.style.verticalAlign = "top";
        ph.style.border = small ? "0" : "1px dashed #888";
        ph.style.padding = small ? "0 2px" : "2px 4px";
        ph.style.margin = "0";
        ph.style.color = small ? "#888" : "#555";
        ph.style.fontSize = small ? "10px" : "12px";
        ph.style.lineHeight = "1.3";
        ph.style.background = small ? "transparent" : "#f2f2f2";
        ph.style.wordBreak = "break-word";
        ph.style.overflow = "hidden";
        ph.style.maxWidth = "100%";
        ph.style.textAlign = "left";
        ph.style.borderRadius = "2px";
        ph.style.pointerEvents = "none";
      }
    } catch (e) {}
  }

  function removePlaceholder(el) {
    const ph = placeholderOf.get(el);
    if (!ph) return;
    placeholderOf.delete(el);
    placeholderOwner.delete(ph);
    createdPlaceholders.delete(ph);
    try { if (ph.parentNode) ph.parentNode.removeChild(ph); } catch (e) {}
  }

  // Save the original inline style attribute once, then hide the element.
  function saveStyle(el) {
    if (originalStyle.has(el)) return;
    try { originalStyle.set(el, el.getAttribute("style")); } catch (e) { originalStyle.set(el, null); }
  }
  function restoreStyle(el) {
    if (!el) return;
    if (!originalStyle.has(el)) return;
    const v = originalStyle.get(el);
    try {
      if (v === null || v === undefined) {
        removeAttrIfPresent(el, "style");
        // Direct style-property writes must be undone even when the inline
        // style attribute was never present (or the DOM keeps them separate).
        if (el.style && el.style.display === "none") el.style.display = "";
      } else {
        setAttrIfChanged(el, "style", v);
        // Direct style-property writes must be undone even when the inline
        // style attribute string already matches (DOM stubs, or a keep-none
        // original). Keep display:none if the original style really had it.
        try {
          if (el.style && el.style.display === "none" && !/display\s*:\s*none/i.test(String(v))) el.style.display = "";
        } catch (e) {}
      }
    } catch (e) {}
    originalStyle.delete(el);
  }
  function hideElement(el, bucket, rect) {
    if (!el) return;
    if (!originalDims.has(el)) {
      try {
        const r = rect || { width: 0, height: 0 };
        originalDims.set(el, { w: (r && r.width) || 0, h: (r && r.height) || 0 });
      } catch (e) { originalDims.set(el, { w: 0, h: 0 }); }
    }
    saveStyle(el);
    modifiedElements.add(el);
    if (bucket) bucket.add(el);
    setStyleProp(el, "display", "none");
  }

  // MAX removes images, so the Level 2 image text boxes must go too.
  // Video and canvas boxes stay: those elements are hidden, not removed.
  function removeImagePlaceholders() {
    for (const ph of Array.from(createdPlaceholders)) {
      const owner = placeholderOwner.get(ph);
      if (!owner || (owner.tagName || "").toUpperCase() !== "IMG") continue;
      removePlaceholder(owner);
    }
  }

  // MAX hides <img> with display:none, but sites like X keep the height of the
  // image box on a wrapper (aspect-ratio / padding-bottom / blur placeholder).
  // The wrapper then stays as a big empty frame. Collapse ancestors that only
  // wrap media (no text, no controls) so the post becomes text only.
  const MEDIA_FRAME_MAX_DEPTH = 8;
  const MEDIA_FRAME_STOP_TAGS = { ARTICLE: 1, MAIN: 1, NAV: 1, HEADER: 1, FOOTER: 1, ASIDE: 1, SECTION: 1, FORM: 1, TABLE: 1, BODY: 1, HTML: 1 };
  const MEDIA_FRAME_STOP_ROLES = { article: 1, main: 1, navigation: 1, banner: 1, contentinfo: 1, complementary: 1, region: 1, feed: 1, tabpanel: 1, dialog: 1, menu: 1, menubar: 1, toolbar: 1, heading: 1, button: 1 };
  // Text outside img/svg/picture. Uses childNodes in a real DOM; the test DOM
  // only has children and the element's own _text.
  function isThumbnailOverlayNode(node) {
    try {
      if (!node || node.nodeType !== 1) return false;
      const tag = (node.tagName || "").toUpperCase();
      if (tag === "YT-THUMBNAIL-BOTTOM-OVERLAY-VIEW-MODEL" ||
          tag === "YT-THUMBNAIL-OVERLAY-BADGE-VIEW-MODEL" ||
          tag === "YTD-THUMBNAIL-OVERLAY-TIME-STATUS-RENDERER" ||
          tag === "BADGE-SHAPE") return true;
      const id = (typeof node.getAttribute === "function") ? (node.getAttribute("id") || "") : "";
      if (id === "overlays") return true;
      try {
        if (node.querySelector && node.querySelector("a, button, input, select, textarea, [role='button'], [role='link'], [onclick], [tabindex]")) return false;
      } catch (e) {}
      const cls = ((typeof node.getAttribute === "function" ? (node.getAttribute("class") || "") : "") || (node.className || "")).toString();
      return /(?:^|\s)(?:overlay|badge)(?:\s|$)/i.test(cls);
    } catch (e) { return false; }
  }
  function mediaFrameHasText(node) {
    try {
      if (node.childNodes && node.childNodes.length !== undefined) {
        for (const c of Array.from(node.childNodes)) {
          if (c.nodeType === 3) { if (String(c.nodeValue || "").trim()) return true; }
          else if (c.nodeType === 1) {
            const t = (c.tagName || "").toUpperCase();
            if (t === "IMG" || t === "SVG" || t === "PICTURE" || t === "VIDEO" || t === "CANVAS") continue;
            if (isThumbnailOverlayNode(c)) continue;
            if (mediaFrameHasText(c)) return true;
          }
        }
        return false;
      }
      if (String(node._text || "").trim()) return true;
      for (const c of (node.children || [])) {
        const t = (c.tagName || "").toUpperCase();
        if (t === "IMG" || t === "SVG" || t === "PICTURE" || t === "VIDEO" || t === "CANVAS") continue;
        if (isThumbnailOverlayNode(c)) continue;
        if (mediaFrameHasText(c)) return true;
      }
      return false;
    } catch (e) { return true; }
  }
  function hideImageFrameAncestors(el) {
    if (!el || (el.closest && el.closest('button, [role="button"]'))) return;
    let node = el && el.parentElement;
    let depth = 0;
    while (node && depth < MEDIA_FRAME_MAX_DEPTH) {
      depth++;
      if (isInternal(node) || insideReading(node)) break;
      const tag = (node.tagName || "").toUpperCase();
      if (MEDIA_FRAME_STOP_TAGS[tag]) break;
      if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "VIDEO" || tag === "AUDIO" || tag === "CANVAS") break;
      const role = (node.getAttribute && node.getAttribute("role")) || "";
      if (role && MEDIA_FRAME_STOP_ROLES[role]) break;
      if (node.getAttribute && node.getAttribute("contenteditable") !== null) break;
      // Keep any wrapper that holds text, controls or other media we keep.
      if (mediaFrameHasText(node)) break;
      try {
        const cls = ((node.getAttribute && node.getAttribute("class")) || (node.className || "")).toString();
        if (/(^|\s)(overlay|modal|popup|dialog|menu)(\s|$)/i.test(cls)) break;
      } catch (e) {}
      let control = null;
      try {
        const cands = node.querySelectorAll ? node.querySelectorAll("a, button, [role='button'], [role='link'], input, select, textarea, video, audio, canvas, iframe, [onclick], [tabindex]") : [];
        for (const cand of Array.from(cands)) {
          // The anchor that wraps the image itself is not an independent
          // control: hiding it (and its ancestors) is the intended effect.
          if (cand === el || (cand.contains && cand.contains(el))) continue;
          control = cand; break;
        }
      } catch (e) {}
      if (control) break;
      try { logEvent("hide_image_frame_ancestor", hostname(), { tag: tag, className: ((node.getAttribute && node.getAttribute("class")) || (node.className || "")).toString() }); } catch (e) {}
      hideElement(node, hiddenByLevel4);
      node = node.parentElement;
    }
  }

  // The Set holds strong references. Drop boxes that a SPA threw away.
  // When a placeholder disappears, forget that we processed its owner so it
  // gets queued again instead of staying frozen in its hidden state.
  const placeholderRetryTimers = new Set();
  function prunePlaceholders() {
    // Reading mode detaches the original body nodes, so their placeholders look
    // orphaned even though they will be restored. Do not prune them then.
    if (readingMode) return;
    for (const ph of Array.from(createdPlaceholders)) {
      const phOwner = placeholderOwner.get(ph);
      if (ph.isConnected && phOwner && !phOwner.isConnected && !readingMode) {
        try { ph.remove(); } catch (e) {}
        createdPlaceholders.delete(ph);
        placeholderOwner.delete(ph);
        if (placeholderOf.get(phOwner) === ph) placeholderOf.delete(phOwner);
        try { processedLevels.delete(phOwner); } catch (e) {}
        continue;
      }
      if (ph.isConnected) continue;
      const owner = placeholderOwner.get(ph);
      try { ph.remove(); } catch (e) {}
      createdPlaceholders.delete(ph);
      placeholderOwner.delete(ph);
      if (owner && placeholderOf.get(owner) === ph) placeholderOf.delete(owner);
      if (owner) {
        // Site removed our placeholder: re-add only a limited number of times.
        // After the budget is spent, wait for the cooldown before retrying.
        if (owner.isConnected && (features.imageFrame || features.videoCanvasBlock)) {
          if (allowBudget(placeholderReaddBudgets, owner)) {
            try { processedLevels.delete(owner); } catch (e) {}
            try { pendingRoots.add(owner); } catch (e) {}
          } else {
            try { processedLevels.set(owner, currentLevelSynthetic()); } catch (e) {}
            const timer = setTimeout(() => {
              placeholderRetryTimers.delete(timer);
              if (!guardAlive()) return;
              if (!owner.isConnected || !(features.imageFrame || features.videoCanvasBlock)) return;
              if (!features.imageFrame && !features.imageRemove && !features.videoCanvasBlock) return;
              try { processedLevels.delete(owner); } catch (e) {}
              try { pendingRoots.add(owner); } catch (e) {}
              scheduleProcess();
            }, REAPPLY_COOLDOWN_MS + 50);
            placeholderRetryTimers.add(timer);
          }
        } else {
          try { processedLevels.delete(owner); } catch (e) {}
        }
      }
      // If the site removed our placeholder but the owner is still hidden,
      // restore its style so it does not stay invisible.
      if (owner && owner.isConnected && originalStyle.has(owner) && !features.imageFrame && !features.imageRemove && !features.videoCanvasBlock) {
        restoreStyle(owner);
      }
    }
  }

  function pruneAll() {
    try {
      pruneDisconnectedShadowHosts();
      // Keep restore info (hiddenBy*, mutedElements, modifiedElements,
      // transformedElements, mediaOriginal*, faviconOriginals) for disconnected
      // elements until they reconnect. Only drop pending roots here.
      for (const el of Array.from(pendingRoots)) {
        if (!el || !el.isConnected) pendingRoots.delete(el);
      }
      if (insertedFaviconLink && !insertedFaviconLink.isConnected) insertedFaviconLink = null;
    } catch (e) {}
  }

  function restoreDisconnected() {
    try {
      if (!features.imageFrame) {
        for (const el of Array.from(hiddenByLevel2)) {
          if (!el || !el.isConnected) continue;
          restoreStyle(el);
          hiddenByLevel2.delete(el);
        }
      }
      if (!features.imageRemove) {
        for (const el of Array.from(hiddenByLevel4)) {
          if (!el || !el.isConnected) continue;
          // Keep images hidden while the Level 2 image frame is still active,
          // so MAX -> 2 does not flash every image back on screen.
          if (features.imageFrame && (el.tagName || "").toUpperCase() === "IMG") continue;
          restoreStyle(el);
          hiddenByLevel4.delete(el);
        }
      }
      if (!features.videoCanvasBlock) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && ((owner.tagName || "").toUpperCase() === "VIDEO" || (owner.tagName || "").toUpperCase() === "CANVAS")) {
            if (!owner.isConnected) continue;
            removePlaceholder(owner);
            restoreStyle(owner);
          }
        }
        for (const el of Array.from(hiddenByLevel3)) {
          if (!el || !el.isConnected) continue;
          restoreStyle(el);
          hiddenByLevel3.delete(el);
        }
      }
      if (!features.mediaMute) {
        for (const el of Array.from(mutedElements)) {
          if (!el || !el.isConnected) continue;
          if (features.videoCanvasBlock && hiddenByLevel3.has(el)) continue;
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
            // Do not resume playback on our own: the user presses play.
          mediaOriginalMuted.delete(el);
          mediaOriginalAutoplay.delete(el);
          mediaOriginalPaused.delete(el);
          mutedElements.delete(el);
        }
      }
    } catch (e) {}
  }

  // ---------- Transform one element ----------
  const lastPlaceholderKey = new WeakMap();
  function placeholderKey(el) {
    try {
      const w = el.getAttribute("width") || "";
      const h = el.getAttribute("height") || "";
      const heading = cachedAncestorLabel(el);
      return (el.getAttribute("src") || "") + "\n" + (el.getAttribute("alt") || "") + "\n" + (el.getAttribute("aria-label") || "") + "\n" + w + "x" + h + "\n" + heading;
    } catch (e) { return ""; }
  }
  function updatePlaceholder(el) {
    const ph = placeholderOf.get(el);
    if (!ph) return;
    const key = placeholderKey(el);
    if (lastPlaceholderKey.get(el) === key) return;
    lastPlaceholderKey.set(el, key);
    try {
      // Read layout before any text write. A hidden element has no box, so
      // skip the rect read and use the saved / attribute fallback.
      const hidden = !!(el.style && el.style.display === "none");
      const rect = hidden ? null : el.getBoundingClientRect();
      const tagU = (el.tagName || "").toUpperCase();
      const label = tagU === "VIDEO" ? "[video blocked]" : (tagU === "CANVAS" ? "[canvas blocked]" : imageLabel(el));
      if (ph.textContent !== label) ph.textContent = label;
      if (ph.getAttribute("aria-label") !== label) ph.setAttribute("aria-label", label);
      setStyleProp(ph, "pointerEvents", "none");
      const attrW = parseFloat(el.getAttribute("width"));
      const attrH = parseFloat(el.getAttribute("height"));
      const od = originalDims.get(el) || { w: 0, h: 0 };
      const nw = el.naturalWidth || 0;
      const nh = el.naturalHeight || 0;
      const w = rect && rect.width > 0 ? rect.width : (isFinite(attrW) ? attrW : (od.w > 0 ? od.w : (nw > 0 ? nw : 0)));
      const h = rect && rect.height > 0 ? rect.height : (isFinite(attrH) ? attrH : (od.h > 0 ? od.h : (nh > 0 ? nh : 0)));
      if (w > 0) setStyleProp(ph, "width", Math.round(w) + "px");
      if (h >= 32) setStyleProp(ph, "minHeight", Math.round(h) + "px");
    } catch (e) {}
  }

  function transformEl(el, level, rect) {
    if (!el || isInternal(el)) return;
    const tag = (el.tagName || "").toUpperCase();
    const r = rect || null;

    // If this node was reused (src/alt changed) while the frame feature is on,
    // refresh its placeholder instead of adding a second one.
    if (placeholderOf.get(el) && features.imageFrame && !features.imageRemove) {
      const key = placeholderKey(el);
      if (lastPlaceholderKey.get(el) !== key) {
        updatePlaceholder(el);
      }
      markProcessed(el, level);
      return;
    }

    const done = doneLevel(el);
    if (done >= level) return;

    if (tag === "IMG") {
      if (features.imageRemove) {
        if (el.closest && el.closest('button, [role="button"]')) {
          markProcessed(el, level);
          return;
        }
        removePlaceholder(el);
        hideElement(el, hiddenByLevel4, r);
        hideImageFrameAncestors(el);
      } else if (features.imageFrame) {
        // Never insert a second box for the same image (Level 2 -> 3 -> 2).
        if (placeholderOf.get(el)) {
          markProcessed(el, level);
          return;
        }
        try {
          const attrW = parseFloat(el.getAttribute("width"));
          const attrH = parseFloat(el.getAttribute("height"));
          const od = originalDims.get(el) || { w: 0, h: 0 };
          const nw = el.naturalWidth || 0;
          const nh = el.naturalHeight || 0;
          const w = r && r.width > 0 ? r.width : (isFinite(attrW) ? attrW : (od.w > 0 ? od.w : (nw > 0 ? nw : 0)));
          const h = r && r.height > 0 ? r.height : (isFinite(attrH) ? attrH : (od.h > 0 ? od.h : (nh > 0 ? nh : 0)));

          hideElement(el, hiddenByLevel2, r);

          // Icons: hide, do not add text. A tiny box with a label breaks the layout.
          if (w > 0 && h > 0 && w <= SMALL_IMG_PX && h <= SMALL_IMG_PX) {
            markProcessed(el, level);
            return;
          }

          const label = imageLabel(el);
          const ph = document.createElement("div");
          ph.className = "db-placeholder" + (w > 0 && w < 120 ? " db-placeholder-sm" : "");
          ph.setAttribute("data-db-internal", "1");
          ph.textContent = label;
          ph.style.pointerEvents = "none";
          ph.setAttribute("role", "img");
          ph.setAttribute("aria-label", label);
          if (w > 0) ph.style.width = Math.round(w) + "px";
          if (h >= 32) ph.style.minHeight = Math.round(h) + "px";
          addPlaceholder(el, ph);
        } catch (e) {}
      }
    } else if (tag === "VIDEO") {
      if (features.videoCanvasBlock) {
        if (!placeholderOf.get(el)) {
          try {
            const attrW = parseFloat(el.getAttribute("width"));
            const attrH = parseFloat(el.getAttribute("height"));
            const w = r && r.width > 0 ? Math.round(r.width) : (isFinite(attrW) ? Math.round(attrW) : 100);
            const h = r && r.height > 0 ? Math.round(r.height) : (isFinite(attrH) ? Math.round(attrH) : 40);
            const ph = document.createElement("div");
            ph.className = "db-placeholder";
            ph.setAttribute("data-db-internal", "1");
            ph.textContent = "[video blocked]";
            ph.style.pointerEvents = "none";
            ph.setAttribute("role", "img");
            ph.setAttribute("aria-label", "video blocked");
            ph.style.width = (w > 0 ? w : 100) + "px";
            ph.style.minHeight = (h > 0 ? h : 40) + "px";
            hideElement(el, hiddenByLevel3, r);
            addPlaceholder(el, ph);
          } catch (e) {}
        }
        try {
          if (!mediaOriginalMuted.has(el)) mediaOriginalMuted.set(el, !!el.muted);
          if (!mediaOriginalAutoplay.has(el)) mediaOriginalAutoplay.set(el, el.hasAttribute("autoplay") ? el.getAttribute("autoplay") : null);
          if (!mediaOriginalPaused.has(el)) mediaOriginalPaused.set(el, !!el.paused);
          mutedElements.add(el);
          el.pause(); el.muted = true;
        } catch (e) {}
      } else if (features.mediaMute) {
        try {
          if (!mediaOriginalMuted.has(el)) mediaOriginalMuted.set(el, !!el.muted);
          if (!mediaOriginalAutoplay.has(el)) mediaOriginalAutoplay.set(el, el.hasAttribute("autoplay") ? el.getAttribute("autoplay") : null);
          if (!mediaOriginalPaused.has(el)) mediaOriginalPaused.set(el, !!el.paused);
          mutedElements.add(el);
          el.muted = true;
          el.autoplay = false;
          el.removeAttribute("autoplay");
          // Stop autoplay that already started. Playback the user just started
          // on the player is left alone.
          if (!el.paused && !isUserPlayback(el)) { try { el.pause(); } catch (err) {} }
        } catch (e) {}
      }
    } else if (tag === "AUDIO") {
      if (features.mediaMute) {
        try {
          if (!mediaOriginalMuted.has(el)) mediaOriginalMuted.set(el, !!el.muted);
          if (!mediaOriginalAutoplay.has(el)) mediaOriginalAutoplay.set(el, el.hasAttribute("autoplay") ? el.getAttribute("autoplay") : null);
          if (!mediaOriginalPaused.has(el)) mediaOriginalPaused.set(el, !!el.paused);
          mutedElements.add(el);
          el.muted = true;
          el.autoplay = false;
          el.removeAttribute("autoplay");
          if (!el.paused && !isUserPlayback(el)) { try { el.pause(); } catch (err) {} }
        } catch (e) {}
      }
    } else if (tag === "CANVAS") {
      if (features.videoCanvasBlock) {
        if (!placeholderOf.get(el)) {
          try {
            // Display size first: width/height attributes are bitmap pixels and
            // can be far larger than the box on screen.
            const cw = r && r.width > 0 ? Math.round(r.width) : (el.width || 100);
            const ch = r && r.height > 0 ? Math.round(r.height) : (el.height || 40);
            hideElement(el, hiddenByLevel3, r);
            const ph = document.createElement("div");
            ph.className = "db-placeholder";
            ph.setAttribute("data-db-internal", "1");
            ph.textContent = "[canvas]";
            ph.style.pointerEvents = "none";
            ph.setAttribute("role", "img");
            ph.setAttribute("aria-label", "canvas");
            ph.style.width = (cw > 0 ? cw : 100) + "px";
            ph.style.minHeight = (ch > 0 ? ch : 40) + "px";
            addPlaceholder(el, ph);
          } catch (e) {}
        }
      }
    } else if (tag === "SVG") {
      if (features.imageRemove) {
        hideElement(el, hiddenByLevel4, r);
      }
    }

    if (level > done) markProcessed(el, level);
    else transformedElements.add(el);
  }

  // ---------- Process pending roots ----------
  let lastRestoreDisconnectedAt = 0;
  let lastPrunePlaceholdersAt = 0;
  function restoreDisconnectedIfNeeded() {
    if (Date.now() - lastRestoreDisconnectedAt < 2000) return;
    lastRestoreDisconnectedAt = Date.now();
    try { restoreDisconnected(); } catch (e) {}
  }
  function prunePlaceholdersIfNeeded() {
    if (Date.now() - lastPrunePlaceholdersAt < 1000) return;
    lastPrunePlaceholdersAt = Date.now();
    try { prunePlaceholders(); } catch (e) {}
  }
  function processPending() {
    try { DBMetrics.processPendingRuns++; } catch (e) {}
    if (isProcessing) {
      processQueued = true;
      return;
    }
    isProcessing = true;
    if (!extensionAlive()) {
      teardownOrphan();
      isProcessing = false;
      return;
    }
    // The immediate flag is spent on this one pass. Later passes use the
    // normal queue delay and the scroll deferral again.
    const forcedNow = forceProcessNow;
    forceProcessNow = false;
    // Do not run heavy DOM work while the user is scrolling, unless a user
    // action requested an immediate apply or the deferral hit its time cap.
    if (!forcedNow && Date.now() < scrollingUntil && (Date.now() - lastProcessTime) < MAX_SCROLL_DEFER_MS) {
      isProcessing = false;
      processQueued = true;
      scheduleProcess();
      return;
    }
    lastProcessTime = Date.now();
    try {
      restoreDisconnectedIfNeeded();
      prunePlaceholdersIfNeeded();
      // Refresh placeholders whose attributes changed, throttled here instead of
      // in the MutationObserver callback. At most 30 per pass.
      let dirtyDrained = 0;
      for (const t of Array.from(dirtyPlaceholders)) {
        if (!t || !t.isConnected || !placeholderOf.get(t)) {
          dirtyPlaceholders.delete(t);
          continue;
        }
        if (dirtyDrained >= 30) break;
        dirtyPlaceholders.delete(t);
        dirtyDrained++;
        try { updatePlaceholder(t); } catch (e) {}
      }
      ensureStyle();
      applyClasses();
      selfHealMonoResidual("processPending");
      healReadingDesync();


      const anyFeature = features.mono || features.favicon || features.animStop || features.imageFrame || features.imageRemove || features.mediaMute || features.shortsBlock || features.videoCanvasBlock || features.webglDisable || features.scrollStop || features.shortsHide;
      const hasResiduals = createdPlaceholders.size > 0 || hiddenByLevel2.size > 0 || hiddenByLevel3.size > 0 || hiddenByLevel4.size > 0 || modifiedElements.size > 0;
      if (!anyFeature && !enabled && !hasResiduals && pendingRoots.size === 0 && pendingCandidates.length === 0 && dirtyPlaceholders.size === 0) {
        isProcessing = false;
        return;
      }
      // No element-scanning feature (Level 0/1): favicon/mono are handled
      // above/below without a DOM scan. Drop any MAX-era backlog instead of
      // re-scanning the whole page on every mutation.
      if (!features.imageFrame && !features.imageRemove && !features.mediaMute && !features.videoCanvasBlock) {
        if (features.favicon) replaceFavicons();
        // Elements that reconnect after the level-drop cleanup (SPA reuse)
        // can bring placeholders / hidden styles back; sweep them here too,
        // not only in applyBaseline.
        if (hasResiduals) cleanupResidualBlockers();
        pendingRoots.clear();
        pendingCandidates.length = 0;
        dirtyPlaceholders.clear();
        processQueued = false;
        isProcessing = false;
        return;
      }

      if (features.favicon) {
        replaceFavicons();
      }

      if (features.imageRemove && !imagePlaceholdersRemoved) {
        imagePlaceholdersRemoved = true;
        removeImagePlaceholders();
      }

      const roots = Array.from(pendingRoots);
      pendingRoots.clear();

      // Drop roots that are already contained in another pending root, so we
      // never scan the same subtree twice in one pass. Sort shallow first so
      // the containment check never depends on insertion order.
      const rootSet = new Set(roots);
      const filteredRoots = [];
      for (const r of roots) {
        if (!r || !r.isConnected) continue;
        // Contained iff some ancestor is also a pending root. Walking up is
        // O(depth) per root; the old all-pairs contains() check was O(n^2)
        // and ran on every pass with up to 300 roots.
        let contained = false;
        let n = r.parentElement;
        while (n) {
          if (rootSet.has(n)) { contained = true; break; }
          n = n.parentElement;
        }
        if (!contained) filteredRoots.push(r);
      }

      // Residual candidate queue: leftovers from a previous oversized pass are
      // processed first, so the same subtree is not re-scanned from its root.
      const all = [];
      const seen = new Set();
      // 1) Leftover candidates from the previous pass.
      while (pendingCandidates.length > 0 && all.length < MAX_SCAN_NODES_PER_PASS) {
        const el = pendingCandidates.shift();
        if (!el || !el.isConnected) continue;
        if (seen.has(el)) {   markReprocessed(); continue; }
        if (doneLevel(el) >= currentLevel) {   markReprocessed(); continue; }
        seen.add(el);
        all.push(el);
      }
      // 2) Fresh collection from pending roots. Only roots cut off by the cap
      // and unvisited roots go back into pendingRoots.
      const rootList = (filteredRoots.length ? filteredRoots : roots);
      const collectDeadline = Date.now() + 8;
      for (let ri = 0; ri < rootList.length; ri++) {
        const root = rootList[ri];
        if (!root || !root.isConnected) continue;
        if (ri > 0 && Date.now() > collectDeadline) {
          for (let rj = ri; rj < rootList.length; rj++) {
            const rr = rootList[rj];
            if (rr && rr.isConnected) pendingRoots.add(rr);
          }
          break;
        }
        if (all.length >= MAX_SCAN_NODES_PER_PASS) {
          for (let rj = ri; rj < rootList.length; rj++) {
            const rr = rootList[rj];
            if (rr && rr.isConnected) pendingRoots.add(rr);
          }
          break;
        }
        const res = collectCandidates(root, MAX_SCAN_NODES_PER_PASS - all.length, collectDeadline);
        for (const el of res.items) {
          if (seen.has(el)) { markReprocessed(); continue; }
          if (doneLevel(el) >= currentLevel) { markReprocessed(); continue; }
          seen.add(el);
          all.push(el);
          if (all.length >= MAX_SCAN_NODES_PER_PASS) break;
        }
        if (res.truncated && root.isConnected) pendingRoots.add(root);
      }
      try { DBMetrics.lastScanNodeCount = all.length; DBMetrics.scanNodes += all.length; } catch (e) {}

      const todo = all.slice(0, CHUNK_SIZE);
      const tilevel = currentLevelSynthetic();
      // Read phase: all rects first, so writes in transformEl do not force
      // fresh layouts between reads. Images/SVGs already hidden at MAX do not
      // need a rect.
      const rects = new Map();
      for (const el of todo) {
        try {
          const tag = (el.tagName || "").toUpperCase();
          const alreadyHidden = !!(el.style && el.style.display === "none");
          if (alreadyHidden && features.imageRemove && (tag === "IMG" || tag === "SVG")) {
            rects.set(el, null);
            continue;
          }
          rects.set(el, el.getBoundingClientRect());
        } catch (e) { rects.set(el, null); }
      }
      // Write phase: stop at an 8ms budget and push the rest back.
      const chunkStart = Date.now();
      let ci = 0;
      for (; ci < todo.length; ci++) {
        if (ci > 0 && Date.now() - chunkStart > 8) break;
        try { transformEl(todo[ci], tilevel, rects.get(todo[ci]) || null); } catch (e) {}
      }
      // Queue leftovers as candidates, not as roots, to avoid a full
      // rescan. If the candidate queue is full, the overflow goes back
      // as roots instead of being dropped silently: the next pass scans
      // each such element itself, so no collected video/image is lost.
      const overflowCandidates = [];
      for (; ci < todo.length; ci++) {
        if (pendingCandidates.length < MAX_PENDING_CANDIDATES) pendingCandidates.push(todo[ci]);
        else overflowCandidates.push(todo[ci]);
      }
      for (let i = CHUNK_SIZE; i < all.length; i++) {
        if (pendingCandidates.length < MAX_PENDING_CANDIDATES) pendingCandidates.push(all[i]);
        else overflowCandidates.push(all[i]);
      }
      for (const el of overflowCandidates) {
        if (el && el.isConnected) pendingRoots.add(el);
      }
      if (pendingRoots.size > MAX_PENDING_ROOTS) trimPendingRoots();
      if (pendingCandidates.length > 0 || pendingRoots.size > 0) {
        processQueued = true;
      }

      // Time based: a big feed must not trigger a full scan on every pass.
      if (Date.now() - lastPruneAt >= PRUNE_INTERVAL_MS) {
        lastPruneAt = Date.now();
        // Restore first, then prune, so disconnected elements keep their restore info.
        restoreDisconnected();
        prunePlaceholders();
        pruneAll();
      }
    } catch (e) {}
    isProcessing = false;

    if (processQueued || pendingRoots.size > 0 || pendingCandidates.length > 0 || dirtyPlaceholders.size > 0) {
      processQueued = false;
      scheduleProcess();
    }
  }

  let scrollingUntil = 0;
  let forceProcessNow = false;

  function scheduleProcess() {
    try { DBMetrics.scheduleCalls++; } catch (e) {}
    if (processTimer) return;
    const now = Date.now();
    const scrollDelay = Math.max(0, scrollingUntil - now);
    const cappedScroll = Math.min(scrollDelay, Math.max(0, MAX_SCROLL_DEFER_MS - (now - lastProcessTime)));
    const queueDelay = Math.max(0, THROTTLE_MS - (now - lastProcessTime));
    const delay = forceProcessNow ? 0 : (scrollDelay > 0 ? cappedScroll : queueDelay);
    processTimer = setTimeout(() => {
      processTimer = null;
      if (!guardAlive()) return;
      if (isProcessing) {
        processQueued = true;
        return;
      }
      // Do not touch lastProcessTime here; it is updated only when a pass runs.
      processPending();
    }, delay);
  }

  function trimPendingRoots() {
    // Keep pendingRoots at or below MAX_PENDING_ROOTS without losing any
    // subtree. Excess roots are never just dropped (and never pushed into
    // the capped candidate queue, where a full queue used to swallow leaf
    // roots silently): sibling roots are merged into their parent root,
    // and roots without siblings are lifted to a common ancestor. The
    // ancestor root is scanned on the next pass, so every merged subtree
    // (video / image leaves included) is still processed. Each merge or
    // lift strictly reduces the count, so a batch of any size ends at or
    // below the cap instead of exhausting a guard and staying over it.
    if (pendingRoots.size <= MAX_PENDING_ROOTS) return;
    const parentOf = (el) => {
      try {
        if (!el) return null;
        if (el.parentElement) return el.parentElement;
        // Direct child of a shadow root: its covering ancestor is the host.
        const pn = el.parentNode;
        return (pn && pn.host && pn.host.nodeType === 1) ? pn.host : null;
      } catch (e) { return null; }
    };
    const usableParent = (el) => {
      let node = parentOf(el);
      while (node && isInternal(node)) node = parentOf(node);
      return (node && node.nodeType === 1) ? node : null;
    };
    // Roots that cannot or need not be scanned: disconnected roots are
    // re-queued by the MutationObserver if they are inserted again, and
    // internal roots are our own nodes.
    for (const root of Array.from(pendingRoots)) {
      if (!root || root.nodeType !== 1 || !root.isConnected || isInternal(root)) pendingRoots.delete(root);
    }
    // A root already covered by another pending root is redundant: the
    // ancestor scan reaches its whole subtree.
    const dropCovered = () => {
      for (const root of Array.from(pendingRoots)) {
        let node = parentOf(root);
        while (node) {
          if (pendingRoots.has(node)) { pendingRoots.delete(root); break; }
          node = parentOf(node);
        }
      }
    };
    dropCovered();
    while (pendingRoots.size > MAX_PENDING_ROOTS) {
      const excess = pendingRoots.size - MAX_PENDING_ROOTS;
      const groups = new Map();
      for (const root of pendingRoots) {
        const parent = usableParent(root);
        if (!parent) continue;
        if (!groups.has(parent)) groups.set(parent, []);
        groups.get(parent).push(root);
      }
      // Merge the smallest sibling groups first, so a small excess only
      // coarsens a few roots instead of collapsing the whole batch.
      const mergeable = Array.from(groups.entries())
        .filter((entry) => entry[1].length > 1)
        .sort((a, b) => a[1].length - b[1].length);
      if (mergeable.length > 0) {
        let reduced = 0;
        for (const entry of mergeable) {
          if (reduced >= excess) break;
          const parent = entry[0];
          const siblings = entry[1];
          // Merge only as many siblings as the excess requires; the
          // rest stay queued as themselves. (No dropCovered here: the
          // new parent root would otherwise swallow every remaining
          // sibling root and collapse the whole batch to one root.
          // processPending already skips roots contained in another
          // root for the pass, and a truncated parent scan re-queues
          // the parent, so coverage is kept either way.)
          const take = Math.min(siblings.length, excess - reduced + 1);
          for (let i = 0; i < take; i++) pendingRoots.delete(siblings[i]);
          // If the parent is already queued, the reduction is even
          // larger than take - 1, never smaller.
          pendingRoots.add(parent);
          reduced += take - 1;
        }
        continue;
      }
      // No two roots share a parent. Lift the oldest excess + 1 roots to
      // their ancestors until they merge into fewer roots (at the latest
      // at the document element, which covers everything). Replacing
      // excess + 1 roots with at most excess roots ends the overflow
      // while leaving the other roots untouched.
      let subset = [];
      for (const root of pendingRoots) {
        if (subset.length >= excess + 1) break;
        if (usableParent(root)) subset.push(root);
      }
      if (subset.length < 2) {
        // Only parentless roots left (cannot happen for connected roots
        // in one document, where only the document element is
        // parentless). Drop covered roots once, then stop rather than
        // loop forever.
        dropCovered();
        if (pendingRoots.size > MAX_PENDING_ROOTS) break;
        continue;
      }
      for (const root of subset) pendingRoots.delete(root);
      // Ancestor chains are finite and acyclic, so this terminates with
      // subset.length <= excess (or a single covering root).
      while (subset.length > 1 && pendingRoots.size + subset.length > MAX_PENDING_ROOTS) {
        const next = [];
        for (const root of subset) {
          const parent = usableParent(root);
          if (!parent) {
            if (next.indexOf(root) === -1) next.push(root);
            continue;
          }
          // Already covered by a queued root: that scan reaches this
          // subtree, so the lifted root can be dropped safely.
          let covered = false;
          let node = parent;
          while (node) {
            if (pendingRoots.has(node)) { covered = true; break; }
            node = parentOf(node);
          }
          if (!covered && next.indexOf(parent) === -1) next.push(parent);
        }
        subset = next;
      }
      for (const root of subset) pendingRoots.add(root);
      // No dropCovered here either: the lifted ancestor may cover many
      // other queued roots, and deleting them would collapse the batch
      // to that one root. They stay queued; processPending skips
      // contained roots per pass and re-queues a truncated ancestor.
    }
  }

  function enqueueRoot(root) {
    if (!root || root.nodeType !== 1 || isInternal(root)) return;
    pendingRoots.add(root);
    trimPendingRoots();
    scheduleProcess();
  }

  // ---------- MutationObserver ----------
  let observer = null;
  function handleObservedAttributeMutation(t, attr, curLevel, sel) {
    if (!t || t.nodeType !== 1) return false;
    if (t === document.documentElement) return false;
    // Our own nodes and our own writes never queue work.
    if (isInternal(t)) return false;
    if (isSelfWrite(t, attr)) return false;
    const hasPh = !!placeholderOf.get(t);
    const tag = (t.tagName || "").toUpperCase();
    const shown = !!(t.style && t.style.display !== "none");
    if (attr === "style" || attr === "class") {
      // Site re-showed an element we hid: re-hide only that element,
      // with a budget and cooldown so a site that keeps undoing us
      // cannot spin the observer.
      const isFrameWrapper = hiddenByLevel4.has(t);
      if (modifiedElements.has(t) && shown && (hasPh || isFrameWrapper || tag === "IMG" || tag === "VIDEO" || tag === "CANVAS" || tag === "SVG")) {
        if (allowBudget(reapplyBudgets, t)) {
          const bucket = isFrameWrapper ? hiddenByLevel4 : (tag === "IMG" ? (features.imageRemove ? hiddenByLevel4 : hiddenByLevel2)
            : ((tag === "VIDEO" || tag === "CANVAS") ? hiddenByLevel3 : hiddenByLevel4));
          hideElement(t, bucket);
          if (curLevel > 0) markProcessed(t, curLevel);
          if (tag === "IMG" && features.imageRemove) hideImageFrameAncestors(t);
        }
      }
      return false;
    }
    if (hasPh) {
      // Attribute change only refreshes the placeholder; do not queue
      // the parent subtree (that re-scanned the whole card every time).
      if (attr === "src" || attr === "alt" || attr === "aria-label" || attr === "title" || attr === "width" || attr === "height") {
        dirtyPlaceholders.add(t);
        return true;
      }
      return false;
    }
    if (!sel) return false;
    let matches = false;
    try { matches = typeof t.matches === "function" && t.matches(sel); } catch (e) {}
    if (matches && doneLevel(t) < curLevel) {
      pendingRoots.add(t);
      return true;
    }
    return false;
  }

  function removedNodeNeedsPlaceholderCleanup(n) {
    if (!n || n.nodeType !== 1) return false;
    try {
      if (placeholderOf.has(n) || placeholderOwner.has(n)) return true;
      return !!(n.querySelector && n.querySelector(".db-placeholder"));
    } catch (e) { return false; }
  }

  // Disconnect observers and drop strong refs for hosts removed by an SPA.
  // Re-insertion runs discoverShadowRoots() again and re-registers the root.
  function pruneDisconnectedShadowHosts() {
    if (shadowHosts.size === 0) return;
    for (const host of Array.from(shadowHosts)) {
      let connected = false;
      try { connected = !!(host && host.isConnected); } catch (e) {}
      if (connected) continue;
      const rec = shadowHostObservers.get(host);
      if (rec) {
        try { rec.observer.disconnect(); } catch (e) {}
        try { observedShadowRoots.delete(rec.root); } catch (e) {}
        shadowHostObservers.delete(host);
      }
      shadowHosts.delete(host);
    }
  }

  // Observe open shadow roots, including ones that existed before this
  // instance loaded (discoverShadowRoots registers those). Returns true when a
  // new observer was installed so callers can recurse into nested pre-built
  // roots without rescanning every already-tracked root.
  function observeShadowRoot(root) {
    if (instanceDead || !extensionAlive()) return false;
    if (!root) return false;
    let host = null;
    try { host = (root.host && root.host.nodeType === 1) ? root.host : null; } catch (e) {}
    if (observedShadowRoots.has(root)) {
      if (host) shadowHosts.add(host);
      return false;
    }
    observedShadowRoots.add(root);
    if (host) shadowHosts.add(host);
    try {
      const o = new MutationObserver((mutations) => {
        try { DBMetrics.shadowObserverCallbacks++; } catch (e) {}
        if (!guardAlive()) return;
        if (shadowHosts.size > 0) {
          for (const m of mutations) {
            if (m.type === "childList" && m.removedNodes && m.removedNodes.length) {
              pruneDisconnectedShadowHosts();
              break;
            }
          }
        }
        const scanFeatureNow = features.imageFrame || features.imageRemove || features.mediaMute || features.videoCanvasBlock;
        let addedShadowNeedsScan = false;
        for (const m of mutations) {
          if (m.type !== "childList" || !m.addedNodes || !m.addedNodes.length) continue;
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1 || isInternal(n)) continue;
            try {
              if (discoverShadowRoots(n, true) && scanFeatureNow) {
                pendingRoots.add(n);
                addedShadowNeedsScan = true;
              }
            } catch (e) {}
          }
        }
        if (!scanFeatureNow) return;
        const curLevel = currentLevelSynthetic();
        const sel = selectorFor();
        let has = addedShadowNeedsScan;
        let placeholderCleanup = false;
        for (const m of mutations) {
          if (m.type === "attributes") {
            if (handleObservedAttributeMutation(m.target, m.attributeName || "", curLevel, sel)) has = true;
            continue;
          }
          if (m.type !== "childList") continue;
          if (createdPlaceholders.size > 0 && m.removedNodes && m.removedNodes.length) {
            for (const rn of m.removedNodes) {
              if (removedNodeNeedsPlaceholderCleanup(rn)) { placeholderCleanup = true; break; }
            }
          }
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1 || isInternal(n)) continue;
            if (!sel) continue;
            let relevant = false;
            try {
              relevant = !!((n.matches && n.matches(sel)) ||
                (n.firstElementChild && n.querySelector && n.querySelector(sel)));
            } catch (e) { relevant = true; }
            if (relevant) { pendingRoots.add(n); has = true; }
          }
        }
        if (placeholderCleanup) {
          try { prunePlaceholders(); } catch (e) {}
          has = true;
        }
        if (has) { trimPendingRoots(); scheduleProcess(); }
      });
      o.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src", "alt", "aria-label", "title", "width", "height", "class", "style"],
      });
      if (host) shadowHostObservers.set(host, { root: root, observer: o });
    } catch (e) {
      observedShadowRoots.delete(root);
      if (host) shadowHosts.delete(host);
      return false;
    }
    return true;
  }

  // Register open shadow roots on scope itself (when includeSelf) and anywhere
  // in its subtree, including hosts already built before being wrapped and
  // inserted dynamically. Returns true when any open shadow root was found.
  function discoverShadowRoots(scope, includeSelf) {
    if (!scope) return false;
    let found = false;
    const consider = (el) => {
      if (!el || el.nodeType !== 1) return;
      let sr = null;
      try { sr = el.shadowRoot; } catch (e) {}
      if (!sr) return;
      found = true;
      if (observeShadowRoot(sr)) {
        // A newly observed root may itself contain pre-built nested shadow hosts.
        try { discoverShadowRoots(sr, false); } catch (e) {}
      }
    };
    if (includeSelf) consider(scope);
    if (!scope.querySelectorAll) return found;
    if (scope.nodeType === 1 && !scope.firstElementChild) return found;
    let els = [];
    try { els = scope.querySelectorAll("*"); } catch (e) { return found; }
    for (let i = 0; i < els.length; i++) consider(els[i]);
    return found;
  }
  // Single-instance wrapper: re-injection must not stack attachShadow/history
  // wrappers. The wrapper stays installed once and calls the newest instance's
  // hook, which teardown/registration replaces.
  contentShadowHook = observeShadowRoot;
  try { self.__dbContentShadowHook = contentShadowHook; } catch (e) {}
  try {
    const origAttach = Element.prototype.attachShadow;
    if (origAttach && !origAttach.__dbWrapped) {
      const wrappedAttach = function (init) {
        const r = origAttach.call(this, init);
        try { const h = self.__dbContentShadowHook; if (typeof h === "function") h(r); } catch (e) {}
        return r;
      };
      wrappedAttach.__dbWrapped = true;
      Element.prototype.attachShadow = wrappedAttach;
    }
  } catch (e) {}

  // Repair only when an html attribute really differs from the desired state.
  // Our own guarded writes produce mutations too, but the value already
  // matches then, so this returns without writing and the loop stops.
  function startHtmlObserver() {
    if (htmlObserver) return;
    try {
      htmlObserver = new MutationObserver(() => {
        try { DBMetrics.htmlObserverCallbacks++; } catch (e) {}
        if (!guardAlive()) return;
        if (!htmlAttrDrifted()) return;
        applyClasses();
      });
      htmlObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-dopamine-level", "data-dopamine-webgl"],
      });
    } catch (e) { htmlObserver = null; }
  }

  function startObserver() {
    if (observer) return;
    startHtmlObserver();
    observer = new MutationObserver((mutations) => {
      try { DBMetrics.observerCallbacks++; } catch (e) {}
      if (!guardAlive()) return;
      if (shadowHosts.size > 0) {
        for (const m of mutations) {
          if (m.type === "childList" && m.removedNodes && m.removedNodes.length) {
            pruneDisconnectedShadowHosts();
            break;
          }
        }
      }
      const anyFeatureNow = features.mono || features.favicon || features.animStop || features.imageFrame || features.imageRemove || features.mediaMute || features.shortsBlock || features.videoCanvasBlock || features.webglDisable || features.scrollStop || features.shortsHide || (window.DBTextFilter && window.DBTextFilter.getStats().active);
      if (!anyFeatureNow) {
        // Even with every feature off, reconnected elements that were hidden at a
        // higher level still need their restore pass.
        const hasTracked = hiddenByLevel2.size || hiddenByLevel3.size || hiddenByLevel4.size || mutedElements.size || modifiedElements.size || transformedElements.size;
        if (hasTracked) scheduleProcess();
        return;
      }
      const scanFeatureNow = features.imageFrame || features.imageRemove || features.mediaMute || features.videoCanvasBlock;
      let addedShadowNeedsScan = false;
      if (scanFeatureNow) {
        for (const m of mutations) {
          if (m.type !== "childList" || !m.addedNodes || !m.addedNodes.length) continue;
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1 || isInternal(n)) continue;
            try {
              if (discoverShadowRoots(n, true)) {
                pendingRoots.add(n);
                addedShadowNeedsScan = true;
              }
            } catch (e) {}
          }
        }
      } else {
        // Level 0/1 must stay cheap on huge SPAs: remember that a later scan
        // needs one full discovery instead of walking every added subtree now.
        for (const m of mutations) {
          if (m.type !== "childList" || !m.addedNodes || !m.addedNodes.length) continue;
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1 || isInternal(n)) continue;
            try { if (n.shadowRoot) { pendingShadowDiscovery = true; observeShadowRoot(n.shadowRoot); } } catch (e) {}
          }
        }
      }

      // Level 0/1 has no element-scanning feature: mono/favicon do not need
      // per-mutation DOM work. Only watch for our overlay/style being
      // removed, so a busy SPA (YouTube) cannot keep the main thread busy
      // with queueing/scanning after returning from MAX.
      // Text filter has its own observer; letting it count as a scan feature
      // here kept this queue churning (and processPending clearing it) on
      // every mutation even at Level 0/1.
      if (!scanFeatureNow) {
        for (const m of mutations) {
          if (m.type !== "childList") continue;
          for (const n of m.removedNodes) {
            if (n.nodeType === 1 && (n.id === "db-mono-overlay" || n.id === "db-style")) { scheduleProcess(); return; }
          }
        }
        return;
      }
      const curLevel = currentLevelSynthetic();
      const sel = selectorFor();
      let hasRelevant = addedShadowNeedsScan;
      let selfHealNeeded = false;
      for (const m of mutations) {
        if (m.type === "attributes") {
          if (handleObservedAttributeMutation(m.target, m.attributeName || "", curLevel, sel)) hasRelevant = true;
          continue;
        }
        if (m.type !== "childList") continue;
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1 || isInternal(n)) continue;
          // Only queue subtrees that actually contain a candidate. Busy SPAs
          // add thousands of media-free nodes (chat, counters, menus); each
          // queued root used to cost a subtree scan on the next pass.
          if (!sel) continue;
          let relevant = false;
          try {
            relevant = !!((n.matches && n.matches(sel)) ||
              (n.firstElementChild && n.querySelector && n.querySelector(sel)));
          } catch (e) { relevant = true; }
          if (!relevant) continue;
          pendingRoots.add(n);
          hasRelevant = true;
        }
        for (const n of m.removedNodes) {
          if (n.nodeType !== 1) continue;
          const nid = n.id || "";
          if (nid === "db-mono-overlay" || nid === "db-style") selfHealNeeded = true;
        }
      }

      if (selfHealNeeded) hasRelevant = true; // re-create removed overlay/style (rate limited)
      if (!hasRelevant) return;
      trimPendingRoots();
      // During scroll, roots accumulate but the schedule waits until scroll ends.
      scheduleProcess();
    });
    try {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src", "alt", "aria-label", "title", "width", "height", "class", "style"],
      });
    } catch (e) {}
  }

  // ---------- Classifier ----------
  const classifierInflight = new Map();
  function cacheKey() {
    try { return location.href + "\u0000" + hostname() + "\u0000" + (document.title || ""); } catch (e) { return hostname(); }
  }
  function sessionCall(run, fallback) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      setTimeout(() => finish(fallback), 1500);
      try { run(finish); } catch (e) { finish(fallback); }
    });
  }
  async function sessionGet(keys) {
    return sessionCall((finish) => chrome.storage.session.get(keys, (r) => finish(r || {})), {});
  }
  async function sessionSet(obj) {
    return sessionCall((finish) => chrome.storage.session.set(obj, () => finish()), undefined);
  }
  async function sessionRemove(keys) {
    return sessionCall((finish) => chrome.storage.session.remove(keys, () => finish()), undefined);
  }
  async function readModelCapsObject() {
    try {
      const res = await sessionGet(["modelCaps"]);
      return (res && res.modelCaps && typeof res.modelCaps === "object") ? res.modelCaps : {};
    } catch (e) { return {}; }
  }
  async function writeModelCap(host, value) {
    try {
      const caps = await readModelCapsObject();
      if (value) caps[host] = value; else delete caps[host];
      await sessionSet({ modelCaps: caps });
    } catch (e) {}
  }

  function safeRuleClassifier() {
    try {
      const api = window.DopamineClassifier;
      if (api && typeof api.getClassifier === "function") {
        const cls = api.getClassifier("rule");
        if (cls && typeof cls.classify === "function") return cls;
      }
    } catch (e) { /* broken classifier global: caller falls back to level 0 */ }
    return null;
  }
  async function runClassifier(gen) {
    const myGen = (typeof gen === "number") ? gen : activeApplyGen;
    const startedAt = Date.now();
    try {
      const counts = {
        images: document.querySelectorAll("img").length,
        videos: document.querySelectorAll("video").length,
        canvases: document.querySelectorAll("canvas").length,
      };
      if (classifierMode === "model") {
        const key = cacheKey();
        // Cache for 10 minutes (success only).
        const cacheKeyStorage = "clsCache_" + encodeURIComponent(key);
        const cachedRes = await sessionGet([cacheKeyStorage]);
        const c = cachedRes && cachedRes[cacheKeyStorage];
        if (c && Date.now() - c.at < 10 * 60 * 1000) {
          if (myGen !== activeApplyGen) return;
          classifierResult = { level: c.level, reasons: ["cached model result"] };
          modelRequestOk = true;
          if (myGen !== activeApplyGen) return;
          try { await writeModelCap(hostname(), { level: c.level, at: c.at }); } catch (e) {}
          logEvent("model_classify", hostname(), { ok: true, cached: true, level: c.level, durationMs: Date.now() - startedAt });
          return;
        }
        // Dedup concurrent requests for the same key.
        if (!classifierInflight.has(key)) {
          const p = new Promise((resolve) => {
            try {
              chrome.runtime.sendMessage({
                type: "classifyPage", url: location.href, title: document.title,
                counts: counts,
              }, (res) => {
                if (chrome.runtime.lastError || !res || !res.ok) {
                  resolve({ ok: false, reason: (res && res.reason) || "failed" });
                  return;
                }
                resolve({ ok: true, level: res.level, reason: res.reason });
              });
            } catch (e) {
              resolve({ ok: false, reason: String(e) });
            }
          });
          classifierInflight.set(key, p);
          p.finally(() => classifierInflight.delete(key));
        }
        const r = await classifierInflight.get(key);
                  if (r && r.ok) {
          if (myGen !== activeApplyGen) return;
          const lvl = clampLevel(r.level, 0);
          classifierResult = { level: lvl, reasons: [r.reason || "model"] };
          modelRequestOk = true;
          logEvent("model_classify", hostname(), { ok: true, cached: false, level: lvl, durationMs: Date.now() - startedAt });
          // Cache only on success. Also keep a per-host cap so the site
          // blocker can match the effective (capped) level.
            try {
            if (myGen !== activeApplyGen) return;
            const at = Date.now();
            const cacheKeyStorage = "clsCache_" + encodeURIComponent(key);
            await sessionSet({ [cacheKeyStorage]: { level: lvl, at: at } });
            if (myGen !== activeApplyGen) return;
            await writeModelCap(hostname(), { level: lvl, at: at });
          } catch (e) {}

          try { chrome.runtime.sendMessage({ type: "rebuildRules" }, () => { void chrome.runtime.lastError; }); } catch (e) {}
          return;
        }
        // Failure (including no key): fall back to rule judgment, do not cache.
        modelRequestOk = false;
        try { await writeModelCap(hostname(), null); } catch (e) {}
        logEvent("model_classify", hostname(), { ok: false, reason: (r && r.reason) || "failed", durationMs: Date.now() - startedAt });
        const ctx = { url: location.href, hostname: hostname(), counts, blockedDomains };
        const cls = safeRuleClassifier();
        if (myGen !== activeApplyGen) return;
        if (cls) {
          const res = await cls.classify(ctx);
          if (myGen !== activeApplyGen) return;
            if (res && typeof res.level === "number") {
            classifierResult = { level: res.level, reasons: Array.isArray(res.reasons) ? res.reasons.concat(["model failed, rule fallback"]) : ["model failed, rule fallback"] };
            return;
          }
        }
        classifierResult = { level: 0, reasons: ["model failed, rule fallback"] };
        return;
      }
      const ctx = { url: location.href, hostname: hostname(), counts, blockedDomains };
      const cls = safeRuleClassifier();
      if (cls) {
        const res = await cls.classify(ctx);
        if (myGen !== activeApplyGen) return;
        if (res && typeof res.level === "number") {
          classifierResult = { level: res.level, reasons: Array.isArray(res.reasons) ? res.reasons : [] };
        }
      }
      if (myGen !== activeApplyGen) return;
      modelRequestOk = false;
    } catch (e) {
      if (myGen !== activeApplyGen) return;
      classifierResult = { level: 0, reasons: ["classifier error: " + (e && e.message ? e.message : e)] };
      modelRequestOk = false;
      try { writeModelCap(hostname(), null); } catch (e2) {}
      logEvent("model_classify", hostname(), { ok: false, reason: String(e && e.message ? e.message : e), durationMs: Date.now() - startedAt });
    }
  }

  // ---------- Diagnostics ----------
  function getDebugInfo() {
    const el = document.getElementById("db-mono-overlay");
    let backdropValue = "(no overlay)";
    let parent = "(none)";
    try {
      if (el) {
        parent = el.parentElement ? el.parentElement.tagName.toLowerCase() : "(detached)";
        const cs = getComputedStyle(el);
        backdropValue = cs.backdropFilter || cs.webkitBackdropFilter || "(empty)";
      }
    } catch (e) {}
    return {
      build: DB_BUILD,
      hostname: hostname(),
      userLevel: userLevel,
      classifierLevel: classifierResult.level,
      effectiveLevel: currentLevelSynthetic(),
      mode: mode,
      overlayInDom: !!el,
      overlayParent: parent,
      overlayBackdropFilter: String(backdropValue),
      backdropSupported: backdropFilterSupported(),
      rootFilterFallback: document.documentElement.classList.contains("db-mono-root"),
      monoClass: document.documentElement.classList.contains("db-mono"),

      monoReAdds: monoReAdds,
      styleReAdds: styleReAdds,
      placeholders: createdPlaceholders.size,
      readingMode: readingMode,
      readingReason: readingDecision ? readingDecision.reason : "",
      readingDecision: readingDecision,
      readingRetryAttempts: readingRetryAttempts,
      maxAppliedLevel: maxAppliedLevel,
      storageError: storageLastError,
      monoDiagnosis: lastMonoDiagnosis,
      reasons: classifierResult.reasons,
      textFilter: (window.DBTextFilter && window.DBTextFilter.getStats) ? window.DBTextFilter.getStats() : null,
      metrics: (typeof DBMetrics !== "undefined") ? Object.assign({}, DBMetrics) : null,
    };
  }


  // Collect every favicon that was blanked (all sizes / rel values), plus any
  // still-connected original icon links, into descriptors for restore. Links
  // we never blanked (e.g. a notification-badge icon the site added later)
  // are left untouched.
  function collectFaviconDescriptors() {
    const collected = [];
    // Unprocessed (never-blanked) links (notification-badge icons etc.) are
    // left untouched and must not be duplicated on restore.
    for (const pair of Array.from(faviconOriginals)) {
      const link = pair[0];
      const entry = pair[1];
      try {
        let href = null;
        let rel = "icon";
        const attrs = {};
        if (entry && entry.snapshot) {
          try { href = entry.snapshot.getAttribute("href"); } catch (e) {}
          try { rel = entry.snapshot.getAttribute("rel") || rel; } catch (e) {}
          try {
            const snapAttrs = entry.snapshot.attributes || [];
            for (let i = 0; i < snapAttrs.length; i++) {
              const a = snapAttrs[i];
              if (!a || !a.name) continue;
              if (a.name === "href" || a.name === "rel") continue;
              attrs[a.name] = a.value;
            }
          } catch (e) {
            ["type", "sizes", "media", "crossorigin", "color"].forEach((a) => {
              try { const v = entry.snapshot.getAttribute(a); if (v !== null) attrs[a] = v; } catch (e2) {}
            });
          }
        }
        if ((href === null || href === undefined || href === BLANK_FAVICON) && entry && entry.originalHref && entry.originalHref !== BLANK_FAVICON) href = entry.originalHref;
        if (href && href !== BLANK_FAVICON) collected.push({ rel: rel, href: href, attrs: attrs });
      } catch (e) {}
    }
    if (Array.isArray(pendingFaviconRestoreDescriptors)) {
      for (const d of pendingFaviconRestoreDescriptors) {
        if (d && d.href && d.href !== BLANK_FAVICON) collected.push(d);
      }
    }
    const seen = new Set();
    const descriptors = [];
    for (const d of collected) {
      if (!d || !d.href || d.href === BLANK_FAVICON) continue;
      const key = d.href + "\n" + (d.rel || "") + "\n" + JSON.stringify(d.attrs || {});
      if (seen.has(key)) continue;
      seen.add(key);
      descriptors.push(d);
    }
    return descriptors;
  }

  // Remove only links we blanked or inserted. Untouched site links stay.
  function removeBlankedFaviconLinks() {
    for (const link of Array.from(faviconOriginals.keys())) {
      try { if (link && link.parentNode) link.remove(); } catch (e) {}
    }
    try {
      document.querySelectorAll('link[data-db-internal="1"][rel*="icon" i]').forEach((n) => { try { n.remove(); } catch (e) {} });
    } catch (e) {}
    if (insertedFaviconLink) {
      try { if (insertedFaviconLink.isConnected) insertedFaviconLink.remove(); } catch (e) {}
      insertedFaviconLink = null;
    }
  }

  // Re-attach every saved favicon descriptor, then retry if a blank link
  // lingers after an SPA swap.
  function scheduleFaviconRestore(descriptors) {
    if (faviconWatchTimer) { try { clearInterval(faviconWatchTimer); } catch (e) {} faviconWatchTimer = null; }
    removeBlankedFaviconLinks();
    faviconOriginals.clear();
    logEvent("favicon", hostname(), { action: "restore" });
    pendingFaviconRestoreDescriptors = descriptors.length ? descriptors.slice() : pendingFaviconRestoreDescriptors;
    cancelFaviconRestoreTimers();
    const restoreGen = ++faviconRestoreGen;
    faviconRestoreAttempts = 0;
    faviconRestoreTimer = setTimeout(() => {
      if (restoreGen !== faviconRestoreGen) return; // superseded; the newer restore owns pending
      faviconRestoreTimer = null;
      if (features.favicon) {
        // Favicon was turned back on before the restore ran. Discard the
        // pending descriptors so a stale icon cannot resurrect after an
        // SPA navigation.
        pendingFaviconRestoreDescriptors = null;
        return;
      }
      const appendAll = (list) => {
        try {
          if (document.querySelectorAll) {
            document.querySelectorAll('link[data-db-restored="1"]').forEach((l) => { try { l.remove(); } catch (e) {} });
            document.querySelectorAll('link[rel*="icon" i]').forEach((l) => { try { if (l.getAttribute("href") === BLANK_FAVICON) l.remove(); } catch (e) {} });
          }
          const head = document.head || document.documentElement;
          for (const d of list || []) {
            try {
              const l = document.createElement("link");
              if (d.rel) l.setAttribute("rel", d.rel);
              const href = cacheBustHref(d.href);
              if (href !== null && href !== undefined && String(href).trim() !== "") l.setAttribute("href", href);
              if (d.attrs) { for (const a of Object.keys(d.attrs)) { try { l.setAttribute(a, d.attrs[a]); } catch (e) {} } }
              l.setAttribute("data-db-restored", "1");
              head.appendChild(l);
            } catch (e) {}
          }
        } catch (e) {}
      };
      const restoreList = pendingFaviconRestoreDescriptors || descriptors;
      // The site had no icon link of its own (we inserted the blank one):
      // re-attach the conventional /favicon.ico so the tab does not keep
      // showing the blank icon from cache.
      appendAll(restoreList && restoreList.length ? restoreList : [{ rel: "icon", href: "/favicon.ico", attrs: {} }]);
      try {
        if (hasBlankFaviconLink() && faviconRestoreAttempts < 3) {
          faviconRestoreAttempts++;
          const retryDelay = faviconRestoreAttempts === 1 ? 100 : (faviconRestoreAttempts === 2 ? 250 : 500);
          faviconRestoreRetryTimer = setTimeout(() => {
            if (restoreGen !== faviconRestoreGen) return; // superseded; do not clear the newer pending
            faviconRestoreRetryTimer = null;
            try {
              if (features.favicon) { pendingFaviconRestoreDescriptors = null; return; }
              appendAll(pendingFaviconRestoreDescriptors || descriptors);
              pendingFaviconRestoreDescriptors = null;
            } catch (e) { pendingFaviconRestoreDescriptors = null; }
          }, retryDelay);
        } else {
          pendingFaviconRestoreDescriptors = null;
        }
      } catch (e) {
        pendingFaviconRestoreDescriptors = null;
      }
    }, 50);
  }

  // Undo only the effects of features that were on before and are off now.
  // Used on a feature change so an added feature does not tear down the page.
  function restoreFeatures(oldF, newF) {
      const o = oldF || {};
    const n = newF || {};
    try {
      if (o.mono && !n.mono) {
        try { document.querySelectorAll(".db-mono-overlay").forEach((x) => { try { x.remove(); } catch (e) {} }); } catch (e) {}
        monoReAdds = 0;
        lastMonoReAddAt = 0;
      }
      if (o.favicon && !n.favicon && (faviconOriginals.size > 0 || (insertedFaviconLink && insertedFaviconLink.isConnected) || (Array.isArray(pendingFaviconRestoreDescriptors) && pendingFaviconRestoreDescriptors.length > 0) || hasBlankFaviconLink())) {
        scheduleFaviconRestore(collectFaviconDescriptors());
      }

      if (o.imageFrame && !n.imageFrame) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName || "").toUpperCase() === "IMG") {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        const remainingHidden2 = new Set();
        for (const el of Array.from(hiddenByLevel2)) {
          if (!el) continue;
          if (!el.isConnected) { remainingHidden2.add(el); continue; }
          restoreStyle(el);
        }
        hiddenByLevel2.clear();
        for (const el of remainingHidden2) hiddenByLevel2.add(el);
      }
      if (o.imageRemove && !n.imageRemove) {
        // Drop any image placeholders that outlived MAX so they cannot stay as
        // orphans next to the restored image.
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName || "").toUpperCase() === "IMG") removePlaceholder(owner);
        }
        const remaining = new Set();
        for (const el of Array.from(hiddenByLevel4)) {
          if (el && features.imageFrame && (el.tagName || "").toUpperCase() === "IMG") {
            try { processedLevels.delete(el); } catch (e) {}
            try { pendingRoots.add(el.parentNode || el); } catch (e) {}
            remaining.add(el);
          } else if (el) {
            restoreStyle(el);
          }
        }
        hiddenByLevel4 = remaining;
        imagePlaceholdersRemoved = false;
      }
      if (o.mediaMute && !n.mediaMute) {
        const remaining = new Set();
        for (const el of Array.from(mutedElements)) {
          if (!el) continue;
          if (!el.isConnected) { remaining.add(el); continue; }
          // videoCanvasBlock で隠れている動画は unmute しない（元の muted 情報を保持）。
          if (n.videoCanvasBlock === true && hiddenByLevel3.has(el)) { remaining.add(el); continue; }
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
          // Do not resume playback on our own: the user presses play.
          mediaOriginalMuted.delete(el);
          mediaOriginalAutoplay.delete(el);
          mediaOriginalPaused.delete(el);
        }
        mutedElements.clear();
        for (const el of remaining) mutedElements.add(el);
      }
      if (o.videoCanvasBlock && !n.videoCanvasBlock) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && ((owner.tagName || "").toUpperCase() === "VIDEO" || (owner.tagName || "").toUpperCase() === "CANVAS")) {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        const remaining3 = new Set();
        for (const el of Array.from(hiddenByLevel3)) {
          if (el && el.isConnected) restoreStyle(el);
          else if (el) remaining3.add(el);
        }
        hiddenByLevel3.clear();
        for (const el of remaining3) hiddenByLevel3.add(el);
        if (!n.mediaMute) {
          // The videos are visible again and nothing should keep them
          // muted. This covers the custom-mode order "mediaMute OFF first
          // (hidden videos stay muted), then video block OFF", which used
          // to leave visible videos muted forever. Disconnected elements
          // stay registered so restoreDisconnected can unmute them if
          // they reconnect.
          const remainingMuted = new Set();
          for (const el of Array.from(mutedElements)) {
            if (!el) continue;
            if (!el.isConnected) { remainingMuted.add(el); continue; }
            const tag = (el.tagName || "").toUpperCase();
            if (tag !== "VIDEO" && tag !== "AUDIO") { remainingMuted.add(el); continue; }
            const origMuted = mediaOriginalMuted.get(el);
            try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
            if (mediaOriginalAutoplay.has(el)) {
              const origAutoplay = mediaOriginalAutoplay.get(el);
              try {
                if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
                else el.setAttribute("autoplay", origAutoplay);
              } catch (e) {}
            }
            // Do not resume playback on our own: the user presses play.
            mediaOriginalMuted.delete(el);
            mediaOriginalAutoplay.delete(el);
            mediaOriginalPaused.delete(el);
          }
          mutedElements.clear();
          for (const el of remainingMuted) mutedElements.add(el);
        }
      }
    } catch (e) {}
  }

  // Undo the effects of levels above `newLevel` so a level drop does not need
  // a reload. Restores display, inline styles, mute state, favicons, CSS.
  function restoreTo(newLevel) {
    try {
      if (newLevel < 3) {
        const remainingHidden4 = new Set();
        for (const el of Array.from(hiddenByLevel4)) {
          if (!el) continue;
          if (!el.isConnected) { remainingHidden4.add(el); continue; }
          if (features.imageFrame && (el.tagName || "").toUpperCase() === "IMG") {
            // MAX -> 2: keep the image hidden, but regenerate its text placeholder.
            try { processedLevels.delete(el); } catch (e) {}
            try { pendingRoots.add(el.parentNode || el); } catch (e) {}
            remainingHidden4.add(el);
          } else {
            restoreStyle(el);
          }
        }
        hiddenByLevel4 = remainingHidden4;
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName === "VIDEO" || owner.tagName === "CANVAS")) {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        const remainingHidden3 = new Set();
        for (const el of Array.from(hiddenByLevel3)) {
          if (!el) continue;
          if (!el.isConnected) { remainingHidden3.add(el); continue; }
          restoreStyle(el);
        }
        hiddenByLevel3.clear();
        for (const el of remainingHidden3) hiddenByLevel3.add(el);
        imagePlaceholdersRemoved = false;
      }
      if (newLevel < 2) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && owner.tagName === "IMG") {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        const remainingHidden2b = new Set();
        for (const el of Array.from(hiddenByLevel2)) {
          if (!el) continue;
          if (!el.isConnected) { remainingHidden2b.add(el); continue; }
          restoreStyle(el);
        }
        hiddenByLevel2.clear();
        for (const el of remainingHidden2b) hiddenByLevel2.add(el);
        const remainingMuted = new Set();
        for (const el of Array.from(mutedElements)) {
          if (!el) continue;
          if (!el.isConnected) { remainingMuted.add(el); continue; }
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
          // Do not resume playback on our own: the user presses play.
          mediaOriginalMuted.delete(el);
          mediaOriginalAutoplay.delete(el);
          mediaOriginalPaused.delete(el);
        }
        mutedElements.clear();
        for (const el of remainingMuted) mutedElements.add(el);
        imagePlaceholdersRemoved = false;
      }
      if (newLevel < 1) {
        try { document.querySelectorAll(".db-mono-overlay").forEach((x) => { try { x.remove(); } catch (e) {} }); } catch (e) {}
        // Only restore favicons that we actually blanked; otherwise leave the
        // page's own icon links untouched.
        if (faviconOriginals.size > 0 || (insertedFaviconLink && insertedFaviconLink.isConnected) || (Array.isArray(pendingFaviconRestoreDescriptors) && pendingFaviconRestoreDescriptors.length > 0) || hasBlankFaviconLink()) {
          scheduleFaviconRestore(collectFaviconDescriptors());
        }
      }

      // Reset processed levels so raising again re-applies.
      for (const el of Array.from(transformedElements)) {
        try { processedLevels.delete(el); } catch (e) {}
      }
      transformedElements.clear();
      imagePlaceholdersRemoved = false;
      for (const el of Array.from(modifiedElements)) { if (el && el.isConnected) modifiedElements.delete(el); }
      maxAppliedLevel = newLevel;
    } catch (e) {}
  }

  // After MAX, anything of ours that can cover the page must be gone once
  // the level drops: duplicate mono membranes, a stray reading container,
  // leftover placeholders. Also drop the heavy scan queues so a backlog
  // built at MAX cannot keep the main thread busy (clicks feel dead) after
  // returning to a lower level.
  function cleanupResidualBlockers() {
    try {
      if (!features.mono) {
        document.querySelectorAll(".db-mono-overlay").forEach((n) => { try { n.remove(); } catch (e) {} });
        const html = document.documentElement;
        if (html && html.classList) html.classList.remove("db-mono", "db-mono-root");
      } else {
        const keep = document.getElementById("db-mono-overlay");
        document.querySelectorAll(".db-mono-overlay").forEach((n) => {
          if (n !== keep) { try { n.remove(); } catch (e) {} }
          else setStyleProp(n, "pointerEvents", "none");
        });
      }
    } catch (e) {}
    try {
      const html2 = document.documentElement;
      if (html2 && html2.classList) {
        if (!features.imageRemove) html2.classList.remove("db-max");
        if (!features.animStop) html2.classList.remove("db-no-anim");
        if (!features.shortsHide) html2.classList.remove("db-hide-shorts");
      }
      // Kept placeholders must never intercept clicks, even if db-style is gone.
      for (const ph of Array.from(createdPlaceholders)) {
        setStyleProp(ph, "pointerEvents", "none");
      }
    } catch (e) {}
    try {
      if (!readingMode) {
        document.querySelectorAll("#db-reading").forEach((n) => { try { n.remove(); } catch (e) {} });
        if (document.documentElement && document.documentElement.classList) document.documentElement.classList.remove("db-reading-mode");
        if (readingSavedNodes && document.body) {
          const nodes = readingSavedNodes;
          readingSavedNodes = null;
          const ref = document.body.firstChild || null;
          for (const n of nodes) { try { if (!n.isConnected) document.body.insertBefore(n, ref); } catch (e) {} }
        }
      }
    } catch (e) {}
    try {
      const anyScanFeature = features.imageFrame || features.imageRemove || features.mediaMute || features.videoCanvasBlock;
      if (!anyScanFeature) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner) removePlaceholder(owner);
          else { try { ph.remove(); } catch (e) {} createdPlaceholders.delete(ph); }
        }
        document.querySelectorAll(".db-placeholder").forEach((n) => { try { n.remove(); } catch (e) {} });
        createdPlaceholders.clear();
        // Anything still hidden by a now-off feature gets its style back.
        for (const bucket of [hiddenByLevel2, hiddenByLevel3, hiddenByLevel4]) {
          for (const el of Array.from(bucket)) {
            if (el && el.isConnected) { restoreStyle(el); bucket.delete(el); }
          }
        }
        // Superset sweep: anything we hid whose bucket entry was already
        // dropped still gets its original style back.
        for (const el of Array.from(modifiedElements)) {
          if (el && el.isConnected) { restoreStyle(el); modifiedElements.delete(el); }
        }
        transformedElements.clear();
        pendingRoots.clear();
        pendingCandidates.length = 0;
        dirtyPlaceholders.clear();
        processQueued = false;
      }
    } catch (e) {}
  }

  function applyBaseline(level, immediate) {
    if (level < currentLevel) restoreTo(level);
    currentLevel = level;
    if (currentLevel < 3) imagePlaceholdersRemoved = false;
    if (currentLevel > maxAppliedLevel) maxAppliedLevel = currentLevel;
    try { ensureStyle(); } catch (e) {}
    applyClasses(currentLevel);
    setLevelAttr(currentLevel);
    if (features.favicon) {
      replaceFavicons();
    }
    cleanupResidualBlockers();
    // Only queue a full-DOM scan when a feature actually scans elements.
    // At Level 0/1 the selector is empty, and queueing the whole document
    // after MAX kept re-scanning a huge SPA for nothing.
    const scanNow = features.imageFrame || features.imageRemove || features.mediaMute || features.videoCanvasBlock;
    if (scanNow && (pendingScanFeatureChange || pendingShadowDiscovery || !lastScanFeatures)) {
      pendingScanFeatureChange = false;
      if (pendingShadowDiscovery) {
        pendingShadowDiscovery = false;
        try { discoverShadowRoots(document, false); } catch (e) {}
      }
      pendingRoots.add(document.body || document.documentElement);
    }
    if (immediate) forceProcessNow = true;
    if (isProcessing) {
      processQueued = true;
    } else {
      lastProcessTime = Date.now();
      processPending();
    }
    scheduleProcess();
  }

  // Level-driven paths take their features from a 0..3 number: the global
  // level and a per-site level override. Custom feature sets do not.
  function levelDrivenPath() {
    return effectivePath === "level" || effectivePath === "override";
  }

  function deriveFeatures(effectiveLevel) {
    const f = { mono:false, favicon:false, animStop:false, imageFrame:false, imageRemove:false, mediaMute:false, shortsBlock:false, videoCanvasBlock:false, webglDisable:false, scrollStop:false, shortsHide:false };
    if (!enabled || effectivePath === "off") { features = f; return; }
    if (effectivePath === "siteCustom") {
      const cs = normalizeCustomSettings(siteCustomFeatures);
      for (const k of Object.keys(f)) f[k] = !!cs[k];
    } else if (effectivePath === "custom") {
      const cs = normalizeCustomSettings(resolvedPathFeatures || customSettings);
      for (const k of Object.keys(f)) f[k] = !!cs[k];
    } else {
      const lvl = clampLevel(effectiveLevel, 0);
      if (lvl >= 1) { f.mono = true; f.animStop = true; } // favicon/scrollStop/shortsHide: default OFF (custom only)
      if (lvl >= 2) { f.imageFrame = true; f.mediaMute = true; f.shortsBlock = true; }
      if (lvl >= 3) { f.imageRemove = true; f.videoCanvasBlock = true; f.webglDisable = true; }
    }
    features = f;
  }

  async function invalidateClassifierCache() {
    try {
      const key = cacheKey();
      const host = hostname();
      await sessionRemove(["clsCache_" + encodeURIComponent(key)]);
      try { await writeModelCap(host, null); } catch (e) {}
    } catch (e) {}
  }

  function applyEffectiveLevel(baseUserLevel, effectiveLevel, gen, immediate, reason) {
    if (!guardAlive()) return;
    const previousApplied = appliedEffectiveLevel;
    userLevel = baseUserLevel;
    try { logEvent("apply_before", hostname(), { features: Object.assign({}, lastFeatures) }); } catch (e) {}
    const oldFeatures = Object.assign({}, lastFeatures);
    deriveFeatures(effectiveLevel);
    syncFaviconWatch();
    if (immediate) forceProcessNow = true;

    const synth = currentLevelSynthetic();
    // Reading mode is part of MAX, on level-driven paths only. A per-site level
    // override keeps reading view even while the global mode is custom.
    const maxActive = enabled && levelDrivenPath() && effectiveLevel >= 3;

    if (readingMode) {
      const discard = (readingUrl !== location.href);
      if (!maxActive || discard || readingMediaModeApplied !== readingMediaMode()) {
        exitReadingMode(discard);
      }
    } else if (!maxActive) {
      exitReadingMode(false);
    }
    if (!maxActive) { readingAttemptKey = ""; clearReadingRetry(); }

    // Detect feature changes. Only removed features are torn down; added
    // features are applied on top without a full restore (no flicker).
    let featureChanged = false;
    let removedAny = false;
    for (const k of Object.keys(features)) {
      if (!!lastFeatures[k] !== !!features[k]) { featureChanged = true; }
      if (!!lastFeatures[k] && !features[k]) { removedAny = true; }
    }
      if (removedAny) {
      restoreFeatures(oldFeatures, features);
    }
    // Only element-scanning features need processedLevels reset; toggling
    // mono/favicon/animStop/etc. must not walk every transformed element.
    const scanningFeatureChanged =
      (oldFeatures.imageFrame !== features.imageFrame) ||
      (oldFeatures.imageRemove !== features.imageRemove) ||
      (oldFeatures.mediaMute !== features.mediaMute) ||
      (oldFeatures.videoCanvasBlock !== features.videoCanvasBlock);
    if (scanningFeatureChanged) pendingScanFeatureChange = true;
    if (scanningFeatureChanged) {
      // Reset processed records so added features re-run on existing nodes,
      // without restoring their (possibly unchanged) styles.
      for (const el of Array.from(transformedElements)) {
        try { processedLevels.delete(el); } catch (e) {}
      }
      transformedElements.clear();
      if (!features.imageRemove) imagePlaceholdersRemoved = false;
    }
    if (featureChanged || synth < currentLevel) {
      // Drop only when something was removed or the level went down.
      if (removedAny || synth < currentLevel) {
        // restoreTo handles the level-threshold buckets; feature restore above
        // already handled feature-specific ones. Keep currentLevel in sync.
        if (synth < currentLevel) {
          restoreTo(synth);
          currentLevel = synth;
        }
      }
    }

    // A navigation starts a fresh page: allow reading view again.
    if (readingDismissedUrl && readingDismissedUrl !== location.href) readingDismissedUrl = "";
    // Level dropped below MAX: allow reading view again.
    if (appliedEffectiveLevel < 3) readingDismissedUrl = "";

    // MAX on an article page: try reading view only after Readability succeeds.
    // Do not restoreTo(0) before trying; on failure keep MAX effects and retry
    // with growing delays until the page has enough article text.
    if (maxActive && !readingMode && readingDismissedUrl !== location.href) {
      const attemptKey = location.href + "\n" + readingMediaMode();
      if (readingAttemptKey !== attemptKey) {
        readingAttemptKey = attemptKey;
        clearReadingRetry();
        attemptReadingEntry(true, "apply");
      }
    }

    // Reset mono/style re-add counters on deliberate apply.
    monoReAdds = 0;
    lastMonoReAddAt = 0;
    styleReAdds = 0;

    lastFeatures = Object.assign({}, features);
    lastScanFeatures = !!(features.imageFrame || features.imageRemove || features.mediaMute || features.videoCanvasBlock);
    applyBaseline(synth, immediate);
    if (effectiveLevel !== previousApplied) {
      logEvent("level_change", hostname(), { from: previousApplied, to: effectiveLevel, reason: reason || "auto" });
    }
    logEvent("apply", hostname(), { userLevel: baseUserLevel, effectiveLevel: effectiveLevel, features: Object.assign({}, features), mode: mode });
    appliedEffectiveLevel = effectiveLevel;
    // The text filter must follow the level that was actually applied (the
    // classifier may have lowered it), so configure it here rather than
    // before the first apply, using the stored settings snapshot.
    try { syncTextFilter(textFilterSnapshot, readingMode, effectiveLevel, effectivePath); } catch (e) {}
  }

  let applyChain = Promise.resolve();
  async function applySettingsImpl(opts) {
    if (!guardAlive()) return;
    if (!isTopFrame()) return;
    const fromUser = !!(opts && (opts.fromUser || opts.invalidateClassifier));
    const immediate = !!(opts && (opts.immediate || opts.fromUser));
    const data = await storageGet(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "escapeOverrides", "classifierMode", "blockedDomains", "mode", "customSettings", "adaptionApiKey", "adaptionModel", "adaptionStackId", "model", "stackId", "textFilterEnabled", "textFilterPreset", "powerDefaultOnV2"]);
    // Orphaned while the storage read was in flight: applying now would
    // resurrect the membrane/placeholders teardown just removed.
    if (!guardAlive()) return;
    // Dedupe identical consecutive applies (e.g. storage event + direct message).
    // Judge before advancing the generation counter. Include URL/title/API key so
    // SPA navigations, title changes and API key changes re-run the classifier.
    const sig = JSON.stringify([data.enabled, data.globalLevel, data.siteOverrides, data.siteOverrideExpiry, data.siteCustomSettings, data.disabledSites, data.siteCustomModes, data.escapeOverrides, data.classifierMode, data.blockedDomains, data.mode, data.customSettings, data.adaptionApiKey, data.adaptionModel, data.adaptionStackId, data.model, data.stackId, data.textFilterEnabled, data.textFilterPreset, location.href, document.title]);
    const bypassDedupe = !!(opts && (opts.fromUser || opts.immediate || opts.invalidateClassifier));
    if (!bypassDedupe && sig === lastSettingsSignature) return;
    const gen = ++activeApplyGen;
    // One-time default-ON migration: until background/popup writes the flag,
    // ignore stale saved OFF entries so unset sites are ON from the start.
    if (data.powerDefaultOnV2 !== true) { data.enabled = true; data.disabledSites = {}; }
    enabled = data.enabled !== false;
    globalLevel = clampLevel(data.globalLevel, 0);
    const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const escapeOverrides = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    // Same rule as diagnoseMonoResidual: new-format escapeOverrides are not a
    // site-custom expiry, so they must not expire siteCustomSettings /
    // siteCustomModes. Only legacy entries ({expiresAt}) do.
    const siteExpiryFor = (k) => {
      const e = escapeOverrides[k];
      return (e && typeof e.maxLevel !== "number" && typeof e.expiresAt === "number") ? e.expiresAt : expiryMap[k];
    };
    const nowTs = Date.now();
    textFilterSnapshot = data;
    const filteredOverrides = {};
    const rawOverrides = normalizeOverrides(data.siteOverrides);
    for (const k of Object.keys(rawOverrides)) {
      const exp = expiryMap[k];
      if (exp && nowTs > exp) continue;
      filteredOverrides[k] = rawOverrides[k];
    }
    siteOverrides = filteredOverrides;
    classifierMode = data.classifierMode || "rule";
    blockedDomains = data.blockedDomains || [];
    mode = data.mode === "custom" ? "custom" : "level";
    customSettings = normalizeCustomSettings(data.customSettings);
    const rawSiteCustom = normalizeSiteCustomSettings(data.siteCustomSettings);
    const filteredSiteCustom = {};
    for (const k of Object.keys(rawSiteCustom)) {
      const exp = siteExpiryFor(k);
      if (exp && nowTs > exp) continue;
      filteredSiteCustom[k] = rawSiteCustom[k];
    }
    siteCustomSettings = filteredSiteCustom;
    disabledSites = normalizeDisabledSites(data.disabledSites);
    const rawSiteCustomModes = normalizeSiteCustomModes(data.siteCustomModes);
    const filteredSiteCustomModes = {};
    for (const k of Object.keys(rawSiteCustomModes)) {
      const exp = siteExpiryFor(k);
      if (exp && nowTs > exp) continue;
      filteredSiteCustomModes[k] = rawSiteCustomModes[k];
    }
    siteCustomModes = filteredSiteCustomModes;
    // Priority: site power switch -> site custom mode -> per-site level
    // override -> global custom mode -> global level. All of it comes from
    // shared.js resolveEffective so every reader agrees (expiry included).
    const host = hostname();
    const eff = resolveEffective({
      enabled: data.enabled,
      globalLevel: data.globalLevel,
      siteOverrides: data.siteOverrides,
      siteOverrideExpiry: data.siteOverrideExpiry,
      siteCustomSettings: data.siteCustomSettings,
      disabledSites: data.disabledSites,
      siteCustomModes: data.siteCustomModes,
      escapeOverrides: data.escapeOverrides,
      mode: data.mode,
      customSettings: data.customSettings,
    }, host, nowTs);
    effectivePath = eff.path;
    siteCustomFeatures = eff.path === "siteCustom" ? normalizeCustomSettings(eff.features) : null;
    resolvedPathFeatures = normalizeCustomSettings(eff.features);
    const siteOff = !!eff.off;
    const baseUserLevel = clampLevel(eff.baseUserLevel, 0);
    userLevel = baseUserLevel;
    currentBaseUserLevel = baseUserLevel;

    const wantsClassifier = levelDrivenPath() && enabled && baseUserLevel > 0 && isTopFrame();
    if (!wantsClassifier) {
      classifierResult = { level: 0, reasons: [siteOff ? "disabled" : (effectivePath === "custom" ? "custom mode" : (effectivePath === "siteCustom" ? "site custom mode" : "level 0"))] };
      modelRequestOk = false;
    } else {
      modelRequestOk = false;
      classifierResult = { level: 0, reasons: ["classifier pending"] };
    }

    // Apply the user level at once. The model result only lowers it later, so
    // the page is never left unprotected while the request is in flight.
    // On SPA re-classification, do not jump up to the user level: keep the
    // previous effective level until the classifier finishes. Explicit user
    // changes always apply the requested level immediately.
    let initialEffective = baseUserLevel;
    if (!fromUser && wantsClassifier && appliedEffectiveLevel > 0 && baseUserLevel > appliedEffectiveLevel) {
      initialEffective = appliedEffectiveLevel;
    }
    const urlChanged = !!lastAppliedUrl && lastAppliedUrl !== location.href;
    if (urlChanged) {
      try { await writeModelCap(hostname(), null); } catch (e) {}
    }
    const initialReason = fromUser ? "user" : "auto";
    applyEffectiveLevel(baseUserLevel, initialEffective, gen, immediate, initialReason);
    lastSettingsSignature = sig;

    if (wantsClassifier) {
      (async () => {
        let modelTimer = null;
        try {
          // A settings change must not reuse an old cached level.
          if (fromUser) await invalidateClassifierCache();
          // Do not leave the user level waiting forever for the model.
          modelTimer = setTimeout(() => {
            if (gen !== activeApplyGen || !enabled || !levelDrivenPath()) return;
            if (baseUserLevel > appliedEffectiveLevel) {
              applyEffectiveLevel(baseUserLevel, baseUserLevel, gen, false, "model timeout");
            }
          }, 3000);
          await runClassifier(gen);
          if (modelTimer) { clearTimeout(modelTimer); modelTimer = null; }
          if (gen !== activeApplyGen) return;
          if (!levelDrivenPath() || !enabled) return;
          let effective = baseUserLevel;
          if (classifierMode === "model" && modelRequestOk) {
            effective = Math.min(baseUserLevel, clampLevel(classifierResult.level, 0));
          }
          if (gen !== activeApplyGen) return;
          if (effective !== appliedEffectiveLevel) {
            const reason = (classifierMode === "model" && modelRequestOk) ? "model" : "fallback";
            applyEffectiveLevel(baseUserLevel, effective, gen, false, reason);
          }
        } catch (e) {}
        finally { if (modelTimer) clearTimeout(modelTimer); }
      })();
    }
    lastAppliedUrl = location.href;
  }

  // Text filter uses the same effective decision as the rest of content.js.
  // applySettingsImpl passes the computed baseUserLevel and effectivePath;
  // reading-mode toggles recompute them from the stored snapshot.
  async function syncTextFilter(data, paused, baseUserLevel, effectivePathArg) {
    if (!extensionAlive()) return;
    if (!window.DBTextFilter || !window.DBTextFilter.configure) return;
    const settings = data || textFilterSnapshot || await storageGet(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "siteCustomSettings", "disabledSites", "siteCustomModes", "escapeOverrides", "mode", "customSettings", "textFilterEnabled", "textFilterPreset", "adaptionApiKey"]);
    const key = String(settings.adaptionApiKey || "").trim();
    let keyTag = 2166136261;
    for (let i = 0; i < key.length; i++) keyTag = Math.imul(keyTag ^ key.charCodeAt(i), 16777619);
    let baseLevel = baseUserLevel;
    let effPath = effectivePathArg;
    if (typeof baseLevel !== "number" || !effPath) {
      const eff = resolveEffective({
        enabled: settings.enabled,
        globalLevel: settings.globalLevel,
        siteOverrides: settings.siteOverrides,
        siteOverrideExpiry: settings.siteOverrideExpiry,
        siteCustomSettings: settings.siteCustomSettings || siteCustomSettings,
        disabledSites: settings.disabledSites,
        siteCustomModes: settings.siteCustomModes || siteCustomModes,
        escapeOverrides: settings.escapeOverrides,
        mode: settings.mode || mode,
        customSettings: settings.customSettings || customSettings,
      }, hostname(), Date.now());
      baseLevel = eff.baseUserLevel;
      effPath = eff.path;
    }
    window.DBTextFilter.configure({
      enabled: settings.enabled !== false && effPath !== "off" && baseLevel > 0 && settings.textFilterEnabled === true && !paused && isTopFrame(),
      preset: settings.textFilterPreset || window.DBTextFilter.DEFAULT_PRESET,
      hasApiKey: !!key,
      apiKeyTag: keyTag >>> 0,
      url: location.href,
      level: baseLevel,
    });
  }

  function applySettings(opts) {
    const run = () => applySettingsImpl(opts);
    applyChain = applyChain.then(run, run);
    return applyChain;
  }

  function setupScrollTracking() {
    try {
      window.addEventListener("scroll", () => {
        if (!guardAlive()) return;
        // Only defer heavy DOM work. The monochrome overlay stays on screen
        // while scrolling, so Level 1+ never flashes back to colour.
        scrollingUntil = Date.now() + 200;
        lastUserInteractionAt = Date.now();
      }, true, { passive: true });
      ["pointerdown", "keydown"].forEach((type) => {
        window.addEventListener(type, () => { if (!guardAlive()) return; lastUserInteractionAt = Date.now(); }, true, { passive: true });
      });
    } catch (e) {}
  }

  // At Level 2+ (or when the Shorts feature is on), the placeholder sits inside
  // the card's link, so clicking it would open the video/short.
  function setupShortsBlock() {
    const handler = (e) => {
      if (!guardAlive()) return;
      if (!features.shortsBlock) return;
      if (e && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) return;
      const t = e && e.target;
      const a = t && t.closest ? t.closest("a") : null;
      if (!a) return;
      try {
        const u = new URL(a.getAttribute("href") || "", location.href);
        if (u.origin === location.origin && /(^|\/)shorts(\/|$)/.test(u.pathname)) {
          e.preventDefault(); e.stopPropagation();
        }
      } catch (err) {}
    };
    document.addEventListener("click", handler, true);
    document.addEventListener("auxclick", handler, true);
  }

  // ---------- Infinite-scroll stop (custom only, default OFF) ----------
  // When switched on, the user may scroll two more screens from where they
  // are; past that the page is pulled back and a small note is shown, so a
  // feed cannot keep loading forever. Turning it off removes the cap.
  let scrollStopCapY = null;
  let scrollStopUrl = "";
  let scrollStopToastAt = 0;
  function syncScrollStop() {
    try {
      if (features.scrollStop && enabled) {
        if (scrollStopUrl !== location.href) { scrollStopUrl = location.href; scrollStopCapY = null; }
        if (scrollStopCapY === null) {
          const y = (typeof window.scrollY === "number" ? window.scrollY : 0);
          const vh = (typeof window.innerHeight === "number" && window.innerHeight > 0 ? window.innerHeight : 800);
          scrollStopCapY = y + vh * 2;
        }
      } else if (scrollStopCapY !== null) {
        scrollStopCapY = null;
        const t = document.getElementById("db-scroll-stop-toast");
        if (t) { try { t.remove(); } catch (e) {} }
      }
    } catch (e) {}
  }
  function setupScrollStop() {
    try {
      window.addEventListener("scroll", () => {
        if (!guardAlive()) return;
        if (!features.scrollStop) return;
        if (scrollStopUrl !== location.href) { syncScrollStop(); return; }
        if (scrollStopCapY === null) return;
        const y = (typeof window.scrollY === "number" ? window.scrollY : 0);
        if (y <= scrollStopCapY) return;
        try { window.scrollTo(0, scrollStopCapY); } catch (e) {}
        const now = Date.now();
        if (now - scrollStopToastAt < 3000) return;
        scrollStopToastAt = now;
        try {
          let t = document.getElementById("db-scroll-stop-toast");
          if (!t) {
            t = document.createElement("div");
            t.id = "db-scroll-stop-toast";
            t.setAttribute("data-db-internal", "1");
            t.textContent = "ここまで（無限スクロールを止めています）";
            t.style.cssText = "position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#333;color:#fff;padding:8px 14px;border-radius:6px;z-index:2147483647;font-size:13px;pointer-events:none;";
            document.documentElement.appendChild(t);
          }
          setTimeout(() => { try { t.remove(); } catch (e) {} }, 2500);
        } catch (e) {}
      }, true, { passive: true });
    } catch (e) {}
  }

  // ---------- Reading mode ----------
  // The original body children are detached and put back later. We do not
  // rewrite body.innerHTML, so SPA nodes, listeners and state stay intact.
  let readingSavedNodes = null;
  let readingContainer = null;
  let pendingReadingContainer = null;
  let readingScrollY = 0;
  let readingStyleEl = null;
  function ensureReadingStyle() {
    if (readingStyleEl) return;
    const s = document.createElement("style");
    s.id = "db-reading-style";
    s.setAttribute("data-db-internal", "1");
    s.textContent = `
      html.db-reading-mode, html.db-reading-mode body { background: #f5f5f5 !important; color: #111 !important; color-scheme: light !important; }
      html.db-reading-mode #db-reading { filter: grayscale(100%); color: #111 !important; background: transparent !important; }
      html.db-reading-mode #db-reading h1, html.db-reading-mode #db-reading h2, html.db-reading-mode #db-reading h3,
      html.db-reading-mode #db-reading h4, html.db-reading-mode #db-reading h5, html.db-reading-mode #db-reading h6 {
        color: #111 !important; opacity: 1 !important; -webkit-text-fill-color: currentColor !important;
      }
      html.db-reading-mode #db-reading, html.db-reading-mode #db-reading p, html.db-reading-mode #db-reading div,
      html.db-reading-mode #db-reading span, html.db-reading-mode #db-reading li, html.db-reading-mode #db-reading ul,
      html.db-reading-mode #db-reading ol, html.db-reading-mode #db-reading dl, html.db-reading-mode #db-reading dt,
      html.db-reading-mode #db-reading dd, html.db-reading-mode #db-reading article, html.db-reading-mode #db-reading section,
      html.db-reading-mode #db-reading main, html.db-reading-mode #db-reading header, html.db-reading-mode #db-reading footer,
      html.db-reading-mode #db-reading figure, html.db-reading-mode #db-reading figcaption, html.db-reading-mode #db-reading table,
      html.db-reading-mode #db-reading th, html.db-reading-mode #db-reading td, html.db-reading-mode #db-reading blockquote,
      html.db-reading-mode #db-reading strong, html.db-reading-mode #db-reading em, html.db-reading-mode #db-reading b,
      html.db-reading-mode #db-reading i, html.db-reading-mode #db-reading small, html.db-reading-mode #db-reading label,
      html.db-reading-mode #db-reading summary, html.db-reading-mode #db-reading details {
        -webkit-text-fill-color: currentColor !important;
      }
      html.db-reading-mode #db-reading p, html.db-reading-mode #db-reading div, html.db-reading-mode #db-reading span,
      html.db-reading-mode #db-reading li, html.db-reading-mode #db-reading ul, html.db-reading-mode #db-reading ol,
      html.db-reading-mode #db-reading dl, html.db-reading-mode #db-reading dt, html.db-reading-mode #db-reading dd,
      html.db-reading-mode #db-reading article, html.db-reading-mode #db-reading section, html.db-reading-mode #db-reading main,
      html.db-reading-mode #db-reading header, html.db-reading-mode #db-reading footer, html.db-reading-mode #db-reading figure,
      html.db-reading-mode #db-reading figcaption, html.db-reading-mode #db-reading table, html.db-reading-mode #db-reading th,
      html.db-reading-mode #db-reading td, html.db-reading-mode #db-reading blockquote, html.db-reading-mode #db-reading strong,
      html.db-reading-mode #db-reading em, html.db-reading-mode #db-reading b, html.db-reading-mode #db-reading i,
      html.db-reading-mode #db-reading small, html.db-reading-mode #db-reading label, html.db-reading-mode #db-reading summary,
      html.db-reading-mode #db-reading details {
        color: #111 !important; opacity: 1 !important;
      }
      html.db-reading-mode #db-reading div, html.db-reading-mode #db-reading section, html.db-reading-mode #db-reading article,
      html.db-reading-mode #db-reading main, html.db-reading-mode #db-reading header, html.db-reading-mode #db-reading footer,
      html.db-reading-mode #db-reading figure, html.db-reading-mode #db-reading blockquote, html.db-reading-mode #db-reading table,
      html.db-reading-mode #db-reading tr, html.db-reading-mode #db-reading th, html.db-reading-mode #db-reading td,
      html.db-reading-mode #db-reading ul, html.db-reading-mode #db-reading ol, html.db-reading-mode #db-reading li {
        background-color: transparent !important; background-image: none !important;
      }
      html.db-reading-mode #db-reading a, html.db-reading-mode #db-reading a * { color: #222 !important; opacity: 1 !important; -webkit-text-fill-color: currentColor !important; text-decoration: underline !important; }
      html.db-reading-mode #db-reading blockquote { border-left: 3px solid #999 !important; padding-left: 12px !important; color: #333 !important; opacity: 1 !important; -webkit-text-fill-color: currentColor !important; }
      html.db-reading-mode #db-reading pre, html.db-reading-mode #db-reading code { background: #eaeaea !important; color: #111 !important; opacity: 1 !important; -webkit-text-fill-color: currentColor !important; }
      html.db-reading-mode #db-reading pre code { background: transparent !important; }
      html.db-reading-mode #db-reading th, html.db-reading-mode #db-reading td { border-color: #bbb !important; }
      html.db-reading-mode #db-reading .db-reading-byline { color: #555 !important; }
      html.db-reading-mode #db-reading button[data-db-internal="1"] { color: #222 !important; background: #f5f5f5 !important; opacity: 1 !important; -webkit-text-fill-color: currentColor !important; }
      html.db-reading-mode #db-reading img { max-width: 100%; height: auto; }
      html.db-reading-mode #db-reading .db-reading-media-frame {
        display: block; box-sizing: border-box; margin: 12px 0; padding: 8px 12px;
        border: 1px dashed #999; border-radius: 6px;
        color: #555 !important; background: #f2f2f2 !important; opacity: 1 !important; -webkit-text-fill-color: currentColor !important; font-size: 13px; line-height: 1.5; font-family: system-ui, sans-serif;
        word-break: break-word;
      }
    `;
    (document.head || document.documentElement).appendChild(s);
    readingStyleEl = s;
  }
  function showReadingToast(msg) {
    try {
      const t = document.createElement("div");
      t.setAttribute("data-db-internal", "1");
      t.textContent = msg;
      t.style.cssText = "position:fixed;top:16px;left:50%;transform:translateX(-50%);background:#333;color:#fff;padding:8px 14px;border-radius:6px;z-index:2147483647;font-size:13px;pointer-events:none;";
      document.documentElement.appendChild(t);
      setTimeout(() => { try { t.remove(); } catch (e) {} }, 2500);
    } catch (e) {}
  }
  function readingMediaMode() {
    return features.imageRemove ? "remove" : (features.imageFrame ? "frame" : "show");
  }
  function clearReadingRetry() {
    if (readingRetryTimer) { try { clearTimeout(readingRetryTimer); } catch (e) {} readingRetryTimer = null; }
    readingRetryAttempts = 0;
  }
  function failReading(reason, extra, retryable, silent) {
    const d = Object.assign({ reason: String(reason || "unknown"), retryable: !!retryable }, extra || {});
    lastReadingFailReason = d.reason;
    lastReadingFailRetryable = !!retryable;
    readingDecision = { ok: false, at: Date.now(), url: location.href, reason: d.reason, retryable: !!retryable };
    logReading("fail", d.reason, Object.assign({}, extra || {}, { retryable: !!retryable }));
    if (!silent) showReadingToast("記事が見つかりません");
    return false;
  }
  const READING_BLOCKED_HOSTS = ["x.com", "twitter.com", "facebook.com", "instagram.com", "threads.net", "tiktok.com", "pinterest.com", "reddit.com"];
  const READING_SEARCH_HOSTS = ["google.com", "bing.com", "duckduckgo.com", "search.yahoo.co.jp", "yahoo.co.jp", "baidu.com", "naver.com"];
  function hostMatchesAny(host, list) {
    return list.some((d) => host === d || host.endsWith("." + d));
  }
  // Non-article pages are rejected at once, with a reason. Retrying them would
  // only waste CPU and could show reading view on a feed after later loads.
  function readingExclusionReason() {
    try {
      const url = String(location.href || "");
      const host = String(location.hostname || "").toLowerCase().replace(/^www\./, "");
      const path = String(location.pathname || "/");
      const search = String(location.search || "");
      if (/youtube\.com\/(watch|shorts|embed|live|clip)|youtu\.be\//i.test(url)) return "youtube url";
      if (host === "youtube.com" || host.endsWith(".youtube.com")) {
        if (path === "/" || path === "" || /^\/(results|feed|channel|c\/|@|playlist)/i.test(path)) return "youtube feed page";
      }
      if (hostMatchesAny(host, READING_SEARCH_HOSTS) && (/^\/(search|web|news\/search|imgres|webhp)/i.test(path) || /[?&](q|query|p|wd)=/.test(search))) return "search results page";
      if (hostMatchesAny(host, READING_BLOCKED_HOSTS)) return "excluded domain";
      if (/^\/(search|results|explore|trends)(\/|$)/i.test(path)) return "search results page";
    } catch (e) {}
    return "";
  }
  function readerableEstimate() {
    let totalChars = 0, paragraphChars = 0, longParagraphs = 0, linkChars = 0;
    try {
      const body = document.body;
      const text = body ? String(body.innerText || body.textContent || "") : "";
      totalChars = text.replace(/\s+/g, " ").trim().length;
      const ps = (body && body.querySelectorAll) ? body.querySelectorAll("p") : [];
      for (const p of ps) {
        const t = String(p.textContent || "").replace(/\s+/g, " ").trim();
        paragraphChars += t.length;
        if (t.length >= 100) longParagraphs++;
      }
      const links = (body && body.querySelectorAll) ? body.querySelectorAll("a") : [];
      for (const a of links) linkChars += String(a.textContent || "").replace(/\s+/g, " ").trim().length;
    } catch (e) {}
    return { totalChars, paragraphChars, longParagraphs, linkChars };
  }
  function enterReadingMode(silent) {
    if (!guardAlive()) return false;
    if (readingMode) return true;
    try {
      if (!document.body) return failReading("no body", { stage: "precheck" }, false, silent);
      if (typeof Readability === "undefined") return failReading("readability missing", { stage: "precheck" }, false, silent);
      // Reject non-article pages before cloning/parsing, so YouTube feeds do
      // not freeze the tab.
      const excluded = readingExclusionReason();
      if (excluded) return failReading(excluded, { stage: "exclude" }, false, silent);
      // Article text loads late on many sites (SPA hydration, lazy fetch).
      // A short body is "not ready" and gets retried, not a final rejection.
      const est = readerableEstimate();
      if (est.totalChars < 120) {
        return failReading("not ready", { stage: "precheck", chars: est.totalChars, paragraphChars: est.paragraphChars }, true, silent);
      }
      try {
        const thumbCount = document.querySelectorAll('a[href*="/watch?v="], ytd-thumbnail, a#thumbnail').length;
        if (thumbCount >= 8) return failReading("many thumbnails", { stage: "exclude", thumbnails: thumbCount }, false, silent);
        const ytImgs = document.querySelectorAll('img[src*="ytimg.com"], img[src*="youtube.com"]').length;
        if (ytImgs >= 12) return failReading("many youtube images", { stage: "exclude", images: ytImgs }, false, silent);
      } catch (e) {}
      const clone = document.cloneNode(true);
      // Restore images hidden by Level 2 so reading view can show them.
      try { clone.querySelectorAll('img').forEach((img) => { try { if (img.style) img.style.display = ''; if (img.hasAttribute && img.hasAttribute('hidden')) img.removeAttribute('hidden'); } catch (e) {} }); } catch (e) {}
      // Drop our own injected nodes so Readability sees the clean page.
      try { clone.querySelectorAll('[data-db-internal="1"]').forEach((n) => { try { n.remove(); } catch (e) {} }); } catch (e) {}
      try { clone.querySelectorAll('[data-db-text-hidden="1"]').forEach((n) => { try { n.removeAttribute("data-db-text-hidden"); } catch (e) {} }); } catch (e) {}
      const reader = new Readability(clone);
      const article = reader.parse();
      if (!article || !article.content) return failReading("no article content", { stage: "parse", bodyChars: est.totalChars }, true, silent);
      // Non-article pages (video sites, SNS feeds, search results) often give a
      // tiny or empty parse. Treat only real body text as an article.
      let plain = "";
      try {
        plain = String(article.textContent || String(article.content).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
      } catch (e) { plain = ""; }
      if (plain.length < 200) return failReading("article too short", { stage: "parse", chars: plain.length }, true, silent);
      // Reject non-article pages (video sites, feeds, search results).
      try {
        const videoCount = document.querySelectorAll("video").length;
        if (videoCount > 0 && plain.length < 500) return failReading("video page", { stage: "parse", videos: videoCount, chars: plain.length }, true, silent);
        const bodyText = ((document.body && (document.body.innerText || document.body.textContent)) || "").replace(/\s+/g, " ").trim();
        const ratio = bodyText.length ? (plain.length / bodyText.length) : 0;
        if (bodyText.length > 1200 && ratio < 0.08) return failReading("low article ratio", { stage: "parse", ratio: Math.round(ratio * 100) / 100, chars: plain.length, bodyChars: bodyText.length }, true, silent);
      } catch (e) {}
      const container = document.createElement("div");
      pendingReadingContainer = container;
      container.id = "db-reading";
      container.setAttribute("data-db-internal", "1");
      container.style.cssText = "max-width:760px;margin:0 auto;padding:32px 24px 48px;background:transparent;color:#111;font-family:Georgia,serif;line-height:1.75;font-size:17px;";
      // Give the user a way out of reading view.
      try {
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.setAttribute("data-db-internal", "1");
        closeBtn.textContent = "リーディング表示を閉じる";
        closeBtn.style.cssText = "position:sticky;top:8px;float:right;margin:0 0 12px 12px;padding:6px 12px;border:1px solid #999;border-radius:4px;background:#f5f5f5;color:#222;font-size:13px;font-family:system-ui,sans-serif;cursor:pointer;z-index:1;";
        closeBtn.addEventListener("click", (e) => {
          try {
            e.preventDefault();
            if (!guardAlive()) return;
            readingDismissedUrl = location.href;
            readingAttemptKey = "";
            clearReadingRetry();
            exitReadingMode(false);
          } catch (err) {}
        });
        container.appendChild(closeBtn);
      } catch (e) {}
      const h1 = document.createElement("h1");
      h1.style.cssText = "font-size:24px;margin:0 0 16px;line-height:1.3;";
      h1.textContent = article.title || document.title || "";
      container.appendChild(h1);
      if (article.byline) {
        const b = document.createElement("p");
        b.className = "db-reading-byline";
        b.style.cssText = "color:#666;font-size:13px;margin:0 0 20px;";
        b.textContent = article.byline;
        container.appendChild(b);
      }
      const content = document.createElement("div");
      content.innerHTML = article.content;
      const titleNorm = String(article.title || document.title || "").replace(/\s+/g, " ").trim().toLowerCase();
      // Readability wraps output in <div id="readability-page-1"> (and often
      // inner section/article/header divs), so descend through leading wrapper
      // containers to find a duplicated top heading before any body text.
      let firstHeading = null;
      let walk = content;
      for (let guard = 0; walk && guard < 12; guard++) {
        let firstEl = null;
        for (const child of Array.from(walk.childNodes)) {
          if (child.nodeType === 3) {
            if ((child.textContent || "").trim()) { walk = null; break; }
            continue;
          }
          if (child.nodeType !== 1) continue;
          if (!((child.textContent || "").trim())) continue;
          firstEl = child;
          break;
        }
        if (!walk || !firstEl) break;
        const tag = String(firstEl.tagName || "").toUpperCase();
        if (tag === "H1" || tag === "H2") { firstHeading = firstEl; break; }
        if (tag === "DIV" || tag === "ARTICLE" || tag === "SECTION" || tag === "MAIN" || tag === "HEADER") {
          walk = firstEl;
          continue;
        }
        break;
      }
      if (firstHeading && titleNorm) {
        const headingNorm = (firstHeading.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        const titleHasHeadingPrefix = headingNorm.length >= 3 &&
          [" | ", " - ", " — ", " – ", " : "].some((sep) => titleNorm.startsWith(headingNorm + sep));
        if (headingNorm && (titleNorm === headingNorm || titleHasHeadingPrefix)) firstHeading.remove();
      }
      const mediaMode = readingMediaMode();
      if (mediaMode !== "show") {
        const frameFor = (label) => {
          const span = document.createElement("span");
          span.className = "db-reading-media-frame";
          span.setAttribute("data-db-internal", "1");
          span.textContent = label;
          return span;
        };
        const altOf = (el) => {
          try {
            const img = el.tagName === "IMG" ? el : el.querySelector && el.querySelector("img");
            const raw = (img && (img.getAttribute("alt") || img.getAttribute("title"))) ||
              el.getAttribute("aria-label") || el.getAttribute("title") || "";
            return String(raw).replace(/\s+/g, " ").trim().slice(0, 120);
          } catch (e) { return ""; }
        };
        const replaceMedia = (el, label) => {
          try {
            if (mediaMode === "remove") el.remove();
            else el.replaceWith(frameFor(label));
          } catch (e) { try { el.remove(); } catch (e2) {} }
        };
        // picture first: replacing its inner img would leave sources behind.
        content.querySelectorAll("picture").forEach((el) => { const alt = altOf(el); replaceMedia(el, alt ? "[画像: " + alt + "]" : "[画像]"); });
        content.querySelectorAll("img").forEach((el) => { const alt = altOf(el); replaceMedia(el, alt ? "[画像: " + alt + "]" : "[画像]"); });
        content.querySelectorAll("svg").forEach((el) => { const alt = altOf(el); replaceMedia(el, alt ? "[図: " + alt + "]" : "[図]"); });
        content.querySelectorAll("video, iframe, canvas, object, embed").forEach((el) => replaceMedia(el, el.tagName === "VIDEO" ? "[動画]" : "[埋め込み]"));
        // Inline background images would otherwise survive inside the article.
        content.querySelectorAll('[style*="background"]').forEach((el) => {
          try { el.style.backgroundImage = "none"; } catch (e) {}
        });
      }
      container.appendChild(content);

      // Detach the original children and keep them as live nodes.
      readingScrollY = window.scrollY || 0;
      readingSavedNodes = [];
      while (document.body.firstChild) readingSavedNodes.push(document.body.removeChild(document.body.firstChild));
      ensureReadingStyle();
      document.body.appendChild(container);
      readingContainer = container;
      pendingReadingContainer = null;
      syncHtmlClass("db-reading-mode", true);
      readingMode = true;
      syncTextFilter(textFilterSnapshot, true, appliedEffectiveLevel, effectivePath);
      readingMediaModeApplied = mediaMode;
      readingUrl = location.href;
      window.scrollTo(0, 0);
      lastReadingFailReason = "";
      lastReadingFailRetryable = false;
      readingDecision = { ok: true, at: Date.now(), url: location.href, reason: "ok" };
      logReading("start", "ok", { chars: plain.length, mediaMode: mediaMode, retryAttempts: readingRetryAttempts });
      return true;
    } catch (e) {
      // Never leave flag/container/class desynced after a failed entry: a
      // leftover #db-reading over a detached body makes the page unclickable.
      try { if (pendingReadingContainer && pendingReadingContainer.parentNode) pendingReadingContainer.remove(); } catch (e2) {}
      pendingReadingContainer = null;
      restoreReadingNodes();
      readingMode = false;
      readingUrl = "";
      try { document.documentElement.classList.remove("db-reading-mode"); } catch (e2) {}
      return failReading("exception: " + (e && e.message ? e.message : e), { stage: "exception" }, false, silent);
    }
  }

  function restoreReadingNodes() {
    try {
      if (readingContainer && readingContainer.parentNode) readingContainer.parentNode.removeChild(readingContainer);
      readingContainer = null;
      if (readingSavedNodes) {
        const nodes = readingSavedNodes;
        readingSavedNodes = null;
        const ref = document.body && document.body.firstChild ? document.body.firstChild : null;
        for (const n of nodes) { try { document.body.insertBefore(n, ref); } catch (e) { try { document.body.appendChild(n); } catch (e2) {} } }
      }
    } catch (e) {}
  }

  function exitReadingMode(discard) {
    if (!readingMode) {
      // Flag/DOM desync (e.g. an earlier instance entered reading view):
      // a leftover #db-reading would keep covering the page after MAX.
      try {
        document.querySelectorAll("#db-reading").forEach((n) => { try { n.remove(); } catch (e) {} });
        if (document.documentElement && document.documentElement.classList) document.documentElement.classList.remove("db-reading-mode");
        if (readingSavedNodes && document.body) {
          const nodes = readingSavedNodes;
          readingSavedNodes = null;
          const ref = document.body.firstChild || null;
          for (const n of nodes) { try { if (!n.isConnected) document.body.insertBefore(n, ref); } catch (e) {} }
        }
      } catch (e) {}
      return;
    }
    try {
      if (readingContainer && readingContainer.parentNode) readingContainer.parentNode.removeChild(readingContainer);
      readingContainer = null;
      if (readingSavedNodes) {
        // Always restore the detached originals, discard or not. The old
        // discard path dropped them whenever body had any element child
        // (a modal/toast the SPA appended while reading), permanently
        // deleting the app root. Restoring next to newer nodes can at
        // worst duplicate a fragment; discarding kills the page.
        const nodes = readingSavedNodes;
        readingSavedNodes = null;
        const ref = document.body && document.body.firstChild ? document.body.firstChild : null;
        for (const n of nodes) { try { if (!n.isConnected) document.body.insertBefore(n, ref); } catch (e) { try { document.body.appendChild(n); } catch (e2) {} } }
      } else {
        readingSavedNodes = null;
      }
    } catch (e) {}
    // Drop duplicate/stray reading containers, not just the tracked one.
    try { document.querySelectorAll("#db-reading").forEach((n) => { try { n.remove(); } catch (e) {} }); } catch (e) {}
    document.documentElement.classList.remove("db-reading-mode");
    readingMode = false;
    syncTextFilter(textFilterSnapshot, false, appliedEffectiveLevel, effectivePath);
    readingUrl = "";
    logReading("end", discard ? "discard" : "restore");
    readingAttemptKey = "";
    try { if (!discard) window.scrollTo(0, readingScrollY); } catch (e) {}
  }

  // Try reading view once for the current URL/media mode. Failures with a
  // retryable reason (content still loading) schedule the next attempt.
  function attemptReadingEntry(activeNow, source) {
    if (!guardAlive()) return false;
    if (!activeNow && !(enabled && levelDrivenPath() && appliedEffectiveLevel >= 3)) return false;
    if (readingMode || readingDismissedUrl === location.href) return false;
    const ok = enterReadingMode(true);
    if (ok) { clearReadingRetry(); return true; }
    const reason = lastReadingFailReason || "unknown";
    const retryable = !!lastReadingFailRetryable;
    logReading("attempt", reason, { source: source || "apply", attempt: readingRetryAttempts + 1, retryable: retryable });
    if (!retryable) { clearReadingRetry(); return false; }
    if (readingRetryAttempts >= READING_RETRY_DELAYS.length) {
      logReading("give_up", reason, { attempts: readingRetryAttempts });
      return false;
    }
    const delay = READING_RETRY_DELAYS[readingRetryAttempts];
    readingRetryAttempts++;
    scheduleReadingRetry(delay, location.href);
    return false;
  }
  function scheduleReadingRetry(delay, url) {
    if (readingRetryTimer) { try { clearTimeout(readingRetryTimer); } catch (e) {} }
    readingRetryTimer = setTimeout(() => {
      readingRetryTimer = null;
      try {
        if (!guardAlive()) return;
        if (!enabled || !levelDrivenPath() || appliedEffectiveLevel < 3) return;
        if (readingMode || readingDismissedUrl === location.href) return;
        if (location.href !== url) return;
        // A newer apply (level/media change) owns its own attempts.
        if (readingAttemptKey !== url + "\n" + readingMediaMode()) return;
        // Do not switch to reading view while the user is interacting.
        if (Date.now() - lastUserInteractionAt < 2500) {
          scheduleReadingRetry(Math.max(0, 2500 - (Date.now() - lastUserInteractionAt)) + 50, url);
          return;
        }
        attemptReadingEntry(false, "retry");
      } catch (e) {}
    }, delay);
  }

  // Flag/DOM desync in either direction leaves the page covered or blank:
  // readingMode on but its container gone (site removed it), or readingMode
  // off but a stray #db-reading / detached saved body remains. Checked on
  // every processPending pass and on the 3s interval; both checks are cheap
  // (isConnected / getElementById) when nothing is wrong.
  function healReadingDesync() {
    try {
      if (readingMode) {
        if (!readingContainer || !readingContainer.isConnected) exitReadingMode(false);
      } else if (document.getElementById("db-reading") || readingSavedNodes) {
        cleanupResidualBlockers();
      }
    } catch (e) {}
  }

  // ---------- Init ----------
  setupMediaInteraction();
  setupScrollTracking();
  setupShortsBlock();
  setupScrollStop();

  // SPA navigation: re-classify (debounced) when the URL or title changes.
  let spaTimer = null;
  function scheduleReclassify() {
    if (!guardAlive()) return;
    if (spaTimer) clearTimeout(spaTimer);
    spaTimer = setTimeout(() => { spaTimer = null; applySettings(); }, 600);
  }
  function wrapPushState() {
    contentNavHook = scheduleReclassify;
    try { self.__dbContentNavHook = contentNavHook; } catch (e) {}
    try {
      if (history.pushState && history.pushState.__dbWrapped) return;
      const orig = history.pushState;
      const wrappedPush = function () {
        const r = orig.apply(this, arguments);
        try { const h = self.__dbContentNavHook; if (typeof h === "function") h(); } catch (e) {}
        return r;
      };
      wrappedPush.__dbWrapped = true;
      history.pushState = wrappedPush;
      const origR = history.replaceState;
      const wrappedReplace = function () {
        const r = origR.apply(this, arguments);
        try { const h = self.__dbContentNavHook; if (typeof h === "function") h(); } catch (e) {}
        return r;
      };
      wrappedReplace.__dbWrapped = true;
      history.replaceState = wrappedReplace;
    } catch (e) {}
  }
  wrapPushState();
  window.addEventListener("popstate", scheduleReclassify);
  // SPA navigation in the page's main world does not trigger the isolated
  // world's history hooks, so poll location.href instead.
  let lastHref = location.href;
  hrefPollTimer = setInterval(() => {
    if (!guardAlive()) return;
    try {
      if (location.href !== lastHref) {
        lastHref = location.href;
        scheduleReclassify();
      }
    } catch (e) {}
  }, 1000);
  try {
    const titleEl = document.querySelector("title");
    if (titleEl) {
      titleObserver = new MutationObserver(() => scheduleReclassify());
      titleObserver.observe(titleEl, { childList: true, subtree: true, characterData: true });
    }
  } catch (e) {}

  if (isTopFrame()) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => {
        if (!guardAlive()) return;
        applySettings();
        startObserver();
        setupPlayBlock();
      });
    } else {
      applySettings();
      startObserver();
      setupPlayBlock();
    }
  }

  // bfcache restore must re-read storage; otherwise a level lowered while the
  // page was hidden stays stale on screen.
  try {
    window.addEventListener("pageshow", (ev) => {
      if (!guardAlive()) return;
      if (ev && ev.persisted) bfcacheRestoreAt = Date.now();
      lastSettingsSignature = "";
      try { applySettings({ immediate: true }); } catch (e) {}
    });
  } catch (e) {}

  // The popup asks for live state, so its numbers always match this tab.
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!guardAlive()) return;
      if (!msg) return;
      // Only the top frame answers: iframe content scripts must not race the
      // popup's frameId 0 message and answer with their own state.
      if (!isTopFrame()) return;
      if (msg.type === "db-get-debug") {
        try { sendResponse({ ok: true, build: DB_BUILD, info: getDebugInfo(), url: location.href, readingMode: readingMode }); } catch (e) { sendResponse({ ok: false, build: DB_BUILD, error: String(e && e.message ? e.message : e) }); }
        return;
      }
      if (msg.type === "db-apply-settings") {
        // Ack synchronously, then apply behind it. Chrome closes the message
        // channel as soon as the listener returns without calling
        // sendResponse or returning true: answering later from a promise
        // dropped the reply, so the popup treated a live tab as dead,
        // re-injected content.js and finally tore the instance down with
        // emergencyCleanup -- leaving the tab with no active effects at all.
        // The popup re-reads debug state after this ack.
        try { sendResponse({ ok: true, build: DB_BUILD, queued: true, readingMode: readingMode }); } catch (e) {}
        try { applySettings({ invalidateClassifier: true, fromUser: true, immediate: true }).catch(() => {}); } catch (e) {}
        return;
      }
      if (msg.type === "db-reading-state") {
        sendResponse({ ok: true, build: DB_BUILD, readingMode: readingMode });
        return;
      }
    });
  } catch (e) {}

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (!guardAlive()) return;
      if (area !== "local") return;
      if (changes.enabled || changes.globalLevel || changes.siteOverrides || changes.siteOverrideExpiry || changes.siteCustomSettings || changes.disabledSites || changes.siteCustomModes || changes.escapeOverrides || changes.blockedDomains || changes.classifierMode || changes.mode || changes.customSettings || changes.textFilterEnabled || changes.textFilterPreset ||
          changes.adaptionApiKey || changes.adaptionModel || changes.adaptionStackId || changes.model || changes.stackId) {
        applySettings({ invalidateClassifier: true, fromUser: true, immediate: true });
      }
    });
  } catch (e) {}

  // Orphaned content scripts (after an extension reload) must not keep the
  // mono membrane. Poll the extension context and remove it when gone.
  try {
    orphanPollTimer = setInterval(() => {
      if (!guardAlive()) return;
      selfHealMonoResidual("interval");
      healReadingDesync();
    }, 3000);
  } catch (e) {}
})();
