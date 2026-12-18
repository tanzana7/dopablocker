(function (root) {
  "use strict";

  const CANDIDATES = "h1,h2,h3,h4,h5,h6,[role='heading'],a,figcaption,[data-testid='tweetText']";
const CARD = "article,[role='article'],li,[data-testid='tweet'],[data-testid='cellInnerDiv']";
  const FORBIDDEN = "script,style,noscript,svg,template,iframe,head,input,textarea,select,[contenteditable],nav,footer,[role='navigation'],[role='menubar'],[role='toolbar'],button";
  // Keep in step with llm-text-filter.js DEFAULT_PRESET; this file loads without it.
  const DEFAULT_PRESET = "v14_fast";
  let processed = new WeakMap();
  let targetStates = new WeakMap();
  let sourceTexts = new WeakMap();
  const queued = new Set();
  let enabled = false;
  let active = false;
  let preset = DEFAULT_PRESET;
  let hasApiKey = false;
  let apiKeyTag = "";
  let currentUrl = "";
  let gen = 0;
  let timer = null;
  let pendingCount = 0;
  let checkedCount = 0;
  let errorCount = 0;
  let lastError = "";
  let invalidKey = false;
  let creditLimitUntil = 0;
  let currentLevel = null;
  let lastReadingMode = false;
  // Failed texts back off (5s, 10s, ... up to 5 min) so a failing candidate
  // is not resent on every scan.
  const failures = new Map();
  function noteFailure(text) {
    if (!text) return;
    pruneFailures();
    const prev = failures.get(text);
    const count = prev ? Math.min(prev.count + 1, 7) : 1;
    const delay = Math.min(300000, 5000 * Math.pow(2, count - 1));
    failures.set(text, { count: count, until: Date.now() + delay });
    if (failures.size > 1000) {
      const oldest = Array.from(failures.keys())[0];
      failures.delete(oldest);
    }
  }
  function inBackoff(text) {
    pruneFailures();
    const f = failures.get(text);
    return !!(f && Date.now() < f.until);
  }
  function pruneFailures() {
    const now = Date.now();
    for (const [text, f] of Array.from(failures.entries())) {
      if (!f || typeof f.count !== "number") failures.delete(text);
      else if (f.until > 0 && f.until <= now) f.until = 0;
    }
  }
  let styleNode = null;
  let mutationObserver = null;

  function normalizedText(text) { return String(text || "").replace(/\s+/g, " ").trim(); }

  function candidateText(text) {
    const value = normalizedText(text);
    let truncated = value.length > 500 ? value.slice(0, 500) : value;
    // Do not split a surrogate pair at the 500-character boundary.
    if (truncated.length === 500) {
      const last = truncated.charCodeAt(499);
      if (last >= 0xD800 && last <= 0xDBFF) truncated = truncated.slice(0, 499);
    }
    return truncated.trimEnd();
  }

  function isClassifiableText(text) {
    const value = normalizedText(text);
    if (Array.from(value).length < 8 || /^https?:\/\/\S+$/i.test(value)) return false;
    const meaningful = value.replace(/[年月日時分秒曜日火水木金土日午前午後]/gu, "");
    const letters = meaningful.match(/\p{L}/gu) || [];
    return letters.length >= 2;
  }

  function excluded(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el.closest && el.closest("[data-db-internal='1'],#db-mono-overlay,#db-style,#db-reading,#db-reading-style,#db-text-filter-style,.db-placeholder,.db-mono-overlay")) return true;
    if (el.matches && el.matches(FORBIDDEN)) return true;
    if (el.closest && el.closest(FORBIDDEN)) return true;
    for (let node = el; node; node = node.parentElement) {
      if (node.hidden || node.getAttribute && node.getAttribute("aria-hidden") === "true") return true;
      if (!(node.hasAttribute && node.hasAttribute("data-db-text-hidden"))) {
        try {
          const style = root.getComputedStyle && root.getComputedStyle(node);
          if (style && (style.display === "none" || style.visibility === "hidden")) return true;
        } catch (e) {}
      }
    }
    const header = el.closest && el.closest("header");
    if (header && !(el.closest && el.closest("article"))) return true;
    if (el.tagName === "H1" && /youtube.com/i.test(currentUrl || "") && /watch/i.test(currentUrl || "")) return true;
    return false;
  }

  function safeContainer(node) {
    if (!node || !node.matches || !node.matches(CARD)) return false;
    const tag = (node.tagName || "").toLowerCase();
    const isSocial = node.matches("[data-testid='tweet']");
    if (tag === "article" && !isSocial) {
      const parent = node.parentElement;
      if (!parent) return false;
      const parentTag = (parent.tagName || "").toLowerCase();
      if (["main", "body", "html"].includes(parentTag) || parent.getAttribute && parent.getAttribute("role") === "main") return false;
      if (node.querySelectorAll && node.querySelectorAll("h1").length) return false;
      const siblings = Array.from(parent.children || []).filter((child) => child.matches && child.matches("article"));
      if (siblings.length < 2 || node.querySelectorAll("p").length > 1) return false;
    }
    if (["html", "body", "main"].includes(tag) || (node.getAttribute && node.getAttribute("role") === "main")) return false;
    const textLen = normalizedText(node.innerText || node.textContent).length;
    if (textLen > 800) return false;
    if (node.querySelectorAll && node.querySelectorAll("h1,h2,h3,h4,h5,h6,[role='heading'],article").length > 1) return false;
    const win = node.ownerDocument && node.ownerDocument.defaultView;
    if (win && typeof node.getBoundingClientRect === "function") {
      const rect = node.getBoundingClientRect();
      if (rect.height > win.innerHeight * 1.5 && textLen > 600) return false;
    }
    return true;
  }

  function resolveHideTarget(el) {
    if (!el || excluded(el)) return el;
    let node = el;
    for (let depth = 0; node && depth <= 6; depth++, node = node.parentElement) {
      if (depth > 0 && safeContainer(node)) return node;
    }
    return el;
  }

  function ensureStyle() {
    if (!root.document || styleNode && styleNode.isConnected) return;
    const doc = root.document;
    styleNode = doc.createElement("style");
    styleNode.id = "db-text-filter-style";
    styleNode.setAttribute("data-db-internal", "1");
    styleNode.textContent = '[data-db-text-hidden="1"] { display: none !important; }';
    (doc.head || doc.documentElement).appendChild(styleNode);
  }

  function restore() {
    if (!root.document) return;
    root.document.querySelectorAll('[data-db-text-hidden="1"]').forEach((el) => el.removeAttribute("data-db-text-hidden"));
    if (styleNode && styleNode.parentNode) styleNode.parentNode.removeChild(styleNode);
    styleNode = null;
    queued.clear();
  }

  function candidatePriority(el) {
    const tag = (el.tagName || "").toLowerCase();
    return /^h[1-6]$/.test(tag) || el.getAttribute("role") === "heading" ? 3 :
      el.matches("[data-testid='tweetText'],blockquote,[data-testid='tweet']") ? 2 : 1;
  }
  function enqueue(el, text) {
    text = candidateText(text);
    if (inBackoff(text)) return;
    const priorSourceText = sourceTexts.get(el);
    if (priorSourceText === text) return;
    const target = resolveHideTarget(el);
    if (!target || excluded(target)) return;
    sourceTexts.set(el, text);
    if (el.tagName === "A" && el.querySelector && el.querySelector("h1,h2,h3,h4,h5,h6,[role='heading'],p")) return;
    const priority = candidatePriority(el);
    const currentState = targetStates.get(target);
    if (currentState && currentState.sourceEl !== el && currentState.sourceEl.isConnected && contains(target, currentState.sourceEl) && currentState.priority >= priority) return;
    const queuedItem = findQueuedTarget(target);
    if (queuedItem) {
      if (isClassifiableText(text)) {
        const priority = candidatePriority(el);
        if (priority > queuedItem.priority) {
          queuedItem.text = text;
          queuedItem.source = el;
          queuedItem.priority = priority;
          processed.set(target, text);
          targetStates.set(target, { sourceEl: el, text, priority, status: "pending", hidden: false });
        }
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, 350);
      }
      return;
    }
    if (priorSourceText === undefined && processed.has(target)) return;
    if (priorSourceText !== undefined && processed.get(target) !== text) {
      const state = targetStates.get(target);
      if (!state || state.sourceEl === el || target === el) {
        if (target.hasAttribute("data-db-text-hidden")) target.removeAttribute("data-db-text-hidden");
        processed.delete(target);
        targetStates.delete(target);
      }
    }
    if (!isClassifiableText(text)) return;
    if (processed.get(target) === text) return;
    processed.set(target, text);
    targetStates.set(target, { sourceEl: el, text, priority, status: "pending", hidden: false });
    queued.add({ target, text, source: el, priority, gen });
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 350);
  }

  function findQueuedTarget(target) {
    for (const item of queued) if (item.target === target) return item;
    return null;
  }

  function invalidateChangedTarget(target) {
    const state = targetStates.get(target);
    if (!state) return;
    if (!state.sourceEl.isConnected || !contains(target, state.sourceEl) || candidateText(state.sourceEl.innerText || state.sourceEl.textContent) !== state.text) {
      target.removeAttribute("data-db-text-hidden");
      targetStates.delete(target);
      processed.delete(target);
      for (const item of queued) if (item.target === target) queued.delete(item);
    }
  }

  function contains(parent, child) {
    if (parent && typeof parent.contains === "function") return parent.contains(child);
    for (let node = child; node; node = node.parentElement) if (node === parent) return true;
    return false;
  }

  function scan(rootNode) {
    if (!active || !rootNode) return;
    if (rootNode.nodeType === 1) {
      invalidateChangedTarget(rootNode);
      for (let node = rootNode.parentElement; node; node = node.parentElement) invalidateChangedTarget(node);
      if (rootNode.hasAttribute && rootNode.hasAttribute("data-db-text-hidden")) invalidateChangedTarget(rootNode);
    }
    if (rootNode.querySelectorAll) rootNode.querySelectorAll('[data-db-text-hidden="1"]').forEach(invalidateChangedTarget);
    const targets = [];
    if (rootNode.nodeType === 1) targets.push(resolveHideTarget(rootNode));
    if (rootNode.querySelectorAll) rootNode.querySelectorAll(CANDIDATES).forEach((el) => targets.push(resolveHideTarget(el)));
    targets.filter(Boolean).forEach(invalidateChangedTarget);
    const nodes = [];
    if (rootNode.nodeType === 1 && rootNode.matches && rootNode.matches(CANDIDATES)) nodes.push(rootNode);
    if (rootNode.querySelectorAll) nodes.push(...rootNode.querySelectorAll(CANDIDATES));
    nodes.forEach((el) => {
      let text = candidateText(el.innerText || el.textContent);
      const prior = sourceTexts.get(el);
      if (prior !== undefined && prior !== text) {
        let hiddenNode = el;
        while (hiddenNode && hiddenNode.nodeType === 1) {
          if (hiddenNode.hasAttribute && hiddenNode.hasAttribute("data-db-text-hidden")) {
            const state = targetStates.get(hiddenNode);
            if (!state || state.sourceEl === el || hiddenNode === el) {
              hiddenNode.removeAttribute("data-db-text-hidden");
              processed.delete(hiddenNode);
              targetStates.delete(hiddenNode);
              for (const item of queued) if (item.target === hiddenNode) queued.delete(item);
            }
          }
          hiddenNode = hiddenNode.parentElement;
        }
        const target = resolveHideTarget(el);
        const state = targetStates.get(target);
        if (!state || state.sourceEl === el || target === el) {
          processed.delete(target); targetStates.delete(target);
          for (const item of queued) if (item.target === target) queued.delete(item);
        }
        sourceTexts.delete(el);
      }
      if (excluded(el)) return;
      enqueue(el, text);
    });
  }

  function priority(item) {
    if (!item.target || !item.target.getBoundingClientRect) return 1;
    const rect = item.target.getBoundingClientRect();
    const win = item.target.ownerDocument.defaultView;
    return rect.bottom >= 0 && rect.top <= win.innerHeight ? 0 : 1;
  }

  async function flush() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (Date.now() < creditLimitUntil) {
      timer = setTimeout(flush, Math.max(100, creditLimitUntil - Date.now()));
      return;
    }
    if (!active || !root.chrome || !root.chrome.runtime) return;
    const batch = Array.from(queued).sort((a, b) => priority(a) - priority(b)).slice(0, 10);
    batch.forEach((item) => queued.delete(item));
    if (!batch.length) return;
    const requestGen = gen;
    pendingCount += batch.length;
    try {
      const response = await new Promise((resolve) => {
        root.chrome.runtime.sendMessage({ type: "classifyTexts", texts: batch.map((item) => item.text), preset }, resolve);
      });
      if (requestGen !== gen || !active) return;
      const creditLimit = !!(response && (response.reason === "credit limit" ||
        (Array.isArray(response.results) && response.results.some((r) => r && r.label == null && r.error === "credit limit"))));
      if (creditLimit) creditLimitUntil = Date.now() + 60000;
      if (!response || !response.ok || !Array.isArray(response.results)) {
        errorCount += batch.length;
        lastError = response && response.reason ? response.reason : "request failed";
        if (creditLimit) {
          // No per-text backoff: the 60s suppression above is the throttle,
          // and the batch is retried once it lifts.
          batch.forEach((item) => { if (!queued.has(item)) queued.add(item); });
        } else {
          batch.forEach((item) => { noteFailure(item.text); });
          batch.forEach((item) => { processed.delete(item.target); if (item && item.source) sourceTexts.delete(item.source); });
        }
        return;
      }
      errorCount = 0;
      lastError = "";
      invalidKey = response.invalidKey === true;
      response.results.forEach((result, index) => {
        const item = batch[index];
        const state = item && targetStates.get(item.target);
        if (!item || item.gen !== gen || !item.target || !item.target.isConnected || processed.get(item.target) !== item.text || !state || state.sourceEl !== item.source || !item.source.isConnected || !contains(item.target, item.source) || candidateText(item.source.innerText || item.source.textContent) !== item.text) return;
        if (!result || result.label == null) {
          errorCount++;
          lastError = result && result.error ? result.error : "invalid model output";
          if (result && result.error === "credit limit") {
            // 60s suppression (set above) replaces the 5s failure backoff;
            // keep the item queued so it is retried after the suppression.
            if (!queued.has(item)) queued.add(item);
          } else {
            noteFailure(item.text);
            processed.delete(item.target);
            if (item && item.source) sourceTexts.delete(item.source);
          }
        } else if (result.label === 1) {
          failures.delete(item.text);
          item.target.setAttribute("data-db-text-hidden", "1");
          state.status = "classified";
          state.hidden = true;
        } else {
          failures.delete(item.text);
          state.status = "classified";
        }
      });
    } catch (error) {
      if (requestGen === gen) {
        errorCount += batch.length;
        lastError = String(error && error.message || error);
        batch.forEach((item) => { noteFailure(item.text); processed.delete(item.target); if (item && item.source) sourceTexts.delete(item.source); });
      }
    } finally {
      if (requestGen === gen) {
        pendingCount = Math.max(0, pendingCount - batch.length);
        checkedCount += batch.length;
      }
      if (active && queued.size) { if (timer) clearTimeout(timer); timer = setTimeout(flush, 0); }
    }
  }

  function configure(config) {
    config = config || {};
    const nextEnabled = !!config.enabled;
    const nextPreset = config.preset || DEFAULT_PRESET;
    const nextKey = !!config.hasApiKey;
    const nextUrl = config.url || (root.location && root.location.href) || "";
    const nextKeyTag = String(config.apiKeyTag || "");
    const nextLevel = typeof config.level === "number" ? config.level :
      (typeof config.baseLevel === "number" ? config.baseLevel :
      (typeof config.effectiveLevel === "number" ? config.effectiveLevel : currentLevel));
    const nextReadingMode = !!config.readingMode;
    const changed = nextEnabled !== enabled || nextPreset !== preset || nextKey !== hasApiKey || nextKeyTag !== apiKeyTag || nextUrl !== currentUrl || nextLevel !== currentLevel;
    enabled = nextEnabled;
    preset = nextPreset;
    hasApiKey = nextKey;
    apiKeyTag = nextKeyTag;
    currentUrl = nextUrl;
    currentLevel = nextLevel;
    if (nextReadingMode !== lastReadingMode) creditLimitUntil = 0;
    lastReadingMode = nextReadingMode;
    if (changed) {
      gen++;
      if (timer) clearTimeout(timer);
      timer = null;
      restore();
      processed = new WeakMap();
      targetStates = new WeakMap();
      sourceTexts = new WeakMap();
      pendingCount = 0;
      checkedCount = 0;
      errorCount = 0;
      lastError = "";
      invalidKey = false;
      creditLimitUntil = 0;
      failures.clear();
    }
    active = enabled && hasApiKey && !config.readingMode;
    if (active) {
      ensureStyle();
      scan(root.document);
      if (!mutationObserver && root.document && root.document.documentElement && typeof MutationObserver !== "undefined") {
        let pendingNodes = [];
        let debounceTimer = null;
        mutationObserver = new MutationObserver((mutations) => {
          const added = [];
          mutations.forEach((mutation) => {
            mutation.addedNodes.forEach((node) => { if (node.nodeType === 1) added.push(node); });
            if (mutation.type === "characterData" && mutation.target.parentElement) added.push(mutation.target.parentElement);
            if (mutation.type === "childList" && mutation.target.nodeType === 1) added.push(mutation.target);
          });
          if (!added.length) return;
          pendingNodes = pendingNodes.concat(added);
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            const nodes = pendingNodes;
            pendingNodes = [];
            debounceTimer = null;
            if (nodes.length) observeNodes(nodes);
          }, 150);
        });
        mutationObserver.observe(root.document.documentElement, { childList: true, subtree: true, characterData: true });
      }
    } else if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
  }

  function observeNodes(nodes) {
    if (!active) return;
    (nodes || []).forEach(scan);
  }

  function getStats() {
    return {
      enabled,
      active,
      preset,
      hasApiKey,
      hiddenCount: root.document ? root.document.querySelectorAll('[data-db-text-hidden="1"]').length : 0,
      checkedCount,
      pendingCount,
      errorCount,
      lastError,
      invalidKey,
    };
  }

  // Single-instance takeover, same reason as content.js: a re-injected
  // copy must stop the previous copy's observer/timer and restore what
  // it hid, instead of stacking a second observer on the page.
  function teardown() {
    try {
      enabled = false;
      active = false;
      gen++;
      if (timer) { clearTimeout(timer); timer = null; }
      if (mutationObserver) { try { mutationObserver.disconnect(); } catch (e) {} mutationObserver = null; }
      restore();
      queued.clear();
      pendingCount = 0;
    } catch (e) {}
  }
  const api = { DEFAULT_PRESET, isClassifiableText, resolveHideTarget, configure, observeNodes, getStats, flush, noteFailure, inBackoff, pruneFailures, teardown };
  try {
    const prev = root.__dbTextFilterInstance;
    if (prev && typeof prev.teardown === "function") { try { prev.teardown(); } catch (e) {} }
    root.__dbTextFilterInstance = { teardown: teardown };
  } catch (e) {}
  root.DBTextFilter = api;
  if (typeof globalThis !== "undefined") globalThis.DBTextFilter = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
