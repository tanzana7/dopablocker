// content.js - applies dopamine-blocking measures to the DOM.
// Responsive on large SPAs: chunked processing, throttled observer, queued mutations.
(function () {
  "use strict";

  function isTopFrame(){ try { return window.top === window.self; } catch(e){ return false; } }

  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : (typeof v === "number" ? v : fb));
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const levelForHost = (o, h, g) => (S.levelForHost ? S.levelForHost(o, h, g) : g);
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));
  const mergeCustomSettings = (g, s) => (S.mergeCustomSettings ? S.mergeCustomSettings(g, s) : (Object.assign({}, normalizeCustomSettings(g), s || {})));

  const CHUNK_SIZE = 120;
  const THROTTLE_MS = 120;
  // Self-heal limits: a site that deletes our nodes must not cause a loop.
  const MAX_MONO_READDS = 5;
  const MONO_READD_INTERVAL_MS = 1000;
  const MAX_STYLE_READDS = 5;

  let enabled = true;
  let globalLevel = 1;
  let siteOverrides = {};
  let blockedDomains = [];
  let classifierMode = "rule";
  let mode = "level"; // "level" | "custom"
  let customSettings = {};
  let siteCustomSettings = {};
  let features = { mono:false, favicon:false, animStop:false, imageFrame:false, imageRemove:false, mediaMute:false, shortsBlock:false, videoCanvasBlock:false, webglDisable:false };
  let readingMode = false;
  let readingImages = true;
  let readingImagesApplied = true;
  let readingUrl = "";
  let readingAttemptKey = "";
  let lastFeatures = { mono:false, favicon:false, animStop:false, imageFrame:false, imageRemove:false, mediaMute:false, shortsBlock:false, videoCanvasBlock:false, webglDisable:false };

  let currentLevel = 0;
  let userLevel = 0;
  let appliedEffectiveLevel = 0;
  let lastSettingsSignature = "";
  let classifierResult = { level: 0, reasons: ["not run"] };
  let modelRequestOk = false;
  let activeApplyGen = 0;

  let isProcessing = false;
  let processTimer = null;
  let processQueued = false;
  let lastProcessTime = 0;

  const pendingRoots = new Set();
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
  let imagePlaceholdersRemoved = false;
  let insertedFaviconLink = null;
  const PRUNE_INTERVAL_MS = 10000;
  let lastPruneAt = 0;

  // ---------- Restore state (undo a level drop without a reload) ----------
  // WeakMap: element -> original inline style attribute (null = none).
  const originalStyle = new WeakMap();
  // Elements whose inline style we changed to hide them.
  const modifiedElements = new Set();
  const hiddenByLevel2 = new Set(); // small images hidden at Level 2
  const hiddenByLevel3 = new Set(); // canvas/video hidden at Level 3 (MAX)
  const hiddenByLevel4 = new Set(); // images/icons/svg hidden at MAX (3)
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
      try {
        chrome.storage.local.get(keys, (res) => {
          if (chrome.runtime.lastError) { storageLastError = chrome.runtime.lastError.message || String(chrome.runtime.lastError); resolve({}); return; }
          storageLastError = null;
          resolve(res || {});
        });
      } catch (e) {
        storageLastError = String(e && e.message ? e.message : e);
        resolve({});
      }
    });
  }

  function setLevelAttr(level) {
    try {
      document.documentElement.setAttribute("data-dopamine-level", String(level));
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
  function ensureStyle() {
    if (document.getElementById("db-style")) return;
    if (styleReAdds >= MAX_STYLE_READDS) return;
    styleReAdds++;
    const s = document.createElement("style");
    s.id = "db-style";
    s.setAttribute("data-db-internal", "1");
    s.textContent = `
      html.db-no-anim img, html.db-no-anim video, html.db-no-anim canvas,
      html.db-no-anim svg, html.db-no-anim picture {
        animation: none !important;
      }
      html.db-no-anim [style*="animation"] {
        animation: none !important;
      }
      .db-mono-overlay {
        position: fixed; inset: 0; z-index: 2147483647;
        pointer-events: none; background: transparent;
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
      html.db-max [class*="icon"], html.db-max i[class*="fa"] {
        display: none !important;
      }
      html.db-max * { background-image: none !important; }
      /* Reading view built inside MAX keeps its images visible. */
      html.db-max #db-reading img, html.db-max #db-reading svg {
        display: inline-block !important;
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
    html.classList.toggle("db-no-anim", !!features.animStop);
    html.classList.toggle("db-mono", !!features.mono);
    html.classList.toggle("db-max", !!features.imageRemove);
    html.classList.toggle("db-mono-root", !!features.mono && !backdropFilterSupported());
    const lvl = features.webglDisable ? 3 : (features.imageRemove ? 3 : (features.imageFrame || features.mediaMute ? 2 : (features.mono ? 1 : 0)));
    setLevelAttr(lvl);
    updateMonoOverlay(features.mono ? 1 : 0);
    try {
      document.documentElement.setAttribute("data-dopamine-webgl", features.webglDisable ? "1" : "0");
    } catch (e) {}
  }

  // ---------- Favicon replacement ----------
  function blankFavicon(link) {
    if (!link || isInternal(link)) return;
    const currentHref = (function () { try { return link.getAttribute("href"); } catch (e) { return null; } })();
    if (!faviconOriginals.has(link)) {
      let snapshot = null;
      try { snapshot = link.cloneNode(false); } catch (e) { snapshot = null; }
      faviconOriginals.set(link, { snapshot: snapshot, originalHref: currentHref });
    } else {
      const entry = faviconOriginals.get(link);
      // Refresh snapshot if the site changed the favicon since we last blanked.
      if (entry && currentHref && currentHref !== BLANK_FAVICON && currentHref !== entry.originalHref) {
        let snapshot = null;
        try { snapshot = link.cloneNode(false); } catch (e) { snapshot = null; }
        faviconOriginals.set(link, { snapshot: snapshot, originalHref: currentHref });
      }
    }
    try {
      if (link.getAttribute("href") !== BLANK_FAVICON) link.href = BLANK_FAVICON;
    } catch (e) {}
  }

  // Runs on every pass while the favicon feature is on: a SPA can swap the
  // icon later, and that link must be blanked again.
  function replaceFavicons() {
    if (!features.favicon) return;
    try {
      document.querySelectorAll('link[rel*="icon"]').forEach((link) => { blankFavicon(link); });
      if (insertedFaviconLink && !insertedFaviconLink.isConnected) insertedFaviconLink = null;
      if (!document.querySelector('link[rel*="icon"]') && !insertedFaviconLink) {
        const l = document.createElement("link");
        l.rel = "icon";
        l.setAttribute("data-db-internal", "1");
        l.href = BLANK_FAVICON;
        (document.head || document.documentElement).appendChild(l);
        insertedFaviconLink = l;
      }
    } catch (e) {}
  }

  function syncFaviconWatch() {
    if (features.favicon && enabled) {
      if (!faviconWatchTimer) {
        faviconWatchTimer = setInterval(() => { try { replaceFavicons(); } catch (e) {} }, 1000);
      }
    } else if (faviconWatchTimer) {
      clearInterval(faviconWatchTimer);
      faviconWatchTimer = null;
    }
  }

  function updateMonoOverlay(level) {
    const id = "db-mono-overlay";
    let el = document.getElementById(id);
    if (level < 1) {
      if (el) el.remove();
      // A deliberate removal is not a self-heal attempt.
      monoReAdds = 0;
      lastMonoReAddAt = 0;
      return;
    }
    if (el) return;

    // Limited self-heal: at most MAX_MONO_READDS attempts, 1 per second.
    const now = Date.now();
    if (monoReAdds > 0) {
      if (monoReAdds >= MAX_MONO_READDS) return;
      if (now - lastMonoReAddAt < MONO_READD_INTERVAL_MS) return;
    }
    monoReAdds++;
    lastMonoReAddAt = now;

    el = document.createElement("div");
    el.id = id;
    el.className = "db-mono-overlay";
    el.setAttribute("data-db-internal", "1");
    // Append under <html>, not <body>: X's React root re-renders body children,
    // but the root element's own children stay.
    const root = document.documentElement || document.body;
    if (root) root.appendChild(el);
  }

  // ---------- Media handling ----------
  // A play that starts soon after a click or key press on the player itself (or
  // a wrapper of it) is user playback. Everything else is stopped.
  const GESTURE_WINDOW_MS = 1500;
  const GESTURE_ANCESTOR_DEPTH = 3;
  let gestureTarget = null;
  let gestureAt = 0;
  let lastKeydownAt = 0;

  function markGesture(e) {
    const t = e && e.target;
    if (!t || t.nodeType !== 1) return;
    const tag = (t.tagName || "").toLowerCase();
    // Ignore input fields: typing there must not allow autoplay.
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (t.isContentEditable) return;
    gestureTarget = t;
    gestureAt = Date.now();
    const type = e && e.type;
    if (type === "keydown") lastKeydownAt = Date.now();
    // A click on a link that navigates (e.g. a video thumbnail) allows
    // autoplay on the destination page for a short time.
    if (type === "click") {
      let node = t;
      for (let i = 0; node && i < 6; i++, node = node.parentElement) {
        if (node.nodeType !== 1) continue;
        if ((node.tagName || "").toUpperCase() === "A" && node.getAttribute("href")) {
          return;
        }
      }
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
    if (Date.now() - lastKeydownAt < GESTURE_WINDOW_MS) return true;
    if (!gestureTarget || !gestureAt) return false;
    if (Date.now() - gestureAt > GESTURE_WINDOW_MS) return false;
    try {
      const tag = (gestureTarget.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return false;
      if (gestureTarget.isContentEditable) return false;
      if (gestureTarget === media) return true;
      if (media.contains(gestureTarget)) return true;
      let node = media.parentElement;
      for (let i = 0; node && i < GESTURE_ANCESTOR_DEPTH; i++, node = node.parentElement) {
        const ntag = (node.tagName || "").toLowerCase();
        if (ntag === "body" || ntag === "html") break;
        if (node.contains(gestureTarget)) return true;
      }
    } catch (e) {}
    return false;
  }

  function setupPlayBlock() {
    document.addEventListener("play", function (e) {
      if (!features.mediaMute) return;
      const t = e.target;
      if (!t || (t.tagName !== "VIDEO" && t.tagName !== "AUDIO")) return;
      if (isUserPlayback(t)) {
        // The user started playback: restore the original muted state.
        try {
          const orig = mediaOriginalMuted.get(t);
          t.muted = (orig === undefined ? false : orig);
        } catch (err) {}
        mutedElements.delete(t);
        return;
      }
      try { t.pause(); } catch (err) {}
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
  function selectorFor(level) {
    const parts = [];
    if (features.imageFrame || features.imageRemove) parts.push("img");
    if (features.imageRemove) parts.push("svg");
    if (features.mediaMute) parts.push("audio");
    if (features.mediaMute || features.videoCanvasBlock) parts.push("video");
    if (features.videoCanvasBlock) parts.push("canvas");
    return parts.join(", ");
  }

  function doneLevel(el) {
    return processedLevels.get(el) || 0;
  }

  function insideReading(el) {
    return !!(readingMode && readingContainer && el && readingContainer.contains(el));
  }

  function collectCandidates(root) {
    const sel = selectorFor();
    if (!sel) return [];
    const lvl = currentLevelSynthetic();
    const out = [];
    try {
      if (root.matches && root.matches(sel) && !isInternal(root) && !insideReading(root) && doneLevel(root) < lvl) out.push(root);
      if (root.querySelectorAll) {
        root.querySelectorAll(sel).forEach((el) => {
          if (!isInternal(el) && !insideReading(el) && doneLevel(el) < lvl) out.push(el);
        });
      }
    } catch (e) {}
    return out;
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

  function cardInfo(node) {
    const info = { images: 0, label: "", at: Date.now() };
    try { info.images = node.querySelectorAll("img").length; } catch (e) { info.images = 0; }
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
    label = labelFromAncestors(el);
    if (label) return label;
    return "[image]";
  }

  // ---------- Placeholders ----------
  function addPlaceholder(el, ph) {
    placeholderOf.set(el, ph);
    placeholderOwner.set(ph, el);
    createdPlaceholders.add(ph);
    el.parentNode && el.parentNode.insertBefore(ph, el);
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
    if (!el || !el.isConnected) return;
    if (!originalStyle.has(el)) return;
    const v = originalStyle.get(el);
    try {
      if (v === null || v === undefined) el.removeAttribute("style");
      else el.setAttribute("style", v);
    } catch (e) {}
    originalStyle.delete(el);
  }
  function hideElement(el, bucket) {
    if (!el) return;
    saveStyle(el);
    modifiedElements.add(el);
    if (bucket) bucket.add(el);
    try { el.style.display = "none"; } catch (e) {}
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

  // The Set holds strong references. Drop boxes that a SPA threw away.
  function prunePlaceholders() {
    for (const ph of Array.from(createdPlaceholders)) {
      if (ph.isConnected) continue;
      const owner = placeholderOwner.get(ph);
      createdPlaceholders.delete(ph);
      placeholderOwner.delete(ph);
      if (owner && placeholderOf.get(owner) === ph) placeholderOf.delete(owner);
      // If the site removed our placeholder but the owner is still hidden,
      // restore its style so it does not stay invisible.
      if (owner && owner.isConnected && originalStyle.has(owner) && !features.imageFrame && !features.imageRemove && !features.videoCanvasBlock) {
        restoreStyle(owner);
      }
    }
  }

  function pruneAll() {
    try {
      // Keep restore info (hiddenBy*, mutedElements, modifiedElements,
      // transformedElements, mediaOriginal*) for disconnected elements until
      // they reconnect. Only drop pending roots and placeholders here.
      for (const el of Array.from(pendingRoots)) {
        if (!el || !el.isConnected) pendingRoots.delete(el);
      }
      for (const ph of Array.from(createdPlaceholders)) {
        if (!ph || !ph.isConnected) {
          createdPlaceholders.delete(ph);
          placeholderOwner.delete(ph);
        }
      }
      for (const [link, entry] of Array.from(faviconOriginals)) {
        if (!link || !link.isConnected) faviconOriginals.delete(link);
      }
      if (insertedFaviconLink && !insertedFaviconLink.isConnected) insertedFaviconLink = null;
    } catch (e) {}
  }

  function restoreDisconnected() {
    try {
      if (!features.imageFrame) {
        for (const el of Array.from(hiddenByLevel2)) {
          if (el && el.isConnected) { restoreStyle(el); hiddenByLevel2.delete(el); }
        }
      }
      if (!features.imageRemove) {
        for (const el of Array.from(hiddenByLevel4)) {
          if (el && el.isConnected) { restoreStyle(el); hiddenByLevel4.delete(el); }
        }
      }
      if (!features.videoCanvasBlock) {
        for (const el of Array.from(hiddenByLevel3)) {
          if (el && el.isConnected) { restoreStyle(el); hiddenByLevel3.delete(el); }
        }
      }
      if (!features.mediaMute) {
        for (const el of Array.from(mutedElements)) {
          if (!el || !el.isConnected) continue;
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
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
    try { return (el.getAttribute("src") || "") + "\n" + (el.getAttribute("alt") || "") + "\n" + (el.getAttribute("aria-label") || ""); } catch (e) { return ""; }
  }
  function updatePlaceholder(el) {
    const ph = placeholderOf.get(el);
    if (!ph) return;
    const key = placeholderKey(el);
    if (lastPlaceholderKey.get(el) === key) return;
    lastPlaceholderKey.set(el, key);
    try {
      const label = imageLabel(el);
      ph.textContent = label;
      ph.setAttribute("aria-label", label);
      const rect = el.getBoundingClientRect();
      const attrW = parseFloat(el.getAttribute("width"));
      const attrH = parseFloat(el.getAttribute("height"));
      const w = rect.width > 0 ? rect.width : (isFinite(attrW) ? attrW : 0);
      const h = rect.height > 0 ? rect.height : (isFinite(attrH) ? attrH : 0);
      if (w > 0) ph.style.width = Math.round(w) + "px";
      if (h >= 32) ph.style.minHeight = Math.round(h) + "px";
    } catch (e) {}
  }

  function transformEl(el, level) {
    if (!el || isInternal(el)) return;
    const tag = (el.tagName || "").toUpperCase();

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
        removePlaceholder(el);
        hideElement(el, hiddenByLevel4);
      } else if (features.imageFrame) {
        // Never insert a second box for the same image (Level 2 -> 3 -> 2).
        if (placeholderOf.get(el)) {
          markProcessed(el, level);
          return;
        }
        try {
          const rect = el.getBoundingClientRect();
          const attrW = parseFloat(el.getAttribute("width"));
          const attrH = parseFloat(el.getAttribute("height"));
          const w = rect.width > 0 ? rect.width : (isFinite(attrW) ? attrW : 0);
          const h = rect.height > 0 ? rect.height : (isFinite(attrH) ? attrH : 0);

          hideElement(el, hiddenByLevel2);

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
            const rect = el.getBoundingClientRect();
            const attrW = parseFloat(el.getAttribute("width"));
            const attrH = parseFloat(el.getAttribute("height"));
            const w = rect.width > 0 ? Math.round(rect.width) : (isFinite(attrW) ? Math.round(attrW) : 100);
            const h = rect.height > 0 ? Math.round(rect.height) : (isFinite(attrH) ? Math.round(attrH) : 40);
            const ph = document.createElement("div");
            ph.className = "db-placeholder";
            ph.setAttribute("data-db-internal", "1");
            ph.textContent = "[video blocked]";
            ph.setAttribute("role", "img");
            ph.setAttribute("aria-label", "video blocked");
            ph.style.width = (w > 0 ? w : 100) + "px";
            ph.style.minHeight = (h > 0 ? h : 40) + "px";
            hideElement(el, hiddenByLevel3);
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
          if (!el.paused && !isUserPlayback(el)) el.pause();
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
          if (!el.paused && !isUserPlayback(el)) el.pause();
        } catch (e) {}
      }
    } else if (tag === "CANVAS") {
      if (features.videoCanvasBlock) {
        if (!placeholderOf.get(el)) {
          try {
            const rect = el.getBoundingClientRect();
            // Display size first: width/height attributes are bitmap pixels and
            // can be far larger than the box on screen.
            const cw = rect.width > 0 ? Math.round(rect.width) : (el.width || 100);
            const ch = rect.height > 0 ? Math.round(rect.height) : (el.height || 40);
            hideElement(el, hiddenByLevel3);
            const ph = document.createElement("div");
            ph.className = "db-placeholder";
            ph.setAttribute("data-db-internal", "1");
            ph.textContent = "[canvas]";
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
        hideElement(el, hiddenByLevel4);
      }
    }

    if (level > done) markProcessed(el, level);
    else transformedElements.add(el);
  }

  // ---------- Process pending roots ----------
  function processPending() {
    if (isProcessing) {
      processQueued = true;
      return;
    }
    isProcessing = true;
    // Do not run heavy DOM work while the user is scrolling, unless a user
    // action requested an immediate apply.
    if (!forceProcessNow && Date.now() < scrollingUntil) {
      isProcessing = false;
      processQueued = true;
      scheduleProcess();
      return;
    }
    try {
      ensureStyle();
      applyClasses();


      const anyFeature = features.mono || features.favicon || features.animStop || features.imageFrame || features.imageRemove || features.mediaMute || features.shortsBlock || features.videoCanvasBlock || features.webglDisable;
      if (!anyFeature && !enabled) {
        isProcessing = false;
        forceProcessNow = false;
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

      // The same image can sit under several pending roots. Dedupe so one pass
      // cannot loop on the same elements forever.
      const all = [];
      const seen = new Set();
      for (const root of roots) {
        if (!root || !root.isConnected) continue;
        for (const el of collectCandidates(root)) {
          if (seen.has(el) || doneLevel(el) >= currentLevel) continue;
          seen.add(el);
          all.push(el);
        }
      }

      const todo = all.slice(0, CHUNK_SIZE);
      for (const el of todo) {
        try { transformEl(el, currentLevelSynthetic()); } catch (e) {}
      }


      // Requeue only connected roots, and only while work is really left.
      if (all.length > todo.length) {
        roots.forEach((r) => { if (r && r.isConnected) pendingRoots.add(r); });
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

    if (processQueued || pendingRoots.size > 0) {
      processQueued = false;
      scheduleProcess();
    } else {
      forceProcessNow = false;
    }
  }

  let scrollingUntil = 0;
  let forceProcessNow = false;

  function scheduleProcess() {
    if (processTimer) return;
    const now = Date.now();
    const delay = Math.max(0, THROTTLE_MS - (now - lastProcessTime), scrollingUntil - now);
    processTimer = setTimeout(() => {
      processTimer = null;
      if (isProcessing) {
        processQueued = true;
        return;
      }
      lastProcessTime = Date.now();
      processPending();
    }, delay);
  }

  function enqueueRoot(root) {
    if (!root || root.nodeType !== 1 || isInternal(root)) return;
    pendingRoots.add(root);
    scheduleProcess();
  }

  // ---------- MutationObserver ----------
  let observer = null;
  // Best-effort shadow DOM coverage: observe open shadow roots when attached.
  function observeShadowRoot(root) {
    if (!root || root.__dbObserved) return;
    root.__dbObserved = true;
    try {
      const o = new MutationObserver((mutations) => {
        let has = false;
        for (const m of mutations) {
          if (m.type !== "childList") continue;
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && !isInternal(n)) { pendingRoots.add(n); has = true; }
          }
        }
        if (has) scheduleProcess();
      });
      o.observe(root, { childList: true, subtree: true });
    } catch (e) {}
  }
  try {
    const origAttach = Element.prototype.attachShadow;
    if (origAttach) {
      Element.prototype.attachShadow = function (init) {
        const r = origAttach.call(this, init);
        try { observeShadowRoot(r); } catch (e) {}
        return r;
      };
    }
  } catch (e) {}
  function startObserver() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      const anyFeatureNow = features.mono || features.favicon || features.animStop || features.imageFrame || features.imageRemove || features.mediaMute || features.videoCanvasBlock || features.webglDisable;
    if (!anyFeatureNow) return;

      let hasRelevant = false;
      let selfHealNeeded = false;
      for (const m of mutations) {
        if (m.type === "attributes") {
          const t = m.target;
          if (t && t.nodeType === 1 && !isInternal(t)) {
            // Keep placeholder label/size in sync with src/alt/aria changes.
            if (placeholderOf.get(t)) {
              try { updatePlaceholder(t); } catch (e) {}
            }
            pendingRoots.add(t.parentNode || t);
            hasRelevant = true;
          }
          continue;
        }
        if (m.type !== "childList") continue;
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1 || isInternal(n)) continue;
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
      scheduleProcess();
    });
    try {
      // Only childList: watching the style attribute fired on every animation
      // frame and on our own display:none, which kept the queue busy.
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src", "alt", "aria-label", "title", "width", "height"],
      });
    } catch (e) {}
  }

  // ---------- Classifier ----------
  const classifierInflight = new Map();
  function cacheKey() {
    try { return hostname() + "\u0000" + (document.title || ""); } catch (e) { return hostname(); }
  }
  async function sessionGet(keys) {
    return new Promise((resolve) => {
      try { chrome.storage.session.get(keys, (r) => resolve(r || {})); } catch (e) { resolve({}); }
    });
  }
  async function sessionSet(obj) {
    return new Promise((resolve) => {
      try { chrome.storage.session.set(obj, () => resolve()); } catch (e) { resolve(); }
    });
  }
  async function runClassifier(gen) {
    const myGen = (typeof gen === "number") ? gen : activeApplyGen;
    try {
      const counts = {
        images: document.querySelectorAll("img").length,
        videos: document.querySelectorAll("video").length,
        canvases: document.querySelectorAll("canvas").length,
      };
      if (classifierMode === "model") {
        const key = cacheKey();
        // Cache for 10 minutes (success only).
        const all = await sessionGet(["clsCache"]);
        const cache = (all && all.clsCache) || {};
        const c = cache[key];
        if (c && Date.now() - c.at < 10 * 60 * 1000) {
          if (myGen !== activeApplyGen) return;
          classifierResult = { level: c.level, reasons: ["cached model result"] };
          modelRequestOk = true;
          // update modelCaps (single object) without all-keys read
          try {
            const mc = await sessionGet(["modelCaps"]);
            const caps = (mc && mc.modelCaps) || {};
            caps[hostname()] = { level: c.level, at: c.at };
            await sessionSet({ modelCaps: caps });
          } catch (e) {}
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
          // Cache only on success. Also keep a per-host cap so the site
          // blocker can match the effective (capped) level.
            try {
            const at = Date.now();
            // clsCache single object with cleanup + limit
            const cRes = await sessionGet(["clsCache"]);
            const clsCache = (cRes && cRes.clsCache) || {};
            clsCache[key] = { level: lvl, at: at };
            // cleanup expired + limit
            const now = Date.now();
            const keys = Object.keys(clsCache);
            for (const k of keys) {
              if (!clsCache[k] || now - clsCache[k].at > 10 * 60 * 1000) delete clsCache[k];
            }
            const remaining = Object.keys(clsCache);
            if (remaining.length > 100) {
              remaining.sort((a, b) => (clsCache[a].at || 0) - (clsCache[b].at || 0));
              for (let i = 0; i < remaining.length - 100; i++) delete clsCache[remaining[i]];
            }
            // modelCaps single object
            const mRes = await sessionGet(["modelCaps"]);
            const modelCaps = (mRes && mRes.modelCaps) || {};
            modelCaps[hostname()] = { level: lvl, at: at };
            // cleanup expired + limit
            const mKeys = Object.keys(modelCaps);
            for (const k of mKeys) {
              if (!modelCaps[k] || now - modelCaps[k].at > 10 * 60 * 1000) delete modelCaps[k];
            }
            const mRemaining = Object.keys(modelCaps);
            if (mRemaining.length > 100) {
              mRemaining.sort((a, b) => (modelCaps[a].at || 0) - (modelCaps[b].at || 0));
              for (let i = 0; i < mRemaining.length - 100; i++) delete modelCaps[mRemaining[i]];
            }
            await sessionSet({ clsCache: clsCache, modelCaps: modelCaps });
          } catch (e) {}
          try { chrome.runtime.sendMessage({ type: "rebuildRules" }, () => { void chrome.runtime.lastError; }); } catch (e) {}
          return;
        }
        // Failure (including no key): fall back to rule judgment, do not cache.
        modelRequestOk = false;
        const ctx = { url: location.href, hostname: hostname(), counts, blockedDomains };
        const cls = (window.DopamineClassifier && window.DopamineClassifier.getClassifier)
          ? window.DopamineClassifier.getClassifier("rule")
          : null;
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
      const cls = (window.DopamineClassifier && window.DopamineClassifier.getClassifier)
        ? window.DopamineClassifier.getClassifier(classifierMode)
        : null;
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
    let mediaCount = 0;
    try { mediaCount = document.querySelectorAll("img, video, canvas, iframe").length; } catch (e) {}
    return {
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
      mediaElements: mediaCount,
      monoReAdds: monoReAdds,
      styleReAdds: styleReAdds,
      placeholders: createdPlaceholders.size,
      readingMode: readingMode,
      maxAppliedLevel: maxAppliedLevel,
      storageError: storageLastError,
      reasons: classifierResult.reasons,
    };
  }

  // Available in the extension's isolated console context.
  try { window.__dopamineDebug = getDebugInfo; } catch (e) {}

  // Undo only the effects of features that were on before and are off now.
  // Used on a feature change so an added feature does not tear down the page.
  function restoreFeatures(oldF, newF) {
    const o = oldF || {};
    const n = newF || {};
    try {
      if (o.mono && !n.mono) {
        const ov = document.getElementById("db-mono-overlay");
        if (ov) ov.remove();
        monoReAdds = 0;
        lastMonoReAddAt = 0;
      }
      if (o.favicon && !n.favicon) {
        // Collect original hrefs from saved entries.
        const descriptors = [];
        for (const [link, entry] of Array.from(faviconOriginals)) {
          try {
            let href = null;
            let rel = "icon";
            if (entry && entry.snapshot) {
              try { href = entry.snapshot.getAttribute("href"); } catch (e) {}
              try { rel = entry.snapshot.getAttribute("rel") || rel; } catch (e) {}
            }
            if (href === null && entry && entry.originalHref) href = entry.originalHref;
            const attrs = {};
            if (entry && entry.snapshot) {
              ["type","sizes","media","crossorigin"].forEach((a) => {
                try { const v = entry.snapshot.getAttribute(a); if (v !== null) attrs[a] = v; } catch (e) {}
              });
            }
            descriptors.push({ rel: rel, href: href, attrs: attrs });
          } catch (e) {}
        }
        // Remove ALL existing icon links first.
        try {
          document.querySelectorAll('link[rel*="icon"]').forEach((link) => { try { link.remove(); } catch (e) {} });
        } catch (e) {}
        if (faviconWatchTimer) { try { clearInterval(faviconWatchTimer); } catch (e) {} faviconWatchTimer = null; }
        if (insertedFaviconLink) {
          try { if (insertedFaviconLink.isConnected) insertedFaviconLink.remove(); } catch (e) {}
          insertedFaviconLink = null;
        }
        try {
          document.querySelectorAll('link[data-db-internal="1"][rel*="icon"]').forEach((el) => { try { el.remove(); } catch (e) {} });
        } catch (e) {}
        faviconOriginals.clear();
        // Append new links after a short delay so the browser re-fetches.
        setTimeout(() => {
          try {
            const head = document.head || document.documentElement;
            for (const d of descriptors) {
              try {
                const l = document.createElement("link");
                if (d.rel) l.setAttribute("rel", d.rel);
                const href = cacheBustHref(d.href);
                if (href !== null && href !== undefined && String(href).trim() !== "") {
                  l.setAttribute("href", href);
                }
                if (d.attrs) {
                  for (const a of Object.keys(d.attrs)) {
                    try { l.setAttribute(a, d.attrs[a]); } catch (e) {}
                  }
                }
                head.appendChild(l);
              } catch (e) {}
            }
          } catch (e) {}
        }, 50);
      }

      if (o.imageFrame && !n.imageFrame) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName || "").toUpperCase() === "IMG") {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        for (const el of Array.from(hiddenByLevel2)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel2.clear();
      }
      if (o.imageRemove && !n.imageRemove) {
        for (const el of Array.from(hiddenByLevel4)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel4.clear();
        imagePlaceholdersRemoved = false;
      }
      if (o.mediaMute && !n.mediaMute) {
        for (const el of Array.from(mutedElements)) {
          if (!el || !el.isConnected) continue;
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
          // Do not auto-play on restore; discard saved state for next time.
        }
        for (const el of Array.from(mutedElements)) {
          mediaOriginalMuted.delete(el);
          mediaOriginalAutoplay.delete(el);
          mediaOriginalPaused.delete(el);
        }
        mutedElements.clear();
      }
      if (o.videoCanvasBlock && !n.videoCanvasBlock) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && ((owner.tagName || "").toUpperCase() === "VIDEO" || (owner.tagName || "").toUpperCase() === "CANVAS")) {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        for (const el of Array.from(hiddenByLevel3)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel3.clear();
      }
    } catch (e) {}
  }

  // Undo the effects of levels above `newLevel` so a level drop does not need
  // a reload. Restores display, inline styles, mute state, favicons, CSS.
  function restoreTo(newLevel) {
    try {
      if (newLevel < 3) {
        for (const el of Array.from(hiddenByLevel4)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel4.clear();
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName === "VIDEO" || owner.tagName === "CANVAS")) {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        hiddenByLevel3.clear();
      }
      if (newLevel < 2) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && owner.tagName === "IMG") {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        for (const el of Array.from(hiddenByLevel2)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel2.clear();
        for (const el of Array.from(mutedElements)) {
          if (!el || !el.isConnected) continue;
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
        }
        for (const el of Array.from(mutedElements)) {
          mediaOriginalMuted.delete(el);
          mediaOriginalAutoplay.delete(el);
          mediaOriginalPaused.delete(el);
        }
        mutedElements.clear();
        imagePlaceholdersRemoved = false;
      }
      if (newLevel < 1) {
        const ov = document.getElementById("db-mono-overlay");
        if (ov) ov.remove();
        // Collect original hrefs from saved entries.
        const descriptors = [];
        for (const [link, entry] of Array.from(faviconOriginals)) {
          try {
            let href = null;
            let rel = "icon";
            if (entry && entry.snapshot) {
              try { href = entry.snapshot.getAttribute("href"); } catch (e) {}
              try { rel = entry.snapshot.getAttribute("rel") || rel; } catch (e) {}
            }
            if (href === null && entry && entry.originalHref) href = entry.originalHref;
            const attrs = {};
            if (entry && entry.snapshot) {
              ["type","sizes","media","crossorigin"].forEach((a) => {
                try { const v = entry.snapshot.getAttribute(a); if (v !== null) attrs[a] = v; } catch (e) {}
              });
            }
            descriptors.push({ rel: rel, href: href, attrs: attrs });
          } catch (e) {}
        }
        // Remove ALL existing icon links first.
        try {
          document.querySelectorAll('link[rel*="icon"]').forEach((link) => { try { link.remove(); } catch (e) {} });
        } catch (e) {}
        if (faviconWatchTimer) { try { clearInterval(faviconWatchTimer); } catch (e) {} faviconWatchTimer = null; }
        if (insertedFaviconLink) {
          try { if (insertedFaviconLink.isConnected) insertedFaviconLink.remove(); } catch (e) {}
          insertedFaviconLink = null;
        }
        try {
          document.querySelectorAll('link[data-db-internal="1"][rel*="icon"]').forEach((n) => { try { n.remove(); } catch (e) {} });
        } catch (e) {}
        faviconOriginals.clear();
        // Append new links after a short delay so the browser re-fetches.
        setTimeout(() => {
          try {
            const head = document.head || document.documentElement;
            for (const d of descriptors) {
              try {
                const l = document.createElement("link");
                if (d.rel) l.setAttribute("rel", d.rel);
                const href = cacheBustHref(d.href);
                if (href !== null && href !== undefined && String(href).trim() !== "") {
                  l.setAttribute("href", href);
                }
                if (d.attrs) {
                  for (const a of Object.keys(d.attrs)) {
                    try { l.setAttribute(a, d.attrs[a]); } catch (e) {}
                  }
                }
                head.appendChild(l);
              } catch (e) {}
            }
          } catch (e) {}
        }, 50);
        monoReAdds = 0;
        lastMonoReAddAt = 0;

      }
      if (o.favicon && !n.favicon) {
        // Collect original hrefs from saved entries.
        const descriptors = [];
        for (const [link, entry] of Array.from(faviconOriginals)) {
          try {
            let href = null;
            let rel = "icon";
            if (entry && entry.snapshot) {
              try { href = entry.snapshot.getAttribute("href"); } catch (e) {}
              try { rel = entry.snapshot.getAttribute("rel") || rel; } catch (e) {}
            }
            if (href === null && entry && entry.originalHref) href = entry.originalHref;
            const attrs = {};
            if (entry && entry.snapshot) {
              ["type","sizes","media","crossorigin"].forEach((a) => {
                try { const v = entry.snapshot.getAttribute(a); if (v !== null) attrs[a] = v; } catch (e) {}
              });
            }
            descriptors.push({ rel: rel, href: href, attrs: attrs });
          } catch (e) {}
        }
        // Remove ALL existing icon links first.
        try {
          document.querySelectorAll('link[rel*="icon"]').forEach((link) => { try { link.remove(); } catch (e) {} });
        } catch (e) {}
        if (faviconWatchTimer) { try { clearInterval(faviconWatchTimer); } catch (e) {} faviconWatchTimer = null; }
        if (insertedFaviconLink) {
          try { if (insertedFaviconLink.isConnected) insertedFaviconLink.remove(); } catch (e) {}
          insertedFaviconLink = null;
        }
        try {
          document.querySelectorAll('link[data-db-internal="1"][rel*="icon"]').forEach((el) => { try { el.remove(); } catch (e) {} });
        } catch (e) {}
        faviconOriginals.clear();
        // Append new links after a short delay so the browser re-fetches.
        setTimeout(() => {
          try {
            const head = document.head || document.documentElement;
            for (const d of descriptors) {
              try {
                const l = document.createElement("link");
                if (d.rel) l.setAttribute("rel", d.rel);
                const href = cacheBustHref(d.href);
                if (href !== null && href !== undefined && String(href).trim() !== "") {
                  l.setAttribute("href", href);
                }
                if (d.attrs) {
                  for (const a of Object.keys(d.attrs)) {
                    try { l.setAttribute(a, d.attrs[a]); } catch (e) {}
                  }
                }
                head.appendChild(l);
              } catch (e) {}
            }
          } catch (e) {}
        }, 50);
      }

      if (o.imageFrame && !n.imageFrame) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName || "").toUpperCase() === "IMG") {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        for (const el of Array.from(hiddenByLevel2)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel2.clear();
      }
      if (o.imageRemove && !n.imageRemove) {
        for (const el of Array.from(hiddenByLevel4)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel4.clear();
        imagePlaceholdersRemoved = false;
      }
      if (o.mediaMute && !n.mediaMute) {
        for (const el of Array.from(mutedElements)) {
          if (!el || !el.isConnected) continue;
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
          // Do not auto-play on restore; discard saved state for next time.
        }
        for (const el of Array.from(mutedElements)) {
          mediaOriginalMuted.delete(el);
          mediaOriginalAutoplay.delete(el);
          mediaOriginalPaused.delete(el);
        }
        mutedElements.clear();
      }
      if (o.videoCanvasBlock && !n.videoCanvasBlock) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && ((owner.tagName || "").toUpperCase() === "VIDEO" || (owner.tagName || "").toUpperCase() === "CANVAS")) {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        for (const el of Array.from(hiddenByLevel3)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel3.clear();
      }
    } catch (e) {}
  }

  // Undo the effects of levels above `newLevel` so a level drop does not need
  // a reload. Restores display, inline styles, mute state, favicons, CSS.
  function restoreTo(newLevel) {
    try {
      if (newLevel < 3) {
        for (const el of Array.from(hiddenByLevel4)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel4.clear();
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName === "VIDEO" || owner.tagName === "CANVAS")) {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        hiddenByLevel3.clear();
      }
      if (newLevel < 2) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && owner.tagName === "IMG") {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        for (const el of Array.from(hiddenByLevel2)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel2.clear();
        for (const el of Array.from(mutedElements)) {
          if (!el || !el.isConnected) continue;
          const origMuted = mediaOriginalMuted.get(el);
          try { el.muted = (origMuted === undefined ? false : origMuted); } catch (e) {}
          const origAutoplay = mediaOriginalAutoplay.get(el);
          try {
            if (origAutoplay === null || origAutoplay === undefined) el.removeAttribute("autoplay");
            else el.setAttribute("autoplay", origAutoplay);
          } catch (e) {}
        }
        for (const el of Array.from(mutedElements)) {
          mediaOriginalMuted.delete(el);
          mediaOriginalAutoplay.delete(el);
          mediaOriginalPaused.delete(el);
        }
        mutedElements.clear();
        imagePlaceholdersRemoved = false;
      }
      if (newLevel < 1) {
        const ov = document.getElementById("db-mono-overlay");
        if (ov) ov.remove();
        // Collect original hrefs from saved entries.
        const descriptors = [];
        for (const [link, entry] of Array.from(faviconOriginals)) {
          try {
            let href = null;
            let rel = "icon";
            if (entry && entry.snapshot) {
              try { href = entry.snapshot.getAttribute("href"); } catch (e) {}
              try { rel = entry.snapshot.getAttribute("rel") || rel; } catch (e) {}
            }
            if (href === null && entry && entry.originalHref) href = entry.originalHref;
            const attrs = {};
            if (entry && entry.snapshot) {
              ["type","sizes","media","crossorigin"].forEach((a) => {
                try { const v = entry.snapshot.getAttribute(a); if (v !== null) attrs[a] = v; } catch (e) {}
              });
            }
            descriptors.push({ rel: rel, href: href, attrs: attrs });
          } catch (e) {}
        }
        // Remove ALL existing icon links first.
        try {
          document.querySelectorAll('link[rel*="icon"]').forEach((link) => { try { link.remove(); } catch (e) {} });
        } catch (e) {}
        if (faviconWatchTimer) { try { clearInterval(faviconWatchTimer); } catch (e) {} faviconWatchTimer = null; }
        if (insertedFaviconLink) {
          try { if (insertedFaviconLink.isConnected) insertedFaviconLink.remove(); } catch (e) {}
          insertedFaviconLink = null;
        }
        try {
          document.querySelectorAll('link[data-db-internal="1"][rel*="icon"]').forEach((n) => { try { n.remove(); } catch (e) {} });
        } catch (e) {}
        faviconOriginals.clear();
        // Append new links after a short delay so the browser re-fetches.
        setTimeout(() => {
          try {
            const head = document.head || document.documentElement;
            for (const d of descriptors) {
              try {
                const l = document.createElement("link");
                if (d.rel) l.setAttribute("rel", d.rel);
                const href = cacheBustHref(d.href);
                if (href !== null && href !== undefined && String(href).trim() !== "") {
                  l.setAttribute("href", href);
                }
                if (d.attrs) {
                  for (const a of Object.keys(d.attrs)) {
                    try { l.setAttribute(a, d.attrs[a]); } catch (e) {}
                  }
                }
                head.appendChild(l);
              } catch (e) {}
            }
          } catch (e) {}
        }, 50);
        monoReAdds = 0;
        lastMonoReAddAt = 0;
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

  function applyBaseline(level, immediate) {
    if (level < currentLevel) restoreTo(level);
    currentLevel = level;
    if (currentLevel < 3) imagePlaceholdersRemoved = false;
    if (currentLevel > maxAppliedLevel) maxAppliedLevel = currentLevel;
    applyClasses(currentLevel);
    setLevelAttr(currentLevel);
    if (features.favicon) {
      replaceFavicons();
    }
    pendingRoots.add(document.documentElement);
    if (document.body) pendingRoots.add(document.body);
    if (immediate) forceProcessNow = true;
    if (isProcessing) {
      processQueued = true;
    } else {
      lastProcessTime = Date.now();
      processPending();
    }
    scheduleProcess();
  }

  function deriveFeatures(effectiveLevel) {
    const f = { mono:false, favicon:false, animStop:false, imageFrame:false, imageRemove:false, mediaMute:false, shortsBlock:false, videoCanvasBlock:false, webglDisable:false };
    if (!enabled) { features = f; return; }
    if (mode === "custom") {
      const cs = normalizeCustomSettings(customSettings);
      const merged = mergeCustomSettings(cs, siteCustomSettings && siteCustomSettings[hostname()]);
      for (const k of Object.keys(f)) f[k] = !!merged[k];
    } else {
      const lvl = clampLevel(effectiveLevel, 0);
      if (lvl >= 1) { f.mono = true; f.favicon = true; f.animStop = true; }
      if (lvl >= 2) { f.imageFrame = true; f.mediaMute = true; f.shortsBlock = true; }
      if (lvl >= 3) { f.imageRemove = true; f.videoCanvasBlock = true; f.webglDisable = true; }
    }
    features = f;
  }

  async function invalidateClassifierCache() {
    try {
      const key = cacheKey();
      const host = hostname();
      const cRes = await sessionGet(["clsCache"]);
      const clsCache = (cRes && cRes.clsCache) || {};
      delete clsCache[key];
      const mRes = await sessionGet(["modelCaps"]);
      const modelCaps = (mRes && mRes.modelCaps) || {};
      delete modelCaps[host];
      await sessionSet({ clsCache: clsCache, modelCaps: modelCaps });
    } catch (e) {}
  }

  function applyEffectiveLevel(baseUserLevel, effectiveLevel, gen, immediate) {
    userLevel = baseUserLevel;
    const oldFeatures = Object.assign({}, lastFeatures);
    deriveFeatures(effectiveLevel);
    syncFaviconWatch();
    if (immediate) forceProcessNow = true;

    const synth = currentLevelSynthetic();
    // Reading mode is part of MAX, in level mode only.
    const maxActive = enabled && mode === "level" && effectiveLevel >= 3;

    if (readingMode) {
      const discard = (readingUrl !== location.href);
      if (!maxActive || discard || readingImagesApplied !== readingImages) {
        exitReadingMode(discard);
      }
    }
    if (!maxActive) readingAttemptKey = "";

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
    if (featureChanged) {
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

    // MAX on an article page: try reading view only after Readability succeeds.
    // Do not restoreTo(0) before trying; on failure keep MAX effects and retry later.
    if (maxActive && !readingMode) {
      const attemptKey = location.href + "\n" + (readingImages ? "1" : "0");
      if (readingAttemptKey !== attemptKey) {
        readingAttemptKey = attemptKey;
        const ok = enterReadingMode(true);
        if (!ok) {
          readingAttemptKey = "";
          setTimeout(() => {
            try {
              if (enabled && mode === "level" && (levelForHost(siteOverrides, hostname(), globalLevel) >= 3)) {
                const k2 = location.href + "\n" + (readingImages ? "1" : "0");
                if (readingAttemptKey !== k2 && !readingMode) {
                  readingAttemptKey = k2;
                  const ok2 = enterReadingMode(true);
                  if (!ok2) readingAttemptKey = "";
                }
              }
            } catch (e) {}
          }, 1500);
        }
      }
    }

    // Reset mono/style re-add counters on deliberate apply.
    monoReAdds = 0;
    lastMonoReAddAt = 0;
    styleReAdds = 0;

    lastFeatures = Object.assign({}, features);
    applyBaseline(synth, immediate);
    appliedEffectiveLevel = effectiveLevel;
  }

  let applyChain = Promise.resolve();
  async function applySettingsImpl(opts) {
    if (!isTopFrame()) return;
    const fromUser = !!(opts && (opts.fromUser || opts.invalidateClassifier));
    const immediate = !!(opts && (opts.immediate || opts.fromUser));
    const data = await storageGet(["enabled", "globalLevel", "siteOverrides", "classifierMode", "blockedDomains", "mode", "customSettings", "siteCustomSettings", "readingImages", "adaptionApiKey", "adaptionModel", "adaptionStackId"]);
    // Dedupe identical consecutive applies (e.g. storage event + direct message).
    // Judge before advancing the generation counter. Include URL/title/API key so
    // SPA navigations, title changes and API key changes re-run the classifier.
    const sig = JSON.stringify([data.enabled, data.globalLevel, data.siteOverrides, data.classifierMode, data.blockedDomains, data.mode, data.customSettings, data.siteCustomSettings, data.readingImages, data.adaptionApiKey, data.adaptionModel, data.adaptionStackId, location.href]);
    if (sig === lastSettingsSignature) return;
    lastSettingsSignature = sig;
    const gen = ++activeApplyGen;
    enabled = data.enabled !== false;
    globalLevel = clampLevel(data.globalLevel, 1);
    siteOverrides = normalizeOverrides(data.siteOverrides);
    classifierMode = data.classifierMode || "rule";
    blockedDomains = data.blockedDomains || [];
    mode = data.mode === "custom" ? "custom" : "level";
    customSettings = normalizeCustomSettings(data.customSettings);
    siteCustomSettings = normalizeSiteCustomSettings(data.siteCustomSettings);
    readingImages = data.readingImages !== false;

    // A parent-domain override applies to subdomains, like the blocked list.
    const baseUserLevel = enabled ? levelForHost(siteOverrides, hostname(), globalLevel) : 0;
    userLevel = baseUserLevel;

    const wantsClassifier = mode === "level" && enabled && baseUserLevel > 0 && isTopFrame();
    if (!wantsClassifier) {
      classifierResult = { level: 0, reasons: [mode === "custom" ? "custom mode" : (enabled ? "level 0" : "disabled")] };
      modelRequestOk = false;
    } else {
      modelRequestOk = false;
      classifierResult = { level: 0, reasons: ["classifier pending"] };
    }

    // Apply the user level at once. The model result only lowers it later, so
    // the page is never left unprotected while the request is in flight.
    // On SPA re-classification, do not jump up to the user level: keep the
    // previous effective level until the classifier finishes.
    let initialEffective = baseUserLevel;
    if (wantsClassifier && appliedEffectiveLevel > 0 && baseUserLevel > appliedEffectiveLevel) {
      initialEffective = appliedEffectiveLevel;
    }
    applyEffectiveLevel(baseUserLevel, initialEffective, gen, immediate);

    if (wantsClassifier) {
      (async () => {
        try {
          // A settings change must not reuse an old cached level.
          if (fromUser) await invalidateClassifierCache();
          await runClassifier(gen);
          if (gen !== activeApplyGen) return;
          if (mode !== "level" || !enabled) return;
          let effective = baseUserLevel;
          if (classifierMode === "model" && modelRequestOk) {
            effective = Math.min(baseUserLevel, clampLevel(classifierResult.level, 0));
          }
          if (gen !== activeApplyGen) return;
          if (effective !== appliedEffectiveLevel) {
            applyEffectiveLevel(baseUserLevel, effective, gen);
          }
        } catch (e) {}
      })();
    }
  }

  function applySettings(opts) {
    const run = () => applySettingsImpl(opts);
    applyChain = applyChain.then(run, run);
    return applyChain;
  }

  function setupScrollTracking() {
    try {
      window.addEventListener("scroll", () => { scrollingUntil = Date.now() + 200; }, true, { passive: true });
    } catch (e) {}
  }

  // At Level 2+ (or when the Shorts feature is on), the placeholder sits inside
  // the card's link, so clicking it would open the video/short.
  function setupShortsBlock() {
    document.addEventListener("click", (e) => {
      if (!features.shortsBlock) return;
      let node = e && e.target;
      for (let i = 0; node && i < 10; i++, node = node.parentElement) {
        if (node.nodeType !== 1) continue;
        if ((node.tagName || "").toUpperCase() === "A") {
          const href = node.getAttribute("href") || "";
          if (href.indexOf("/shorts") !== -1) {
            try { e.preventDefault(); } catch (err) {}
            try { e.stopPropagation(); } catch (err) {}
          }
          return;
        }
      }
    }, true);
  }

  // ---------- Reading mode ----------
  // The original body children are detached and put back later. We do not
  // rewrite body.innerHTML, so SPA nodes, listeners and state stay intact.
  let readingSavedNodes = null;
  let readingContainer = null;
  let readingScrollY = 0;
  let readingStyleEl = null;
  function ensureReadingStyle() {
    if (readingStyleEl) return;
    const s = document.createElement("style");
    s.id = "db-reading-style";
    s.setAttribute("data-db-internal", "1");
    s.textContent = `
      html.db-reading-mode, html.db-reading-mode body { background: #f5f5f5 !important; }
      #db-reading { filter: grayscale(100%); }
      #db-reading img { max-width: 100%; height: auto; }
    `;
    (document.head || document.documentElement).appendChild(s);
    readingStyleEl = s;
  }
  function showReadingToast(msg) {
    try {
      const t = document.createElement("div");
      t.setAttribute("data-db-internal", "1");
      t.textContent = msg;
      t.style.cssText = "position:fixed;top:16px;left:50%;transform:translateX(-50%);background:#333;color:#fff;padding:8px 14px;border-radius:6px;z-index:2147483647;font-size:13px;";
      document.documentElement.appendChild(t);
      setTimeout(() => { try { t.remove(); } catch (e) {} }, 2500);
    } catch (e) {}
  }
  function enterReadingMode(silent) {
    if (readingMode) return true;
    try {
      if (!document.body) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
      if (typeof Readability === "undefined") { if (!silent) showReadingToast("記事が見つかりません"); return false; }
      const clone = document.cloneNode(true);
      // Restore images hidden by Level 2 so reading view can show them.
      try { clone.querySelectorAll('img').forEach((img) => { try { if (img.style) img.style.display = ''; if (img.hasAttribute && img.hasAttribute('hidden')) img.removeAttribute('hidden'); } catch (e) {} }); } catch (e) {}
      // Drop our own injected nodes so Readability sees the clean page.
      try { clone.querySelectorAll('[data-db-internal="1"]').forEach((n) => { try { n.remove(); } catch (e) {} }); } catch (e) {}
      const reader = new Readability(clone);
      const article = reader.parse();
      if (!article || !article.content) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
      // Non-article pages (video sites, SNS feeds, search results) often give a
      // tiny or empty parse. Treat only real body text as an article.
      let plain = "";
      try {
        plain = String(article.textContent || String(article.content).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
      } catch (e) { plain = ""; }
      if (plain.length < 200) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
      // Reject non-article pages (video sites, feeds, search results).
      try {
        const url = location.href || "";
        if (/youtube\.com\/(watch|shorts|embed)|youtu\.be\//i.test(url)) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
        // YouTube top / search / feed / channel pages are not articles.
        try {
          const host = (location.hostname || "").toLowerCase().replace(/^www\./, "");
          if (host === "youtube.com" || host.endsWith(".youtube.com")) {
            const path = location.pathname || "/";
            if (path === "/" || path === "" || /^\/(results|feed|channel|c\/|@|playlist)/i.test(path)) {
              if (!silent) showReadingToast("記事が見つかりません"); return false;
            }
          }
        } catch (e) {}
        // Video thumbnail density: feeds / search results are not articles.
        try {
          const thumbCount = document.querySelectorAll('a[href*="/watch"], ytd-thumbnail, a#thumbnail').length;
          if (thumbCount >= 8) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
          const ytImgs = document.querySelectorAll('img[src*="ytimg.com"], img[src*="youtube.com"]').length;
          if (ytImgs >= 12) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
        } catch (e) {}
        const videoCount = document.querySelectorAll("video").length;
        if (videoCount > 0 && plain.length < 1000) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
        const bodyText = ((document.body && document.body.innerText) || "").replace(/\s+/g, " ").trim();
        const ratio = bodyText.length ? (plain.length / bodyText.length) : 0;
        if (bodyText.length > 500 && ratio < 0.15) { if (!silent) showReadingToast("記事が見つかりません"); return false; }
      } catch (e) {}
      const container = document.createElement("div");
      container.id = "db-reading";
      container.setAttribute("data-db-internal", "1");
      container.style.cssText = "max-width:760px;margin:24px auto;padding:24px 28px;background:#fff;color:#111;font-family:Georgia,serif;line-height:1.75;font-size:17px;box-shadow:0 2px 12px rgba(0,0,0,.08);border-radius:8px;";
      const h1 = document.createElement("h1");
      h1.style.cssText = "font-size:24px;margin:0 0 16px;line-height:1.3;";
      h1.textContent = article.title || document.title || "";
      container.appendChild(h1);
      if (article.byline) {
        const b = document.createElement("p");
        b.style.cssText = "color:#666;font-size:13px;margin:0 0 20px;";
        b.textContent = article.byline;
        container.appendChild(b);
      }
      const content = document.createElement("div");
      content.innerHTML = article.content;
      if (readingImages === false) content.querySelectorAll("img").forEach((img) => { try { img.remove(); } catch (e) {} });
      container.appendChild(content);

      // Detach the original children and keep them as live nodes.
      readingScrollY = window.scrollY || 0;
      readingSavedNodes = [];
      while (document.body.firstChild) readingSavedNodes.push(document.body.removeChild(document.body.firstChild));
      ensureReadingStyle();
      document.body.appendChild(container);
      readingContainer = container;
      document.documentElement.classList.add("db-reading-mode");
      readingMode = true;
      readingImagesApplied = readingImages;
      readingUrl = location.href;
      window.scrollTo(0, 0);
      return true;
    } catch (e) {
      restoreReadingNodes();
      if (!silent) showReadingToast("記事が見つかりません");
      return false;
    }
  }

  function restoreReadingNodes() {
    try {
      if (readingContainer && readingContainer.parentNode) readingContainer.parentNode.removeChild(readingContainer);
      readingContainer = null;
      if (readingSavedNodes) {
        const nodes = readingSavedNodes;
        readingSavedNodes = null;
        for (const n of nodes) document.body.appendChild(n);
      }
    } catch (e) {}
  }

  function exitReadingMode(discard) {
    if (!readingMode) return;
    try {
      if (readingContainer && readingContainer.parentNode) readingContainer.parentNode.removeChild(readingContainer);
      readingContainer = null;
      if (!discard && readingSavedNodes) {
        const nodes = readingSavedNodes;
        readingSavedNodes = null;
        for (const n of nodes) { try { document.body.appendChild(n); } catch (e) {} }
      } else {
        readingSavedNodes = null;
      }
    } catch (e) {}
    document.documentElement.classList.remove("db-reading-mode");
    readingMode = false;
    readingUrl = "";
    readingAttemptKey = "";
    try { if (!discard) window.scrollTo(0, readingScrollY); } catch (e) {}
  }

  // ---------- Init ----------
  setupMediaInteraction();
  setupScrollTracking();
  setupShortsBlock();

  // SPA navigation: re-classify (debounced) when the URL or title changes.
  let spaTimer = null;
  function scheduleReclassify() {
    if (spaTimer) clearTimeout(spaTimer);
    spaTimer = setTimeout(() => { spaTimer = null; applySettings(); }, 600);
  }
  function wrapPushState() {
    try {
      const orig = history.pushState;
      history.pushState = function () { const r = orig.apply(this, arguments); scheduleReclassify(); return r; };
      const origR = history.replaceState;
      history.replaceState = function () { const r = origR.apply(this, arguments); scheduleReclassify(); return r; };
    } catch (e) {}
  }
  wrapPushState();
  window.addEventListener("popstate", scheduleReclassify);
  // SPA navigation in the page's main world does not trigger the isolated
  // world's history hooks, so poll location.href instead.
  let lastHref = location.href;
  setInterval(() => {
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
      const to = new MutationObserver(() => scheduleReclassify());
      to.observe(titleEl, { childList: true, subtree: true, characterData: true });
    }
  } catch (e) {}

  if (isTopFrame()) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => {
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

  // The popup asks for live state, so its numbers always match this tab.
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === "db-get-debug") {
        try { sendResponse({ ok: true, info: getDebugInfo(), url: location.href, readingMode: readingMode }); } catch (e) { sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }); }
        return;
      }
      if (msg.type === "db-apply-settings") {
        applySettings({ invalidateClassifier: true, fromUser: true, immediate: true }).then(
          () => { try { sendResponse({ ok: true, info: getDebugInfo(), readingMode: readingMode }); } catch (e) { sendResponse({ ok: true }); } },
          (e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) })
        );
        return true;
      }
      if (msg.type === "db-reading-state") {
        sendResponse({ ok: true, readingMode: readingMode });
        return;
      }
    });
  } catch (e) {}

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.enabled || changes.globalLevel || changes.siteOverrides || changes.siteCustomSettings || changes.blockedDomains || changes.classifierMode || changes.mode || changes.customSettings || changes.readingImages ||
          changes.adaptionApiKey || changes.adaptionModel || changes.adaptionStackId || changes.model || changes.stackId) {
        applySettings({ invalidateClassifier: true, fromUser: true, immediate: true });
      }
    });
  } catch (e) {}
})();
