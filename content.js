// content.js - applies dopamine-blocking measures to the DOM.
// Responsive on large SPAs: chunked processing, throttled observer, queued mutations.
(function () {
  "use strict";

  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : (typeof v === "number" ? v : fb));
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const levelForHost = (o, h, g) => (S.levelForHost ? S.levelForHost(o, h, g) : g);

  const CHUNK_SIZE = 120;
  const THROTTLE_MS = 120;
  // A full CSS pass is cheap but touches every node, so keep two passes apart.
  // There is no total limit: sites add stylesheets later and those must go too.
  const CSS_PASS_MIN_INTERVAL_MS = 400;
  // Self-heal limits: a site that deletes our nodes must not cause a loop.
  const MAX_MONO_READDS = 5;
  const MONO_READD_INTERVAL_MS = 1000;
  const MAX_STYLE_READDS = 5;

  let enabled = true;
  let globalLevel = 1;
  let siteOverrides = {};
  let blockedDomains = [];
  let classifierMode = "rule";

  let currentLevel = 0;
  let userLevel = 0;
  let classifierResult = { level: 0, reasons: ["not run"] };
  let modelRequestOk = false;
  let activeApplyGen = 0;

  let isProcessing = false;
  let processTimer = null;
  let processQueued = false;
  let lastProcessTime = 0;

  const pendingRoots = new Set();
  // Element -> highest level already applied to it. A WeakSet was wrong here:
  // an image handled at Level 2 stayed "done" at Level 4 and was never hidden.
  const processedLevels = new WeakMap();
  // Element -> the placeholder we inserted for it, and the reverse.
  const placeholderOf = new WeakMap();
  const placeholderOwner = new WeakMap();
  const createdPlaceholders = new Set();

  let faviconsDone = false;
  let faviconAttempts = 0;
  let didInitialCssPass = false;
  let cssNeeded = false;
  let cssPasses = 0;
  let lastCssPassAt = 0;
  let imagePlaceholdersRemoved = false;
  let insertedFaviconLink = null;
  const PRUNE_INTERVAL_MS = 10000;
  let lastPruneAt = 0;

  // ---------- Restore state (undo a level drop without a reload) ----------
  // WeakMap: element -> original inline style attribute (null = none).
  const originalStyle = new WeakMap();
  // Elements whose inline style we hid or stripped.
  const modifiedElements = new Set();
  const strippedElements = new Set();
  const hiddenByLevel2 = new Set(); // small images hidden at Level 2
  const hiddenByLevel3 = new Set(); // canvas/video hidden at Level 3
  const hiddenByLevel4 = new Set(); // images/icons/svg hidden at Level 4
  const mutedElements = new Set();
  const mediaOriginalMuted = new WeakMap();
  const mediaOriginalAutoplay = new WeakMap();
  const mediaOriginalPaused = new WeakMap();
  const disabledStyleNodes = new Set();
  const faviconOriginals = new Map();
  const transformedElements = new Set();

  let monoReAdds = 0;
  let lastMonoReAddAt = 0;
  let styleReAdds = 0;

  // Changes that survive a lower level; the popup warns that a reload is needed.
  let maxAppliedLevel = 0;

  function hostname() {
    return normalizeHost(location.hostname || "");
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (e) {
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

  function applyClasses(level) {
    const html = document.documentElement;
    html.classList.toggle("db-no-anim", level >= 1);
    html.classList.toggle("db-mono", level >= 1);
    html.classList.toggle("db-max", level >= 4);
    // Root filter is a last resort: it makes fixed elements scroll with the page.
    html.classList.toggle("db-mono-root", level >= 1 && !backdropFilterSupported());
    setLevelAttr(level);
    updateMonoOverlay(level);
  }

  // ---------- Favicon replacement (limited attempts) ----------
  function replaceFavicons() {
    if (faviconsDone) return;
    faviconAttempts++;
    try {
      document.querySelectorAll('link[rel*="icon"]').forEach((link) => {
        if (isInternal(link)) return;
        if (!faviconOriginals.has(link)) {
          try { faviconOriginals.set(link, link.getAttribute("href")); } catch (e) { faviconOriginals.set(link, null); }
        }
        try { link.href = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="; } catch (e) {}
      });
      if (!document.querySelector('link[rel*="icon"]') && !insertedFaviconLink) {
        const l = document.createElement("link");
        l.rel = "icon";
        l.setAttribute("data-db-internal", "1");
        l.href = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
        (document.head || document.documentElement).appendChild(l);
        insertedFaviconLink = l;
      }
    } catch (e) {}
    if (faviconAttempts >= 2) faviconsDone = true;
  }

  function updateMonoOverlay(level) {
    const id = "db-mono-overlay";
    let el = document.getElementById(id);
    if (level < 1) {
      if (el) el.remove();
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

  function markGesture(e) {
    const t = e && e.target;
    if (!t || t.nodeType !== 1) return;
    gestureTarget = t;
    gestureAt = Date.now();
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
      if (currentLevel < 2) return;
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

  // ---------- Candidate selector by level ----------
  function selectorFor(level) {
    if (level >= 4) return "img, svg, video, audio, canvas";
    if (level >= 3) return "img, video, audio, canvas";
    if (level >= 2) return "img, audio, video";
    return "";
  }

  function doneLevel(el) {
    return processedLevels.get(el) || 0;
  }

  function collectCandidates(root, level) {
    const sel = selectorFor(level);
    if (!sel) return [];
    const out = [];
    try {
      if (root.matches && root.matches(sel) && !isInternal(root) && doneLevel(root) < level) out.push(root);
      if (root.querySelectorAll) {
        root.querySelectorAll(sel).forEach((el) => {
          if (!isInternal(el) && doneLevel(el) < level) out.push(el);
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

  // Level 4 removes images, so the Level 2 image text boxes must go too.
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
    }
  }

  // ---------- Transform one element ----------
  function transformEl(el, level) {
    if (!el || isInternal(el)) return;
    const done = doneLevel(el);
    if (done >= level) return;
    const tag = (el.tagName || "").toUpperCase();

    if (tag === "IMG") {
      if (level >= 4) {
        removePlaceholder(el);
        hideElement(el, hiddenByLevel4);
      } else if (level >= 2) {
        // Never insert a second box for the same image (Level 2 -> 3 -> 2).
        if (placeholderOf.get(el)) {
          processedLevels.set(el, level);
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
            processedLevels.set(el, level);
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
      if (level >= 3) {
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
      } else if (level >= 2) {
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
      if (level >= 2) {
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
      if (level >= 3) {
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
      if (level >= 4) {
        hideElement(el, hiddenByLevel4);
      }
    }

    transformedElements.add(el);
    if (level > done) processedLevels.set(el, level);
  }

  // ---------- CSS removal ----------
  function isProtectedStyleTarget(el) {
    if (!el || isInternal(el)) return true;
    if (hiddenByLevel2.has(el) || hiddenByLevel3.has(el) || hiddenByLevel4.has(el)) return true;
    if (placeholderOf.has(el)) return true;
    if (createdPlaceholders.has(el)) return true;
    return false;
  }
  function stripInlineStyles(root) {
    if (!root || !root.querySelectorAll) return;
    const nodes = [];
    try {
      if (root.hasAttribute && root.hasAttribute("style") && !isInternal(root) && !isProtectedStyleTarget(root)) nodes.push(root);
      root.querySelectorAll("[style]").forEach((el) => {
        if (!isInternal(el) && !isProtectedStyleTarget(el)) nodes.push(el);
      });
    } catch (e) {}
    for (const el of nodes) {
      try {
        saveStyle(el);
        strippedElements.add(el);
        modifiedElements.add(el);
        el.removeAttribute("style");
      } catch (e) {}
    }
  }

  function disableStyleNode(node) {
    if (!node || node.nodeType !== 1 || isInternal(node)) return false;
    const tag = (node.tagName || "").toUpperCase();
    if (tag === "STYLE") {
      try {
        const was = !!node.disabled;
        node.disabled = true;
        if (!was) disabledStyleNodes.add(node);
        return true;
      } catch (e) {
        try { node.textContent = ""; return true; } catch (e2) {}
      }
      return false;
    }
    if (tag === "LINK") {
      let rel = "";
      try { rel = (node.getAttribute("rel") || "").toLowerCase(); } catch (e) {}
      if (rel.indexOf("stylesheet") === -1) return false;
      try {
        const was = !!node.disabled;
        node.disabled = true;
        if (!was) disabledStyleNodes.add(node);
        return true;
      } catch (e) {}
    }
    return false;
  }

  function removeCssPass() {
    if (currentLevel < 3) return;
    cssPasses++;
    lastCssPassAt = Date.now();
    try {
      document.querySelectorAll('link[rel*="stylesheet"]').forEach((l) => {
        if (isInternal(l)) return;
        try {
          const was = !!l.disabled;
          l.disabled = true;
          if (!was) disabledStyleNodes.add(l);
        } catch (e) {}
      });
    } catch (e) {}
    try {
      document.querySelectorAll("style").forEach((s) => {
        if (isInternal(s) || s.id === "db-style") return;
        try {
          const was = !!s.disabled;
          s.disabled = true;
          if (!was) disabledStyleNodes.add(s);
        } catch (e) {
          try { s.textContent = ""; } catch (e2) {}
        }
      });
    } catch (e) {}
    stripInlineStyles(document.documentElement);
  }

  // ---------- Process pending roots ----------
  function processPending() {
    if (isProcessing) {
      processQueued = true;
      return;
    }
    isProcessing = true;
    // Do not run heavy DOM work while the user is scrolling.
    if (Date.now() < scrollingUntil) {
      isProcessing = false;
      processQueued = true;
      scheduleProcess();
      return;
    }
    try {
      ensureStyle();
      applyClasses(currentLevel);

      // A pending CSS pass must not keep the queue alive after a level drop.
      if (currentLevel < 3) cssNeeded = false;

      if (currentLevel <= 0) {
        isProcessing = false;
        return;
      }

      if (currentLevel >= 1 && !faviconsDone) {
        replaceFavicons();
      }

      if (currentLevel >= 4 && !imagePlaceholdersRemoved) {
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
        for (const el of collectCandidates(root, currentLevel)) {
          if (seen.has(el) || doneLevel(el) >= currentLevel) continue;
          seen.add(el);
          all.push(el);
        }
      }

      const todo = all.slice(0, CHUNK_SIZE);
      for (const el of todo) {
        try { transformEl(el, currentLevel); } catch (e) {}
      }

      // Stylesheets and inline styles that arrive after the first pass must be
      // removed too. The observer flags new STYLE/LINK nodes.
      if (currentLevel >= 3) {
        for (const root of roots) {
          if (!root || !root.isConnected) continue;
          stripInlineStyles(root);
          // Stylesheets inside an added subtree count too, not only the node
          // that was added directly.
          try {
            root.querySelectorAll('style, link[rel*="stylesheet"]').forEach((n) => {
              if (disableStyleNode(n)) cssNeeded = true;
            });
          } catch (e) {}
        }
        if ((cssNeeded || !didInitialCssPass) &&
            Date.now() - lastCssPassAt >= CSS_PASS_MIN_INTERVAL_MS) {
          didInitialCssPass = true;
          cssNeeded = false;
          removeCssPass();
        }
      }

      // Requeue only connected roots, and only while work is really left.
      if (all.length > todo.length) {
        roots.forEach((r) => { if (r && r.isConnected) pendingRoots.add(r); });
        processQueued = true;
      }
      if (cssNeeded && currentLevel >= 3) processQueued = true;

      // Time based: a big feed must not trigger a full scan on every pass.
      if (Date.now() - lastPruneAt >= PRUNE_INTERVAL_MS) {
        lastPruneAt = Date.now();
        prunePlaceholders();
      }
    } catch (e) {}
    isProcessing = false;

    if (processQueued || pendingRoots.size > 0) {
      processQueued = false;
      scheduleProcess();
    }
  }

  let scrollingUntil = 0;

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
  function startObserver() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      if (currentLevel <= 0) return;

      let hasRelevant = false;
      let selfHealNeeded = false;
      for (const m of mutations) {
        if (m.type !== "childList") continue;
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1 || isInternal(n)) continue;
          pendingRoots.add(n);
          hasRelevant = true;
          // A stylesheet added later must not stay active at Level 3.
          if (currentLevel >= 3 && disableStyleNode(n)) cssNeeded = true;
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
      });
    } catch (e) {}
  }

  // ---------- Classifier ----------
  const classifierInflight = new Map();
  function cacheKey() {
    try { return hostname() + "::" + (document.title || ""); } catch (e) { return hostname(); }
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
        const cacheId = "clsCache_" + key;
        // Cache for 10 minutes (success only).
        const cached = await sessionGet([cacheId]);
        if (myGen !== activeApplyGen) return;
        const c = cached[cacheId];
        if (c && Date.now() - c.at < 10 * 60 * 1000) {
          classifierResult = { level: c.level, reasons: ["cached model result"] };
          modelRequestOk = true;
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
        if (myGen !== activeApplyGen) return;
        if (r && r.ok) {
          const lvl = clampLevel(r.level, 0);
          classifierResult = { level: lvl, reasons: [r.reason || "model"] };
          modelRequestOk = true;
          // Cache only on success.
          try { await sessionSet({ [cacheId]: { level: lvl, at: Date.now() } }); } catch (e) {}
          return;
        }
        // Failure (including no key): fall back to rule judgment, do not cache.
        modelRequestOk = false;
        const ctx = { url: location.href, hostname: hostname(), counts, blockedDomains };
        const cls = (window.DopamineClassifier && window.DopamineClassifier.getClassifier)
          ? window.DopamineClassifier.getClassifier("rule")
          : null;
        if (cls) {
          const res = await cls.classify(ctx);
          if (myGen !== activeApplyGen) return;
          if (res && typeof res.level === "number") {
            classifierResult = { level: res.level, reasons: Array.isArray(res.reasons) ? res.reasons.concat(["model failed, rule fallback"]) : ["model failed, rule fallback"] };
            return;
          }
        }
        if (myGen !== activeApplyGen) return;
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
      effectiveLevel: currentLevel,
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
      cssPasses: cssPasses,
      maxAppliedLevel: maxAppliedLevel,
      // Effects are restored on level drop now, so no reload is required.
      needsReload: false,
      reasons: classifierResult.reasons,
    };
  }

  // Available in the extension's isolated console context.
  try { window.__dopamineDebug = getDebugInfo; } catch (e) {}

  // Undo the effects of levels above `newLevel` so a level drop does not need
  // a reload. Restores display, inline styles, mute state, favicons, CSS.
  function restoreTo(newLevel) {
    try {
      if (newLevel < 4) {
        for (const el of Array.from(hiddenByLevel4)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        hiddenByLevel4.clear();
      }
      if (newLevel < 3) {
        for (const ph of Array.from(createdPlaceholders)) {
          const owner = placeholderOwner.get(ph);
          if (owner && (owner.tagName === "VIDEO" || owner.tagName === "CANVAS")) {
            removePlaceholder(owner);
            if (owner.isConnected) restoreStyle(owner);
          }
        }
        for (const n of Array.from(disabledStyleNodes)) {
          try { n.disabled = false; } catch (e) {}
        }
        disabledStyleNodes.clear();
        for (const el of Array.from(strippedElements)) {
          if (el && el.isConnected) restoreStyle(el);
        }
        strippedElements.clear();
        hiddenByLevel3.clear();
        didInitialCssPass = false;
        cssNeeded = false;
        cssPasses = 0;
        lastCssPassAt = 0;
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
          const wasPaused = mediaOriginalPaused.get(el);
          if (wasPaused === false) {
            try { el.play(); } catch (e) {}
          }
        }
        mutedElements.clear();
        imagePlaceholdersRemoved = false;
      }
      if (newLevel < 1) {
        const ov = document.getElementById("db-mono-overlay");
        if (ov) ov.remove();
        for (const [link, href] of faviconOriginals) {
          try {
            if (href === null || href === undefined) link.removeAttribute("href");
            else link.href = href;
          } catch (e) {}
        }
        faviconOriginals.clear();
        if (insertedFaviconLink) {
          try { insertedFaviconLink.remove(); } catch (e) {}
          insertedFaviconLink = null;
        }
        try {
          document.querySelectorAll('link[rel*="icon"][data-db-internal="1"]').forEach((n) => { try { n.remove(); } catch (e) {} });
        } catch (e) {}
        faviconsDone = false;
        faviconAttempts = 0;
      }
      // Reset processed levels so raising again re-applies.
      for (const el of Array.from(transformedElements)) {
        try { processedLevels.delete(el); } catch (e) {}
      }
      transformedElements.clear();
      modifiedElements.clear();
      maxAppliedLevel = newLevel;
    } catch (e) {}
  }

  function applyBaseline(level) {
    if (level < currentLevel) restoreTo(level);
    currentLevel = level;
    if (currentLevel < 3) cssNeeded = false;
    if (currentLevel < 4) imagePlaceholdersRemoved = false;
    if (currentLevel > maxAppliedLevel) maxAppliedLevel = currentLevel;
    applyClasses(currentLevel);
    setLevelAttr(currentLevel);
    if (currentLevel >= 1 && !faviconsDone) {
      replaceFavicons();
      setTimeout(replaceFavicons, 1000);
    }
    pendingRoots.add(document.documentElement);
    if (document.body) pendingRoots.add(document.body);
    if (isProcessing) {
      processQueued = true;
    } else {
      lastProcessTime = Date.now();
      processPending();
    }
    scheduleProcess();
  }

  async function applySettings() {
    const gen = ++activeApplyGen;
    const data = await storageGet(["enabled", "globalLevel", "siteOverrides", "classifierMode", "blockedDomains"]);
    if (gen !== activeApplyGen) return;
    enabled = data.enabled !== false;
    globalLevel = clampLevel(data.globalLevel, 1);
    siteOverrides = normalizeOverrides(data.siteOverrides);
    classifierMode = data.classifierMode || "rule";
    blockedDomains = data.blockedDomains || [];

    // A parent-domain override applies to subdomains, like the blocked list.
    userLevel = enabled ? levelForHost(siteOverrides, hostname(), globalLevel) : 0;

    // Apply the user level immediately so model inference (up to 8s) does not
    // delay the visible level change.
    applyBaseline(userLevel);

    if (enabled && userLevel > 0) {
      await runClassifier(gen);
      if (gen !== activeApplyGen) return;
    } else {
      classifierResult = { level: 0, reasons: [enabled ? "level 0" : "disabled"] };
      modelRequestOk = false;
    }

    // Compute final level.
    let newLevel = userLevel;
    if (classifierMode === "model" && enabled && userLevel > 0) {
      if (modelRequestOk) newLevel = Math.min(userLevel, clampLevel(classifierResult.level, 0));
      else newLevel = userLevel; // fallback to rule judgment
    }
    if (newLevel === currentLevel) return;
    applyBaseline(newLevel);
  }

  function setupScrollTracking() {
    try {
      window.addEventListener("scroll", () => { scrollingUntil = Date.now() + 200; }, true, { passive: true });
    } catch (e) {}
  }

  // At Level 2+ the placeholder sits inside the card's link, so clicking it
  // would open the video/short. Stop navigation to Shorts at that level.
  function setupShortsBlock() {
    document.addEventListener("click", (e) => {
      if (currentLevel < 2) return;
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

  // The popup asks for live state, so its numbers always match this tab.
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== "db-get-debug") return;
      try {
        sendResponse({ ok: true, info: getDebugInfo(), url: location.href });
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e) });
      }
    });
  } catch (e) {}

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.enabled || changes.globalLevel || changes.siteOverrides || changes.blockedDomains || changes.classifierMode) {
        applySettings();
      }
    });
  } catch (e) {}
})();
