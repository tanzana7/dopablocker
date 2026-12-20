// popup.js
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : fb);
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const levelForHost = (o, h, g) => (S.levelForHost ? S.levelForHost(o, h, g) : g);
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));
  const normalizeDisabledSites = (m) => (S.normalizeDisabledSites ? S.normalizeDisabledSites(m) : (m && typeof m === "object" ? m : {}));
  const isHostDisabled = (m, h) => (S.isHostDisabled ? S.isHostDisabled(m, h) : !!(h && m && m[h]));
  const normalizeSiteCustomModes = (m) => (S.normalizeSiteCustomModes ? S.normalizeSiteCustomModes(m) : (m && typeof m === "object" ? m : {}));
  const isSiteCustomMode = (m, h) => (S.isSiteCustomMode ? S.isSiteCustomMode(m, h) : !!(h && m && m[h] === true));
  const findSiteCustomSettingsForHost = (m, h) => {
    if (S.findSiteCustomSettingsForHost) return S.findSiteCustomSettingsForHost(m, h);
    return (h && m && m[h]) ? { host: h, key: h, value: m[h] } : null;
  };
  const resolveEffective = (data, h, now) => {
    if (S.resolveEffective) return S.resolveEffective(data, h, now);
    return { path: "level", level: clampLevel(data && data.globalLevel, 0), baseUserLevel: clampLevel(data && data.globalLevel, 0), features: normalizeCustomSettings(null), overrideKey: null };
  };

  // shared.js may hand back the settings map itself or a wrapper around it, so
  // read the settings off whichever field carries them.
  function siteCustomSettingsOf(found) {
    if (!found || typeof found !== "object") return null;
    if (found.settings) return found.settings;
    if (found.value) return found.value;
    if (found.customSettings) return found.customSettings;
    return found;
  }

  function getStorage(keys) { return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {}))); }
  function setStorage(obj) { return new Promise((resolve) => { try { chrome.storage.local.set(obj, () => { if (chrome.runtime.lastError) { resolve(false); return; } resolve(true); }); } catch (e) { resolve(false); } }); }

  function activeTab() { return new Promise((resolve) => { chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve((tabs && tabs[0]) || null)); }); }
  // --- Re-injection / takeover for orphaned or stale tabs ---
  // A tab can be unapplied three ways: its content script was orphaned by
  // an extension reload/update (sendMessage: no receiver), it still runs
  // older code than this popup/background (files replaced on disk; the
  // old instance still answers, so nothing ever replaced it), or its main
  // thread is too busy to answer in time. The old fallback only handled
  // the first, treated a timeout as final, and -- because content.js had
  // no single-instance guard -- every retry stacked another full instance
  // (observers, capture listeners, apply chains) until the page stopped
  // responding to clicks and only closing the tab recovered.
  // Now: content.js/text-filter.js/early.js each take over from the
  // previous instance, replies carry a build id so stale code is
  // detected and replaced, timeouts retry before recovering, the
  // injection claim window stops retry loops, and if recovery still
  // fails an emergency DOM cleanup strips everything of ours that could
  // cover the page, so the tab stays clickable without being closed.
  // Bump DB_BUILD together with content.js on every content-side fix.

  const DB_BUILD = S.DB_BUILD || "2026-12-21-toggle3";
  const CONTENT_FILES = ["shared.js", "early.js", "readability.js", "classifier.js", "text-filter.js", "content.js"];

  function sendToTab(tabId, msg, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      setTimeout(() => finish({ status: "timeout" }), timeoutMs);
      try {
        chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }, (res) => {
          if (chrome.runtime.lastError) { finish({ status: "no-receiver" }); return; }
          finish({ status: "reply", res: res });
        });
      } catch (e) { finish({ status: "no-receiver" }); }
    });
  }

  function replyBuild(res) {
    if (!res || typeof res !== "object") return null;
    if (typeof res.build === "string") return res.build;
    if (res.info && typeof res.info.build === "string") return res.info.build;
    return null;
  }

  // Synchronous check-and-set inside the page. Popup and background both run
  // this on the page's main thread, so they cannot both claim the same tab.
  // Returns true (claimed), false (claimed recently by another context), or
  // null (scripting refused, e.g. a restricted page). windowMs 0 = permanent.
  async function claimInjection(tabId, world, key, windowMs) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return null;
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        world: world,
        func: (k, w) => {
          const now = Date.now();
          if (self[k] && (w === 0 || now - self[k] < w)) return false;
          self[k] = now;
          return true;
        },
        args: [key, windowMs],
      });
      return !!(r && r[0] && r[0].result);
    } catch (e) { return null; }
  }

  function releaseInjection(tabId, world, key) {
    try {
      const p = chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        world: world,
        func: (k) => { try { delete self[k]; } catch (e) { self[k] = 0; } },
        args: [key],
      });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }

  // Last-resort, content-script-independent cleanup: tear down any
  // registered instance, then strip every node/class of ours that could
  // cover the page or intercept clicks. Fail-open on purpose -- a page
  // that is merely unfiltered beats a page that cannot be clicked.
  async function emergencyCleanup(tabId) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return false;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        func: () => {
          try { const p = self.__dbContentInstance; if (p && p.teardown) p.teardown(); } catch (e) {}
          try { const t = self.__dbTextFilterInstance; if (t && t.teardown) t.teardown(); } catch (e) {}
          try { const a = self.__dbEarlyInstance; if (a && a.teardown) a.teardown(); } catch (e) {}
          const q = (sel) => { try { return Array.from(document.querySelectorAll(sel)); } catch (e) { return []; } };
          q(".db-mono-overlay, .db-placeholder, #db-style, #db-text-filter-style, #db-reading-style").forEach((n) => { try { n.remove(); } catch (e) {} });
          q('[data-db-text-hidden="1"]').forEach((n) => { try { n.removeAttribute("data-db-text-hidden"); } catch (e) {} });
          q("img, video, canvas, svg").forEach((n) => {
            try { if (n.style && n.style.display === "none") n.style.display = ""; } catch (e) {}
          });
          try {
            const html = document.documentElement;
            if (html && html.classList) html.classList.remove("db-mono", "db-mono-root", "db-max", "db-no-anim");
            if (html) { html.setAttribute("data-dopamine-level", "0"); html.setAttribute("data-dopamine-webgl", "0"); }
            // A reading container only goes if the real page is still
            // there underneath; otherwise it is the only content left.
            const reading = document.getElementById("db-reading");
            if (reading && document.body &&
                Array.from(document.body.children).some((n) => n !== reading && !(n.getAttribute && n.getAttribute("data-db-internal") === "1"))) {
              reading.remove();
              if (html && html.classList) html.classList.remove("db-reading-mode");
            }
          } catch (e) {}
        },
      });
      return true;
    } catch (e) { return false; }
  }

  // What is already in the tab's isolated world: the registered content
  // build (null for pre-takeover code / no instance) and which heavy
  // globals can be skipped on re-injection.
  async function probeTab(tabId) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return null;
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [0] },
        func: () => {
          try {
            return {
              build: (self.__dbContentInstance && self.__dbContentInstance.build) || null,
              readability: typeof Readability !== "undefined",
              classifier: !!self.DopamineClassifier,
            };
          } catch (e) {
            return { build: null, readability: false, classifier: false };
          }
        },
      });
      return (r && r[0] && r[0].result) || null;
    } catch (e) { return null; }
  }

  // Returns "injected", "denied" (another context is injecting this tab), or
  // "failed". Concurrent calls for the same tab share one injection. The
  // 15s claim window is the anti-death-spiral: a tab that keeps failing
  // is retried at most once per window, not on every popup poll.
  const reinjectInFlight = new Map();
  function reinjectContent(tab, probe) {
    const existing = reinjectInFlight.get(tab.id);
    if (existing) return existing;
    const p = (async () => {
      const claimed = await claimInjection(tab.id, "ISOLATED", "__dbReinjectAt", 15000);
      if (claimed === false) return "denied";
      if (claimed === null) return "failed";
      // Skip only readability.js when already there: re-parsing it (90KB)
      // on every recovery is main-thread time the page feels. classifier.js
      // is always reloaded (small, load-safe) so a stale/broken classifier
      // in the tab is replaced instead of kept. The rest take over from
      // their previous instance.
      const files = CONTENT_FILES.filter((f) =>
        !(f === "readability.js" && probe && probe.readability));
      let contentOk = false;
      for (const file of files) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: [file] });
          if (file === "content.js") contentOk = true;
        } catch (e) { /* keep going: one file must not stop content.js */ }
      }
      const hookClaimed = await claimInjection(tab.id, "MAIN", "__dbWebglHookAt", 0);
      if (hookClaimed) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, world: "MAIN", files: ["inject.js"] });
        } catch (e) { releaseInjection(tab.id, "MAIN", "__dbWebglHookAt"); }
      }
      if (!contentOk) releaseInjection(tab.id, "ISOLATED", "__dbReinjectAt");
      return contentOk ? "injected" : "failed";
    })();
    reinjectInFlight.set(tab.id, p);
    const clear = () => { if (reinjectInFlight.get(tab.id) === p) reinjectInFlight.delete(tab.id); };
    p.then(clear, clear);
    return p;
  }

  // Send to the tab's top frame, recovering the tab first when it has no
  // live receiver, runs stale code, or does not answer. Non-http(s) tabs
  // are never injected into. Resolves to the reply, or null when there is
  // no usable receiver (the page has still been left clickable).
  async function sendToTabWithReinject(tab, msg) {
    if (!tab || typeof tab.id !== "number") return null;
    let first = await sendToTab(tab.id, msg, 1200);
    if (first.status === "reply" && replyBuild(first.res) === DB_BUILD) return first.res;
    if (first.status === "timeout") {
      // Busy main thread is not a dead tab: give it one longer chance
      // before taking over.
      first = await sendToTab(tab.id, msg, 2500);
      if (first.status === "reply" && replyBuild(first.res) === DB_BUILD) return first.res;
    }
    if (!/^https?:\/\//i.test(tab.url || "")) return null;
    const probe = await probeTab(tab.id);
    // Pre-takeover code has no registered instance to tear itself down,
    // so strip its DOM blockers directly before the new instance lands.
    if (!probe || !probe.build) await emergencyCleanup(tab.id);
    const outcome = await reinjectContent(tab, probe);
    if (outcome === "denied") {
      // Another context (background/popup) is mid-injection: wait for its
      // copy to start answering instead of reporting failure.
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const retry = await sendToTab(tab.id, msg, 1000);
        if (retry.status === "reply" && replyBuild(retry.res) === DB_BUILD) return retry.res;
      }
      await emergencyCleanup(tab.id);
      return null;
    }
    if (outcome !== "injected") {
      await emergencyCleanup(tab.id);
      return null;
    }
    const second = await sendToTab(tab.id, msg, 3000);
    if (second.status === "reply" && replyBuild(second.res) === DB_BUILD) {
      // Verified live: free the claim so a later orphaning recovers at
      // once. The build check above prevents reinjection loops.
      releaseInjection(tab.id, "ISOLATED", "__dbReinjectAt");
      return second.res;
    }
    // Injected but still not answering: strip our blockers so the page
    // is clickable even though applying failed.
    await emergencyCleanup(tab.id);
    return null;
  }

  async function liveDebug(tab) {
    const res = await sendToTabWithReinject(tab, { type: "db-get-debug" });
    return res && res.ok && res.info ? res.info : null;
  }

  const FEATURES = S.CUSTOM_FEATURES || ["mono","favicon","animStop","imageFrame","imageRemove","mediaMute","shortsBlock","videoCanvasBlock","webglDisable","scrollStop","shortsHide"];
  const LEVEL_NAMES = ["なし", "弱め", "強め", "MAX"];
  const LEVEL_EFFECTS = [
    "レベル0：画面はそのままです",
    "レベル1：画面をモノクロにします",
    "レベル2：画像を文字だけの枠にし、動画の自動再生を止めます",
    "MAX：画像を消し、記事は読みやすい表示にします",
    "カスタム：使う機能を自分で選びます",
  ];
  const MAX_LEVEL = LEVEL_NAMES.length - 1;
  // Custom is a switch under the bar, not a slider step: the bar is 0..MAX
  // and greys out while custom mode is on.
  // Site-override slider step -> stored override level; step 0 clears the
  // override. SITE_CUSTOM_INDEX is an internal commit step only (the site
  // custom switch), never a slider position.
  const OVERRIDE_STEPS = [null, 0, 1, 2, 3];
  const SITE_CUSTOM_INDEX = 5;
  const OVERRIDE_VALUES = ["共通設定を使う", "なし", "弱め", "強め", "MAX"];

  let currentMode = "level";
  let currentClassifierMode = "rule";
  let hasAdaptionKey = false;
  let currentLevel = 0;
  let host = "";
  let debugPollId = null;
  let overrides = {};
  let customSettings = normalizeCustomSettings({});
  // Whether a global custom set was ever saved. customSettings itself is
  // always normalized to all feature keys, so its key count cannot tell a
  // never-saved set (seed from the current level) from a saved all-off set.
  let customSettingsSaved = false;
  let customSaveInFlight = false;
  function isSavedCustomSettings(v) {
    return !!(v && typeof v === "object" && !Array.isArray(v) &&
      FEATURES.some((f) => Object.prototype.hasOwnProperty.call(v, f)));
  }
  let siteCustomModes = {};
  let siteCustomSettings = normalizeSiteCustomSettings({});
  let disabledSites = {};
  let siteOverrideExpiry = {};
  let escapeOverrides = {};
  let siteDisabled = false;
  let siteCustomMode = false;
  let lastEffectiveLevel = null;
  let isHttpPage = false;
  let isEnabled = true;

  // Ask the content script in the active tab to apply settings at once.
  // The storage listener in content.js also fires, but a direct message makes
  // the change immediate even if the storage event is missed.
  async function applyToActiveTab() {
    const tab = await activeTab();
    if (!tab || typeof tab.id !== "number") return false;
    const res = await sendToTabWithReinject(tab, { type: "db-apply-settings" });
    return !!(res && res.ok);
  }

  function setHint(msg) {
    const el = $("levelHint");
    if (!el) return;
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  // Cross-context lock (popup/options/background share one name) so a
  // read-modify-write in one context cannot be overwritten by another.
  let __dbLockDepth = 0;
  async function withStorageLock(fn) {
    if (__dbLockDepth > 0) return fn();
    const run = async () => { __dbLockDepth++; try { return await fn(); } finally { __dbLockDepth--; } };
    try {
      if (typeof navigator !== "undefined" && navigator.locks && navigator.locks.request) {
        return await navigator.locks.request("dopamine-blocker-storage", run);
      }
    } catch (e) {}
    return run();
  }
  // Every write goes through here so a failed save is reported once.
  let saveChain = Promise.resolve();
  async function save(patch) {
    const run = async () => {
      const ok = await withStorageLock(() => setStorage(patch));
      if (!ok) { setHint("保存できませんでした。"); return false; }
      setHint("");
      return true;
    };
    const p = saveChain.then(run, run);
    saveChain = p.then(() => {}, () => {});
    return p;
  }

  // The site power switch and the whole extension being off both freeze the
  // per-site controls; the level slider additionally needs no usable host.
  function levelLocked() { return !isEnabled; }
  function overrideLocked() {
    const inh = inheritedOverride();
    const inherited = !!(inh && inh.key && inh.key !== host && typeof overrides[host] !== "number");
    return levelLocked() || !isHttpPage || !host || (inherited && !siteCustomMode);
  }

  function syntheticLevel(settings) {
    const s = settings || customSettings;
    return S.syntheticLevelFromFeatures ? S.syntheticLevelFromFeatures(s) : 0;
  }

  function currentData() {
    return {
      enabled: isEnabled,
      globalLevel: currentLevel,
      siteOverrides: overrides,
      siteOverrideExpiry: siteOverrideExpiry,
      escapeOverrides: escapeOverrides,
      siteCustomSettings: siteCustomSettings,
      disabledSites: disabledSites,
      siteCustomModes: siteCustomModes,
      mode: currentMode,
      customSettings: customSettings,
    };
  }

  function effectiveNow() {
    const eff = resolveEffective(currentData(), host, Date.now());
    const lvl = typeof eff.level === "number" ? eff.level : 0;
    return {
      path: eff.path || "off",
      level: lvl,
      baseUserLevel: typeof eff.baseUserLevel === "number" ? eff.baseUserLevel : lvl,
      features: normalizeCustomSettings(eff.features),
      overrideKey: eff.overrideKey || null,
      escaped: !!eff.escaped,
    };
  }

  function siteCustomLevel() {
    const found = siteCustomSettingsOf(findSiteCustomSettingsForHost(siteCustomSettings, host));
    const merged = S.mergeCustomSettings ? S.mergeCustomSettings(customSettings, found) : normalizeCustomSettings(found);
    return syntheticLevel(merged);
  }

  function sliderIndex() {
    return clampLevel(currentLevel, 0);
  }

  function inheritedOverride() {
    return (S.findOverrideForHost ? S.findOverrideForHost(overrides, host) : null) || null;
  }

  // Step index of the site-override slider: 0 follows the global value, 1-4
  // map to level 0-MAX. Site custom is the switch under the bar; while it is
  // on the bar greys out at the step it will return to.
  function overrideIndex() {
    const v = overrides[host];
    if (typeof v === "number") return Math.min(MAX_LEVEL, clampLevel(v, 0)) + 1;
    const inh = inheritedOverride();
    if (inh && inh.key && inh.key !== host) return Math.min(MAX_LEVEL, clampLevel(inh.level, 0)) + 1;
    return 0;
  }

  // Shared geometry of the stepped sliders: a single --p (0..1) drives the fill
  // width and the thumb position, is-on hides the fill at the leftmost step, and
  // the dots up to the current step switch to the on-fill colour.
  function paintTrack(track, slider, idx, maxIdx) {
    const max = maxIdx > 0 ? maxIdx : 1;
    const i = Math.max(0, Math.min(max, idx));
    const p = i / max;
    if (track) {
      track.style.setProperty("--p", String(p));
      track.classList.toggle("is-on", i > 0);
      track.querySelectorAll(".track-dots i").forEach((dot, n) => { dot.classList.toggle("is-on", n <= i); });
    }
    if (slider) slider.value = String(i);
  }

  function paintLabelGroup(groupId, dataAttr, idx) {
    document.querySelectorAll("#" + groupId + " button").forEach((b) => {
      b.classList.toggle("active", parseInt(b.getAttribute(dataAttr), 10) === idx);
    });
  }

  // Visual state of the stepped level slider: fill, thumb, labels and name.
  function paintSlider(idx) {
    const i = Math.max(0, Math.min(MAX_LEVEL, idx));
    paintTrack($("levelTrack"), $("levelSlider"), i, MAX_LEVEL);
    paintLabelGroup("levelLabels", "data-level", i);
    const nameEl = $("levelName");
    if (nameEl) nameEl.textContent = currentMode === "custom" ? "カスタム" : (LEVEL_NAMES[i] || LEVEL_NAMES[0]);
    const effectsEl = $("levelEffects");
    if (effectsEl) effectsEl.textContent = currentMode === "custom" ? LEVEL_EFFECTS[4] : (LEVEL_EFFECTS[i] || LEVEL_EFFECTS[0]);
  }

  function paintOverride(idx) {
    const i = Math.max(0, Math.min(4, idx));
    paintTrack($("siteOverrideTrack"), $("siteOverrideSlider"), i, 4);
    paintLabelGroup("siteOverrideLabels", "data-override", i);
    const valueEl = $("siteOverrideValue");
    const inh = inheritedOverride();
    // Site custom mode outranks the inherited override, so while it is on the
    // slider stays usable (to leave custom) and the value shows the custom
    // set instead of the inherited parent domain.
    const inherited = !siteCustomMode && !!(inh && inh.key && inh.key !== host && typeof overrides[host] !== "number");
    if (valueEl) {
      if (siteCustomMode) valueEl.textContent = "カスタム（強さ " + siteCustomLevel() + "）";
      else if (inherited) valueEl.textContent = "親ドメイン（" + inh.key + "）の設定";
      else valueEl.textContent = OVERRIDE_VALUES[i] || OVERRIDE_VALUES[0];
    }
    const slider = $("siteOverrideSlider");
    if (slider) slider.disabled = inherited || overrideLocked() || siteCustomMode;
  }

  // Sub line under the level name: where the current level comes from.
  // Uses the same order and missing-value handling as resolveEffective.
  function paintLevelSub(idx) {
    const el = $("levelSub");
    if (!el) return;
    if (typeof idx === "number" && idx !== sliderIndex()) {
      el.textContent = "選択中：" + (LEVEL_NAMES[idx] || LEVEL_NAMES[0]);
      return;
    }
    const eff = effectiveNow();
    if (eff.path === "off") { el.textContent = !isEnabled ? "拡張機能が止まっているため、今は効いていません" : "このサイトでは止めているため、今は効いていません"; return; }
    if (eff.escaped) {
      const shown = typeof lastEffectiveLevel === "number" ? lastEffectiveLevel : eff.level;
      el.textContent = "一時解除中（実効レベル " + shown + "）";
      return;
    }
    if (eff.path === "siteCustom") { el.textContent = "このサイト専用の設定を使っています（強さ " + eff.level + "）"; return; }
    if (eff.path === "override") { el.textContent = "このサイト専用の強さ " + eff.level + " を使っています"; return; }
    if (eff.path === "custom") { el.textContent = "すべてのサイトでカスタム設定を使っています（強さ " + eff.level + "）"; return; }
    const found = inheritedOverride();
    el.textContent = (found && found.key !== host) ? "親ドメイン（" + found.key + "）の設定を使っています" : (found ? "このサイト専用の強さ " + found.level + " を使っています" : "すべてのサイト共通の設定を使っています");
  }

  function sourceLabel() {
    const eff = effectiveNow();
    if (eff.escaped) return "一時解除";
    if (eff.path === "siteCustom") return "このサイト専用の設定";
    if (eff.path === "override") return "このサイト専用の設定";
    if (inheritedOverride()) return "親ドメインの設定";
    if (eff.path === "custom") return "カスタム設定";
    if (eff.path === "level") return "共通設定";
    return "共通設定";
  }

  // Effective level used when the content script cannot report one.
  function fallbackLevel() {
    return effectiveNow().level;
  }

  function paintStatus() {
    const levelEl = $("statusLevel");
    const sourceEl = $("statusSource");
    // Both states force the effective level to 0; the state text is the
    // headline and the source slot carries the level.
    if (siteDisabled) {
      if (levelEl) levelEl.textContent = "このサイトでは無効";
      if (sourceEl) sourceEl.textContent = "強さ 0";
      return;
    }
    if (!isEnabled) {
      if (levelEl) levelEl.textContent = "拡張機能は停止中";
      if (sourceEl) sourceEl.textContent = "強さ 0";
      return;
    }
    const shown = typeof lastEffectiveLevel === "number" ? lastEffectiveLevel : fallbackLevel();
    const effNow = effectiveNow();
    if (levelEl) levelEl.textContent = (effNow.path === "custom" || effNow.path === "siteCustom")
      ? "カスタム " + FEATURES.filter((f) => effNow.features[f]).length + "個ON"
      : "今の強さ " + shown;
    if (sourceEl) sourceEl.textContent = sourceLabel();
  }

  // One line under the slider that says why the global slider does not apply
  // to this site, and how to release it.
  function paintLevelLockReason() {
    const el = $("levelLockReason");
    if (!el) return;
    let msg = "";
    const eff = effectiveNow();
    if (!isEnabled) {
      msg = "拡張機能が止まっているため、スライダーを変えても今は効きません。";
    } else if (!isHttpPage) {
      msg = "このページでは使えません。下のスライダーは、ほかのサイト用に変更できます。";
    } else if (siteDisabled) {
      msg = "このサイトでは止めています。下の変更はほかのサイトに効きます。上のボタンでこのサイトも再開できます。";
    } else if (eff.path === "siteCustom") {
      msg = "このサイト専用の設定が優先されています。共通の強さに戻すには「サイト別の設定・詳細」から変更してください。";
    } else if (eff.path === "override") {
      const found = inheritedOverride();
      if (found && found.key !== host) {
        msg = "親ドメイン（" + found.key + "）の設定が優先されています。変更するには、そのサイトで設定してください。";
      } else {
        msg = "このサイト専用の強さが優先されています。共通の強さに戻すには「サイト別の設定・詳細」で「共通」を選んでください。";
      }
    } else if (currentMode === "custom") {
      const n = FEATURES.filter((f) => customSettings[f]).length;
      msg = n === 0
        ? "カスタム中はバーは使えません。機能が1つも選ばれていないため、今は何も効いていません。OFFで強さ" + currentLevel + "に戻ります。"
        : "カスタム中はバーは使えません（" + n + "個の機能がON）。OFFで強さ" + currentLevel + "に戻ります。";
    } else if (currentClassifierMode === "model" && hasAdaptionKey) {
      msg = "AI判定により、強さが自動的に下がることがあります。";
    }
    el.textContent = msg;
    el.hidden = !msg;
  }

  function paintAll() {
    // A site that is switched off keeps its slider where it was set: the
    // .is-off dimming and the status line carry the off state instead.
    const idx = sliderIndex();
    paintSlider(idx);
    paintLevelSub(idx);
    paintLevelLockReason();
    paintOverride(overrideIndex());
    paintStatus();
    paintGlobalFeats();
    paintSiteFeats();
  }

  function paintGlobalFeats() {
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!customSettings[cb.getAttribute("data-feat")]; });
    const head = $("customPanelHead");
    if (head) {
      const eff = effectiveNow();
      const n = FEATURES.filter((f) => customSettings[f]).length;
      head.textContent = (eff.path === "siteCustom" || eff.path === "override")
        ? "すべてのサイト用（" + n + "個ON）。このサイトではサイト別設定が優先されるため、ここを変えてもこのサイトには効かず、ほかのサイト用に変わります。"
        : "すべてのサイト用（" + n + "個ON・触るとすぐ保存・反映されます）";
    }
  }

  function paintSiteFeats() {
    let found = null;
    let settings;
    if (siteCustomMode) {
      found = siteCustomSettingsOf(findSiteCustomSettingsForHost(siteCustomSettings, host));
      settings = S.mergeCustomSettings ? S.mergeCustomSettings(customSettings, found) : normalizeCustomSettings(found);
    } else {
      settings = normalizeCustomSettings(customSettings);
    }
    document.querySelectorAll("[data-site-feat]").forEach((cb) => { cb.checked = !!settings[cb.getAttribute("data-site-feat")]; });
    const head = $("siteCustomPanelHead");
    if (head) {
      const n = FEATURES.filter((f) => settings[f]).length;
      head.textContent = found
        ? "このサイト（" + host + "）だけ用（" + n + "個ON・共通の変更は反映されません）"
        : "このサイト（" + host + "）だけ用（共通設定を引き継ぎ中。ここで変えるとこのサイト専用になります）";
    }
  }

  function syncDisabled() {
    const levelOff = levelLocked();
    const overrideOff = overrideLocked();

    const main = $("mainControls");
    if (main) main.classList.toggle("is-off", !isEnabled);

    const customOn = currentMode === "custom";
    const levelTrack = $("levelTrack");
    if (levelTrack) levelTrack.classList.toggle("is-disabled", levelOff || customOn);
    const levelLabels = $("levelLabels");
    if (levelLabels) levelLabels.classList.toggle("is-disabled", levelOff || customOn);
    const levelSlider = $("levelSlider");
    if (levelSlider) levelSlider.disabled = levelOff || customOn;
    document.querySelectorAll("#levelLabels button").forEach((b) => { b.disabled = levelOff || customOn; });
    const customToggle = $("customModeToggle");
    if (customToggle) { customToggle.checked = customOn; customToggle.disabled = levelOff; }
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.disabled = levelOff; });
    document.querySelectorAll("[data-site-feat]").forEach((cb) => { cb.disabled = levelOff; });

    // Global custom mode does not lock the per-site override: a site can still
    // carry its own level or its own feature set.
    const overrideField = $("siteOverrideField");
    if (overrideField) overrideField.classList.toggle("is-off", overrideOff);
    const overrideTrack = $("siteOverrideTrack");
    if (overrideTrack) overrideTrack.classList.toggle("is-disabled", overrideOff || siteCustomMode);
    const overrideLabels = $("siteOverrideLabels");
    if (overrideLabels) overrideLabels.classList.toggle("is-disabled", overrideOff || siteCustomMode);
    const overrideSlider = $("siteOverrideSlider");
    if (overrideSlider) overrideSlider.disabled = overrideOff || siteCustomMode;
    document.querySelectorAll("#siteOverrideLabels button").forEach((b) => { b.disabled = overrideOff || siteCustomMode; });
    const siteCustomToggle = $("siteCustomToggle");
    if (siteCustomToggle) {
      siteCustomToggle.checked = siteCustomMode;
      // The switch itself stays usable while site custom is on (that is how
      // you leave it) and even under an inherited override (site custom
      // outranks it); only a dead page / stopped extension locks it.
      siteCustomToggle.disabled = levelOff || !isHttpPage || !host;
    }

    const siteBlocker = $("siteBlocker");
    if (siteBlocker) {
      siteBlocker.disabled = levelOff;
      const row = siteBlocker.closest(".switch");
      if (row) row.classList.toggle("is-off", levelOff);
    }
    // The text filter card sits inside .main-controls, which already dims it.
    const textFilter = $("textFilterEnabled");
    if (textFilter) textFilter.disabled = levelOff;
  }

  // Collapsed panels keep their contents out of the tab order and out of the
  // accessibility tree while the grid row animates shut.
  function setCollapsible(node, open) {
    if (!node) return;
    node.classList.toggle("is-open", open);
    node.toggleAttribute("inert", !open);
    if (open) node.removeAttribute("aria-hidden");
    else node.setAttribute("aria-hidden", "true");
  }

  function syncCustomPanel() {
    // The global feature set belongs to global custom mode; each site's own set
    // has its own panel under the override slider.
    setCollapsible($("customPanel"), currentMode === "custom");
    paintGlobalFeats();
  }

  function syncSiteCustomPanel() {
    setCollapsible($("siteCustomPanel"), siteCustomMode);
    paintSiteFeats();
  }

  function syncPower() {
    const btn = $("powerBtn");
    const label = $("powerLabel");
    if (!btn) return;
    btn.disabled = !isHttpPage || !host;
    btn.setAttribute("aria-pressed", siteDisabled ? "false" : "true");
    btn.title = "このサイトだけ、抑制を止めたり再開したりできます";
    btn.setAttribute("aria-label", "このサイトの抑制は現在" + (siteDisabled ? "OFF" : "ON") + "です。押すと切り替わります");
    if (label) {
      if (!isEnabled) label.textContent = "拡張機能が止まっています";
      else if (!isHttpPage || !host) label.textContent = "このページでは使えません";
      else label.textContent = siteDisabled ? "このサイトの抑制：OFF" : "このサイトの抑制：ON";
    }
    const scope = $("scopeHint");
    if (scope) {
      if (!isEnabled) scope.textContent = "下のボタンで、拡張機能を再開できます。";
      else if (siteDisabled) scope.textContent = "このサイトでは抑制を止めています。上のボタンで再開できます。";
      else scope.textContent = "下のスライダーは、すべてのサイトに使う強さです。";
      scope.hidden = !scope.textContent;
    }
    const enableAll = $("enableAllBtn");
    if (enableAll) enableAll.hidden = isEnabled;
  }

  async function updateBlockBadge() {
    const badge = $("blockBadge");
    if (!badge) return;
    try {
      const data = await getStorage(["siteBlockerEnabled", "blockedDomains"]);
      const blockerEnabled = data.siteBlockerEnabled !== false;
      const blockedDomains = (S.normalizeDomains ? S.normalizeDomains(data.blockedDomains || []) : (data.blockedDomains || []));
      const isBlocked = !!(host && blockedDomains.some((d) => (S.hostMatchesDomain ? S.hostMatchesDomain(host, d) : host === d)));
      badge.textContent = blockerEnabled ? "開けなくする対象" : "開けなくする設定はOFF";
      badge.hidden = !isBlocked;
    } catch (e) {}
  }

  function setControlsEnabled(enabled) {
    try { document.querySelectorAll("button, input, select, textarea").forEach((el) => { el.disabled = !enabled; }); } catch (e) {}
  }
  async function init() {
    setControlsEnabled(false);
    try {
    const data = await getStorage(["enabled","globalLevel","siteOverrides","siteOverrideExpiry","escapeOverrides","classifierMode","mode","customSettings","disabledSites","siteCustomModes","siteCustomSettings","siteBlockerEnabled","blockedDomains","textFilterEnabled","textFilterPreset","adaptionApiKey","textFilterInvalidKey","powerDefaultOnV2"]);
    isEnabled = data.enabled !== false;
    // One-time default-ON migration, in case the popup opens before the
    // background worker runs it: stale saved OFF entries are cleared once,
    // so a never-configured site opens ON. Later explicit OFF is kept.
    const powerMigrated = data.powerDefaultOnV2 === true;
    if (!powerMigrated) {
      isEnabled = true;
      data.disabledSites = {};
      save({ disabledSites: {}, enabled: true, powerDefaultOnV2: true });
    }
    currentMode = data.mode === "custom" ? "custom" : "level";
    currentClassifierMode = data.classifierMode === "model" ? "model" : "rule";
    hasAdaptionKey = !!(data.adaptionApiKey && String(data.adaptionApiKey).trim());
    currentLevel = clampLevel(data.globalLevel, 0);
    customSettings = normalizeCustomSettings(data.customSettings);
    customSettingsSaved = isSavedCustomSettings(data.customSettings);
    const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const escMap = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    const siteExpiryFor = (k) => {
      const e = escMap[k];
      // New-format escapeOverrides ({maxLevel, ...}) are an independent escape
      // layer, not a site-custom expiry; only legacy entries carry expiresAt.
      return (e && typeof e.maxLevel !== "number" && typeof e.expiresAt === "number") ? e.expiresAt : expiryMap[k];
    };
    const nowTs = Date.now();
    siteOverrideExpiry = Object.assign({}, expiryMap);
    escapeOverrides = Object.assign({}, escMap);
    try { updateOverrideResidual({ escapeOverrides: escapeOverrides }, host); } catch (e) {}
    disabledSites = normalizeDisabledSites(data.disabledSites);
    const rawModes = normalizeSiteCustomModes(data.siteCustomModes);
    siteCustomModes = {};
    for (const k of Object.keys(rawModes)) {
      const exp = siteExpiryFor(k);
      if (exp && nowTs > exp) continue;
      siteCustomModes[k] = rawModes[k];
    }
    const rawSiteCustom = normalizeSiteCustomSettings(data.siteCustomSettings);
    siteCustomSettings = {};
    for (const k of Object.keys(rawSiteCustom)) {
      const exp = siteExpiryFor(k);
      if (exp && nowTs > exp) continue;
      siteCustomSettings[k] = rawSiteCustom[k];
    }

    const siteBlocker = $("siteBlocker");
    if (siteBlocker) siteBlocker.checked = data.siteBlockerEnabled !== false;
    const textFilter = $("textFilterEnabled");
    if (textFilter) textFilter.checked = data.textFilterEnabled === true;
    renderTextFilterStatus(data.adaptionApiKey, null);
    if (data.textFilterInvalidKey === true) {
      const el = $("textFilterStatus");
      if (el) { el.textContent = "キーが無効です。設定で Adaption API キーを確認してください。"; el.classList.add("warn"); }
      const link = $("textFilterOptionsLink");
      if (link) link.hidden = false;
    }

    const tab = await activeTab();
    let tabUrl = "";
    try { tabUrl = tab && tab.url ? tab.url : ""; } catch (e) { tabUrl = ""; }
    isHttpPage = /^https?:\/\//i.test(tabUrl);
    try { host = normalizeHost(new URL(tabUrl).hostname); } catch (e) { host = ""; }
    const hostEl = $("siteHost");
    if (hostEl) {
      hostEl.textContent = host || "(不明なページ)";
      hostEl.title = host || "";
    }

    siteDisabled = isHostDisabled(disabledSites, host);
    siteCustomMode = isSiteCustomMode(siteCustomModes, host);

    const rawOverrides = normalizeOverrides(data.siteOverrides);
    overrides = {};
    for (const k of Object.keys(rawOverrides)) {
      const exp = expiryMap[k];
      if (exp && nowTs > exp) continue;
      overrides[k] = rawOverrides[k];
    }
    renderOverrideHint(currentLevel);
    if (!isHttpPage) {
      const h = $("overrideHint");
      if (h) h.textContent = "普通のWebページでのみ、このサイトだけの強さを設定できます。";
    }

    const reloadTabBtnInit = $("reloadTabBtn");
    if (reloadTabBtnInit) reloadTabBtnInit.disabled = !isHttpPage;

    // Block target badge
    await updateBlockBadge();

    // Override residual warning
    updateOverrideResidual(data, host);
    syncPower();
    syncCustomPanel();
    syncSiteCustomPanel();
    syncDisabled();
    paintAll();
    ["enableAllBtn","toggleMoreBtn","optionsBtn","textFilterOptionsLink","clearOverrideResidualBtn","reloadTabBtnInline","reloadTabBtn"].forEach((id) => { const el = $(id); if (el) el.disabled = false; });
    const reloadInline0 = $("reloadTabBtnInline"); if (reloadInline0) reloadInline0.disabled = !isHttpPage;
    const reloadTab0 = $("reloadTabBtn"); if (reloadTab0) reloadTab0.disabled = !isHttpPage;
    syncPower();

    await refreshDebug();
    setTimeout(refreshDebug, 500);
    setTimeout(refreshDebug, 1500);
    if (debugPollId) clearInterval(debugPollId);
    debugPollId = setInterval(() => { if (document.hidden) return; try { refreshDebug(); } catch (e) {} }, 5000);
    } finally { try {
      ["enableAllBtn","toggleMoreBtn","optionsBtn","textFilterOptionsLink","clearOverrideResidualBtn","reloadTabBtnInline","reloadTabBtn"].forEach((id) => { const el = $(id); if (el) el.disabled = false; });
      const reloadInline = $("reloadTabBtnInline"); if (reloadInline) reloadInline.disabled = !isHttpPage;
      const reloadTab = $("reloadTabBtn"); if (reloadTab) reloadTab.disabled = !isHttpPage;
      syncPower(); syncDisabled(); paintAll();
    } catch (e) {} }
  }

  // Show the direct override, the inherited parent-domain override, or global.
  function renderOverrideHint(globalLevel) {
    const hint = $("overrideHint");
    if (!hint) return;
    const eff = effectiveNow();
    if (eff.path === "off") {
      hint.textContent = !isEnabled ? "拡張機能が止まっているため、今は効いていません。" : "このサイトでは止めているため、今は効いていません。";
      return;
    }
    if (eff.path === "siteCustom") {
      hint.textContent = "このサイト専用の設定を使っています（強さ " + eff.level + "）。";
      return;
    }
    if (eff.path === "override") {
      const key = eff.overrideKey || host;
      if (key === host && typeof overrides[host] === "number") {
        hint.textContent = "このサイトだけ、強さ " + overrides[host] + " に設定しています。";
      } else {
        hint.textContent = "親ドメイン（" + key + "）の設定（強さ " + eff.level + "）を使っています。";
      }
      return;
    }
    if (eff.path === "custom") {
      hint.textContent = "すべてのサイトでカスタム設定を使っています（強さ " + eff.level + "）。";
      return;
    }
    hint.textContent = "すべてのサイト共通の強さ " + globalLevel + " を使っています。";
  }

  function updateOverrideResidual(data, currentHost) {
    const el = $("overrideResidual");
    const btn = $("clearOverrideResidualBtn");
    if (!el || !btn) return;
    const escapeOverrides = (data && data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    const now = Date.now();
    const entry = escapeOverrides[currentHost];
    const activeEscape = !!(entry && (!entry.expiresAt || now <= entry.expiresAt));
    if (activeEscape) {
      el.textContent = "このサイトは一時解除中です。期限後または解除すると元の設定に戻ります。";
      el.hidden = false;
      btn.hidden = false;
    } else {
      el.hidden = true;
      btn.hidden = true;
    }
  }

  async function renderMonoDiagnosis(liveInfo) {
    const el = $("monoDiagnosisInfo");
    if (!el) return;
    try {
      const data = await getStorage(["monoDiagnosis"]);
      let rec = data && data.monoDiagnosis ? data.monoDiagnosis : null;
      const live = liveInfo && liveInfo.monoDiagnosis ? liveInfo.monoDiagnosis : null;
      if (live && (!rec || (live.at || 0) >= (rec.at || 0))) rec = live;
      if (rec && rec.hostname && host && rec.hostname !== host) rec = null;
      if (rec && rec.line) {
        el.textContent = rec.line;
        el.style.display = "block";
      } else {
        el.textContent = "";
        el.style.display = "none";
      }
    } catch (e) {}
  }

  let refreshDebugInFlight = false;
  async function refreshDebug() {
    // Recovery can take seconds; overlapping polls must not stack more
    // send/reinject attempts onto a tab that is already struggling.
    if (refreshDebugInFlight) return;
    refreshDebugInFlight = true;
    try { await refreshDebugImpl(); } finally { refreshDebugInFlight = false; }
  }
  async function refreshDebugImpl() {
    const tab = await activeTab();
    const info = await liveDebug(tab);
    const reloadNote = $("reloadNeeded");
    if (reloadNote) {
      const reloadText = $("reloadNeededText") || reloadNote;
      if (!info && isHttpPage) reloadText.textContent = "このタブに反映できていません。再読み込みすると直る場合があります。";
      else reloadText.textContent = "";
      reloadNote.hidden = !reloadText.textContent;
    }
    if (!info) {
      const stateEl = $("siteState");
      if (stateEl) stateEl.textContent = "状態を確認できません（タブの再読み込みが必要な場合があります）";
      const cls = $("classifierInfo");
      if (cls) cls.textContent = "";
      const lc = $("levelChangeInfo");
      if (lc) lc.textContent = "";
      lastEffectiveLevel = null;
      paintStatus();
      paintLevelSub(sliderIndex());
      paintLevelLockReason();
      await renderMonoDiagnosis(null);
      await refreshDnrError();
      return;
    }
    const suffix = currentMode === "custom" ? "（カスタム設定）" : (currentClassifierMode === "model" ? "（AI判定で強さが下がることがあります）" : "（判定結果は表示だけです）");
    const stateEl = $("siteState");
    if (stateEl) stateEl.textContent = "今の強さ：" + info.effectiveLevel + "／設定した強さ：" + info.userLevel + "／判定：" + info.classifierLevel + (info.readingMode ? "／読みやすい表示中" : "") + (info.storageError ? "／保存に失敗：" + info.storageError : "");
    const cls = $("classifierInfo");
    if (cls) cls.textContent = "判定の理由：" + ((info.reasons && info.reasons.join(", ")) || "-") + " " + suffix;
    if (typeof info.effectiveLevel === "number") lastEffectiveLevel = info.effectiveLevel;
    paintStatus();
    paintLevelSub(sliderIndex());
    paintLevelLockReason();
    if (info.textFilter) renderTextFilterStatus(info.textFilter.hasApiKey, info.textFilter);
    try {
      const kd = await getStorage(["textFilterInvalidKey"]);
      if (kd && kd.textFilterInvalidKey === true) {
        const tel = $("textFilterStatus");
        if (tel) { tel.textContent = "キーが無効です。設定で Adaption API キーを確認してください。"; tel.classList.add("warn"); }
        const tlink = $("textFilterOptionsLink");
        if (tlink) tlink.hidden = false;
      }
    } catch (e) {}
    try {
      const ldata = await getStorage(["dbLogs"]);
      const logs = Array.isArray(ldata.dbLogs) ? ldata.dbLogs : [];
      const effForLog = typeof lastEffectiveLevel === "number" ? lastEffectiveLevel : fallbackLevel();
      const last = S.selectLevelChange ? S.selectLevelChange(logs, host, effForLog) : null;
      const el = $("levelChangeInfo");
      if (el) {
        if (last) {
          const d = last.details || {};
          el.textContent = "最近の強さの変化：" + (d.from !== undefined ? d.from : "?") + " → " + (d.to !== undefined ? d.to : "?") + "（" + (d.reason || "-") + "）";
        } else {
          el.textContent = "";
        }
      }
    } catch (e) {}
    await renderMonoDiagnosis(info);
    await refreshDnrError();
  }

  function renderTextFilterStatus(apiKey, stats) {
    const el = $("textFilterStatus");
    const toggle = $("textFilterEnabled");
    if (!el) return;
    const on = !!(toggle && toggle.checked);
    const hasKey = typeof apiKey === "string" ? !!apiKey.trim() : !!apiKey;
    el.classList.toggle("warn", on && !hasKey);
    const optionsLink = $("textFilterOptionsLink");
    if (on && !hasKey) {
      el.textContent = "設定で Adaption API キーを入力してください。";
      if (optionsLink) optionsLink.hidden = false;
      return;
    }
    if (on && stats && stats.invalidKey) {
      el.classList.add("warn");
      el.textContent = "キーが無効です。設定で Adaption API キーを確認してください。";
      if (optionsLink) optionsLink.hidden = false;
      return;
    }
    // Key is present (or the filter is off): the settings link is only for
    // the missing/invalid-key states above, not a permanent fixture.
    if (optionsLink) optionsLink.hidden = true;
    el.classList.remove("warn");
    if (stats && (stats.lastError === "credit limit" || (stats.errorCount > 0 && stats.lastError && String(stats.lastError).includes("credit")))) {
      el.textContent = "1日の上限に達しました";
      el.classList.add("warn");
    } else if (stats && stats.active) {
      el.textContent = "非表示 " + stats.hiddenCount + " / 判定済 " + stats.checkedCount + (stats.pendingCount > 0 ? "（判定中 " + stats.pendingCount + "）" : "") + (stats.errorCount > 0 ? " / エラー " + stats.errorCount : "");
    } else el.textContent = "";
  }

  async function refreshDnrError() {
    const data = await getStorage(["dnrError"]);
    const el = $("dnrError");
    if (!el) return;
    if (data && data.dnrError) {
      el.textContent = "サイトブロックのルール更新に失敗しました。拡張を再読み込みしてください。";
      el.hidden = false;
    } else {
      el.textContent = "";
      el.hidden = true;
    }
  }

  // The bar only picks a global level (0..MAX). Custom is the switch under
  // the bar; while it is on the bar is greyed out and commitLevel is locked.
  async function commitLevel(idx) {
    if (levelLocked() || currentMode === "custom") { paintAll(); syncDisabled(); return; }
    const newLevel = clampLevel(idx, 1);
    if (!(await save({ globalLevel: newLevel, mode: "level" }))) { paintAll(); return; }
    currentLevel = newLevel;
    currentMode = "level";
    syncCustomPanel();
    syncDisabled();
    renderOverrideHint(newLevel);
    paintAll();
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  }

  async function commitCustomMode(on) {
    if (__dbLockDepth === 0) return withStorageLock(() => commitCustomMode(on));
    if (levelLocked()) { syncDisabled(); paintAll(); return; }
    if (on && currentMode !== "custom") {
      // Seed the custom set from the current level so switching does not
      // drop to zero features. imageRemove wins over imageFrame.
      const seeded = customSettingsSaved
        ? normalizeCustomSettings(customSettings)
        : normalizeCustomSettings(S.levelFeatures ? S.levelFeatures(currentLevel) : {});
      if (seeded.imageRemove) seeded.imageFrame = false;
      if (!(await save({ mode: "custom", customSettings: seeded }))) { syncDisabled(); paintAll(); return; }
      customSettings = seeded;
      customSettingsSaved = true;
      currentMode = "custom";
    } else if (!on && currentMode === "custom") {
      if (!(await save({ mode: "level" }))) { syncDisabled(); paintAll(); return; }
      currentMode = "level";
    }
    renderOverrideHint(currentLevel);
    paintGlobalFeats();
    syncCustomPanel();
    syncDisabled();
    paintAll();
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  }

  // Step 0 drops the override, 1-4 store level 0-MAX, 5 enables the site's own
  // custom feature set (seeded from the global one on first use).
  async function commitOverride(step, force) {
    if (__dbLockDepth === 0) return withStorageLock(() => commitOverride(step, force));
    const idx = Math.max(0, Math.min(SITE_CUSTOM_INDEX, step));
    // Not usable: repaint from the stored state and drop the attempted step.
    // force is the site-custom switch: entering/leaving site custom stays
    // possible under an inherited override and while the bar is greyed out.
    if (!force && (overrideLocked() || siteCustomMode)) { paintAll(); syncDisabled(); return; }
    if (levelLocked() || !isHttpPage) { paintAll(); syncDisabled(); return; }
    const tab = await activeTab();
    try { host = normalizeHost(new URL(tab.url).hostname); } catch (e) {}
    if (!host) { paintAll(); return; }

    const data = await getStorage(["siteOverrides", "siteCustomModes", "siteCustomSettings", "customSettings", "globalLevel", "mode", "siteOverrideExpiry", "escapeOverrides"]);
    const nowTs = Date.now();
    const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const escMap = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    const siteExpiryFor = (k) => {
      const e = escMap[k];
      return (e && typeof e.maxLevel !== "number" && typeof e.expiresAt === "number") ? e.expiresAt : expiryMap[k];
    };
    const rawOverrides = normalizeOverrides(data.siteOverrides);
    const storedOverrides = {};
    for (const k of Object.keys(rawOverrides)) {
      if (expiryMap[k] && nowTs > expiryMap[k]) continue;
      storedOverrides[k] = rawOverrides[k];
    }
    const rawModes = normalizeSiteCustomModes(data.siteCustomModes);
    const storedModes = {};
    for (const k of Object.keys(rawModes)) {
      const exp = siteExpiryFor(k);
      if (exp && nowTs > exp) continue;
      storedModes[k] = rawModes[k];
    }
    const rawSiteCustom = normalizeSiteCustomSettings(data.siteCustomSettings);
    const storedSiteCustom = {};
    for (const k of Object.keys(rawSiteCustom)) {
      const exp = siteExpiryFor(k);
      if (exp && nowTs > exp) continue;
      storedSiteCustom[k] = rawSiteCustom[k];
    }
    const before = overrideIndex();
    // Declared before the branch below: the non-custom branch reads escPrev,
    // so declaring it after the branch was a TDZ ReferenceError that killed
    // every site-override change.
    const escEntry = (data.escapeOverrides && data.escapeOverrides[host]) ? data.escapeOverrides[host] : null;
    const escPrev = escEntry && escEntry.prev;
    // prev is only worth preserving when it actually held a custom set;
    // blocked.js always writes has:true, even when there was nothing before.
    const escPrevMeaningful = !!(escPrev && escPrev.has && (escPrev.mode || escPrev.settings));

    overrides = Object.assign({}, storedOverrides);
    siteCustomModes = Object.assign({}, storedModes);
    siteCustomSettings = Object.assign({}, storedSiteCustom);

    let patch;
    let toCustom = false;
    if (idx === SITE_CUSTOM_INDEX) {
      toCustom = true;
      const needSeed = !escPrevMeaningful && !siteCustomSettingsOf(findSiteCustomSettingsForHost(siteCustomSettings, host));
      // Seed from the features actually in effect, not from their synthetic
      // level: entering site custom from global custom (e.g. favicon only)
      // used to turn into levelFeatures(1) = mono+animStop, dropping the
      // chosen features and adding ones never picked.
      // Seed from fresh storage, ignoring site power-off and the escape cap:
      // effectiveNow() is all-off while powered off and capped during an
      // escape, and seeding from it permanently saved that weakened set.
      let seedFeatures = null;
      if (needSeed) {
        const freshModes = Object.assign({}, storedModes); delete freshModes[host];
        const eff = resolveEffective({
          enabled: true, globalLevel: data.globalLevel, mode: data.mode,
          customSettings: data.customSettings, siteOverrides: storedOverrides,
          siteOverrideExpiry: {}, escapeOverrides: {}, disabledSites: {},
          siteCustomModes: freshModes, siteCustomSettings: storedSiteCustom,
        }, host, nowTs);
        seedFeatures = eff.features;
        // Keep popup memory in step with the fresh snapshot used for seeding.
        customSettings = normalizeCustomSettings(data.customSettings);
        customSettingsSaved = isSavedCustomSettings(data.customSettings);
        currentLevel = clampLevel(data.globalLevel, 0);
      }
      // The site level override stays dormant under site custom (custom
      // outranks it) and returns when custom is switched off.
      siteCustomModes[host] = true;
      if (escPrevMeaningful) {
        // Entering site custom ends the escape below (escapeOverrides is
        // cleared in this same patch). Restore the backed-up previous set
        // as the site custom set instead of silently discarding it; a
        // mode-only prev keeps merging with the global custom set.
        if (escPrev.settings) siteCustomSettings[host] = normalizeCustomSettings(escPrev.settings); else delete siteCustomSettings[host];
      } else if (needSeed) {
        const seeded = normalizeCustomSettings(seedFeatures);
        if (seeded && seeded.imageRemove) seeded.imageFrame = false;
        siteCustomSettings[host] = Object.assign({}, normalizeCustomSettings(seeded));
      }
      patch = { siteOverrides: overrides, siteCustomModes: siteCustomModes, siteCustomSettings: siteCustomSettings };
    } else {
      const level = OVERRIDE_STEPS[idx];
      // force+0 is the site-custom switch turning off: restore whatever was
      // dormant (site override or common), do not delete the override.
      if (level === null) { if (!force) delete overrides[host]; } else overrides[host] = level;
      if (!(escPrev && escPrev.has)) delete siteCustomModes[host];
      patch = { siteOverrides: overrides, siteCustomModes: siteCustomModes, siteCustomSettings: siteCustomSettings };
    }
    // A manual commit clears the temporary escape for this host in the same patch.
    const nextExpiry = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? Object.assign({}, data.siteOverrideExpiry) : {};
    delete nextExpiry[host];
    const nextEscape = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? Object.assign({}, data.escapeOverrides) : {};
    delete nextEscape[host];
    // When leaving an escape, restore the backed-up previous custom set.
    if (escPrev && escPrev.has && idx !== SITE_CUSTOM_INDEX) {
      if (escPrev.settings) siteCustomSettings[host] = normalizeCustomSettings(escPrev.settings); else delete siteCustomSettings[host];
      if (escPrev.mode) siteCustomModes[host] = true; else delete siteCustomModes[host];
    }
    patch.siteOverrideExpiry = nextExpiry;
    patch.escapeOverrides = nextEscape;
    if (idx !== SITE_CUSTOM_INDEX) {
      patch.siteCustomSettings = siteCustomSettings;
      patch.siteCustomModes = siteCustomModes;
    }
    try { updateOverrideResidual({ escapeOverrides: escapeOverrides }, host); } catch (e) {}

    if (!(await save(patch))) {
      overrides = storedOverrides;
      siteCustomModes = storedModes;
      siteCustomSettings = storedSiteCustom;
      paintAll();
      return;
    }

    siteOverrideExpiry = nextExpiry;
    escapeOverrides = nextEscape;
    siteCustomSettings = (patch.siteCustomSettings !== undefined) ? patch.siteCustomSettings : siteCustomSettings;
    siteCustomModes = (patch.siteCustomModes !== undefined) ? patch.siteCustomModes : siteCustomModes;
    try { updateOverrideResidual({ escapeOverrides: escapeOverrides }, host); } catch (e) {}
    siteCustomMode = isSiteCustomMode(siteCustomModes, host);
    // This slider owns the per-site settings only; currentMode tracks the
    // global mode, which stays whichever the settings page last stored.
    currentMode = data.mode === "custom" ? "custom" : "level";

    renderOverrideHint(clampLevel(data.globalLevel, 0));
    syncSiteCustomPanel();
    syncCustomPanel();
    syncDisabled();
    paintAll();
    await applyToActiveTab();
    if (before !== idx) setTimeout(refreshDebug, 300);
  }

  // Site power: only this host is switched, the global flag is left alone.
  async function setSitePower(on) {
    // Re-derive the host at click time: init may not have finished (or the
    // tab may have changed), and a silent return here looks like a dead button.
    try {
      const tab = await activeTab();
      const tabUrl = tab && tab.url ? tab.url : "";
      isHttpPage = /^https?:\/\//i.test(tabUrl);
      host = normalizeHost(new URL(tabUrl).hostname);
    } catch (e) {}
    if (!isHttpPage || !host) { setHint("このページでは使えません。普通のWebページで開いてください。"); syncPower(); return; }
    if (!isEnabled && on) isEnabled = true;
    const prev = siteDisabled;
    siteDisabled = !on;
    syncPower();
    syncDisabled();
    paintAll();

    const data = await getStorage(["disabledSites", "siteOverrideExpiry", "escapeOverrides", "siteCustomSettings", "siteCustomModes"]);
    const map = Object.assign({}, normalizeDisabledSites(data.disabledSites));
    const patch = { disabledSites: map };
    if (on) patch.enabled = true;
    let nextExpiry = siteOverrideExpiry;
    let nextEscape = escapeOverrides;
    let nextSiteCustom = siteCustomSettings;
    let nextSiteModes = siteCustomModes;
    if (on) {
      delete map[host];
      nextExpiry = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? Object.assign({}, data.siteOverrideExpiry) : {};
      delete nextExpiry[host];
      const escEntry = (data.escapeOverrides && data.escapeOverrides[host]) ? data.escapeOverrides[host] : null;
      const prev = escEntry && escEntry.prev;
      nextEscape = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? Object.assign({}, data.escapeOverrides) : {};
      delete nextEscape[host];
      nextSiteCustom = normalizeSiteCustomSettings(data.siteCustomSettings);
      nextSiteModes = normalizeSiteCustomModes(data.siteCustomModes);
      if (prev && prev.has) {
        if (prev.settings) nextSiteCustom[host] = prev.settings; else delete nextSiteCustom[host];
        if (prev.mode) nextSiteModes[host] = true; else delete nextSiteModes[host];
        patch.siteCustomSettings = nextSiteCustom;
        patch.siteCustomModes = nextSiteModes;
      }
      patch.siteOverrideExpiry = nextExpiry;
      patch.escapeOverrides = nextEscape;
    } else {
      map[host] = true;
    }
    if (!(await save(patch))) {
      siteDisabled = prev;
      syncPower();
      syncDisabled();
      paintAll();
      return;
    }
    disabledSites = map;
    siteOverrideExpiry = nextExpiry;
    escapeOverrides = nextEscape;
    if (on) { siteCustomSettings = nextSiteCustom; siteCustomModes = nextSiteModes; }
    try { updateOverrideResidual({ escapeOverrides: escapeOverrides }, host); } catch (e) {}
    renderOverrideHint(currentLevel);
    syncPower();
    const applied = await applyToActiveTab();
    if (!applied) setHint("設定は保存しましたが、このタブにはまだ反映できていません。タブを再読み込みしてください。");
    else if (on && effectiveNow().level === 0) setHint("このサイトでは有効になりました。ただし強さが0なので画面は変わりません。下のスライダーを上げてください。");
    else setHint(on ? "このサイトで有効にしました。" : "このサイトだけ無効にしました。");
    setTimeout(refreshDebug, 300);
  }

  // A press on the empty track already jumps the thumb, and that jump should keep
  // its easing. Snapping to the pointer only starts once the pointer really
  // travels, so a drag follows the pointer while a plain click glides into place.
  const DRAG_THRESHOLD = 4;
  function trackDrag(track) {
    if (!track) return;
    let startX = 0;
    let startY = 0;
    track.addEventListener("pointerdown", (e) => {
      if (track.classList.contains("is-disabled")) return;
      startX = e.clientX;
      startY = e.clientY;
    });
    track.addEventListener("pointermove", (e) => {
      if (track.classList.contains("is-disabled") || (e.buttons & 1) !== 1) return;
      if (Math.abs(e.clientX - startX) < DRAG_THRESHOLD && Math.abs(e.clientY - startY) < DRAG_THRESHOLD) return;
      track.classList.add("is-dragging");
    });
  }
  function endDrag() {
    document.querySelectorAll(".track.is-dragging").forEach((t) => t.classList.remove("is-dragging"));
  }

  function clampLevelStep(i) {
    return Math.max(0, Math.min(MAX_LEVEL, i || 0));
  }
  const levelSlider = $("levelSlider");
  if (levelSlider) {
    // Preview while dragging, persist on release / keyboard change.
    levelSlider.addEventListener("input", () => {
      if (levelLocked() || currentMode === "custom") { paintAll(); return; }
      let i = clampLevelStep(parseInt(levelSlider.value, 10));
      if (String(i) !== levelSlider.value) levelSlider.value = String(i);
      paintSlider(i);
      paintLevelSub(i);
    });
    levelSlider.addEventListener("change", () => {
      if (levelLocked() || currentMode === "custom") { paintAll(); return; }
      const i = clampLevelStep(parseInt(levelSlider.value, 10));
      if (String(i) !== levelSlider.value) levelSlider.value = String(i);
      commitLevel(i);
    });
  }

  document.querySelectorAll("#levelLabels button").forEach((b) => {
    b.addEventListener("click", () => {
      if (levelLocked() || currentMode === "custom") { paintAll(); return; }
      commitLevel(parseInt(b.getAttribute("data-level"), 10));
    });
  });

  function clampOverrideStep(i) {
    return Math.max(0, Math.min(4, i || 0));
  }
  const overrideSlider = $("siteOverrideSlider");
  if (overrideSlider) {
    overrideSlider.addEventListener("input", () => {
      if (overrideLocked() || siteCustomMode) { paintAll(); return; }
      let i = clampOverrideStep(parseInt(overrideSlider.value, 10));
      if (String(i) !== overrideSlider.value) overrideSlider.value = String(i);
      paintOverride(i);
    });
    overrideSlider.addEventListener("change", () => {
      if (overrideLocked() || siteCustomMode) { paintAll(); return; }
      const i = clampOverrideStep(parseInt(overrideSlider.value, 10));
      if (String(i) !== overrideSlider.value) overrideSlider.value = String(i);
      commitOverride(i);
    });
  }

  document.querySelectorAll("#siteOverrideLabels button").forEach((b) => {
    b.addEventListener("click", () => {
      if (overrideLocked() || siteCustomMode) { paintAll(); return; }
      commitOverride(parseInt(b.getAttribute("data-override"), 10));
    });
  });

  trackDrag($("levelTrack"));
  trackDrag($("siteOverrideTrack"));
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);
  window.addEventListener("blur", endDrag);

  const powerBtn = $("powerBtn");
  if (powerBtn) {
    powerBtn.addEventListener("click", () => { setSitePower(siteDisabled || !isEnabled); });
  }

  const customModeToggle = $("customModeToggle");
  if (customModeToggle) {
    customModeToggle.addEventListener("change", () => { commitCustomMode(customModeToggle.checked); });
  }
  const siteCustomToggle = $("siteCustomToggle");
  if (siteCustomToggle) {
    siteCustomToggle.addEventListener("change", () => {
      // On: enter this site's custom set. Off: back to the common setting
      // (the bar un-greys and can pick a site level again).
      commitOverride(siteCustomToggle.checked ? SITE_CUSTOM_INDEX : 0, true);
    });
  }

  const clearResidualBtn = $("clearOverrideResidualBtn");
  if (clearResidualBtn) {
    clearResidualBtn.addEventListener("click", async () => {
      const tab = await activeTab();
      try { host = normalizeHost(new URL(tab.url).hostname); } catch (e2) {}
      if (!host) return;
      const data = await getStorage(["siteOverrides", "siteCustomSettings", "siteCustomModes", "escapeOverrides", "siteOverrideExpiry", "mode"]);
      const escMap = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
      const now = Date.now();
      const escEntry = escMap[host] ? escMap[host] : null;
      const newFormat = !!(escEntry && typeof escEntry.maxLevel === "number");
      const activeEscape = !!(escEntry && (typeof escEntry.expiresAt !== "number" || now <= escEntry.expiresAt));
      if (!activeEscape) {
        const residual = $("overrideResidual");
        if (residual) residual.hidden = true;
        if (clearResidualBtn) clearResidualBtn.hidden = true;
        return;
      }
      const nextEscape = Object.assign({}, escMap);
      delete nextEscape[host];
      let patch;
      if (newFormat) {
        // The independent escape layer never wrote the site custom set, the
        // override or the expiry, so clearing it must leave all of them alone.
        patch = { escapeOverrides: nextEscape };
      } else {
        const prev = escEntry.prev;
        const siteCustom = normalizeSiteCustomSettings(data.siteCustomSettings);
        const modes = normalizeSiteCustomModes(data.siteCustomModes);
        const hadMode = !!modes[host];
        const rawOverrides = normalizeOverrides(data.siteOverrides);
        const overrides = Object.assign({}, rawOverrides);
        let dropOverride = false;
        if (prev && prev.has) {
          if (prev.settings) siteCustom[host] = prev.settings; else delete siteCustom[host];
          if (prev.mode) modes[host] = true; else delete modes[host];
        } else {
          delete siteCustom[host];
          delete modes[host];
          // A pre-51 escape was stored as a site override of 2; drop that marker
          // with the escape. 51/52 escapes leave siteOverrides untouched.
          if (!hadMode && rawOverrides[host] === 2) { delete overrides[host]; dropOverride = true; }
        }
        const expiry = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? Object.assign({}, data.siteOverrideExpiry) : {};
        delete expiry[host];
        patch = { siteCustomSettings: siteCustom, siteCustomModes: modes, escapeOverrides: nextEscape, siteOverrideExpiry: expiry };
        if (dropOverride) patch.siteOverrides = overrides;
      }
      const ok = await save(patch);
      if (!ok) return;
      escapeOverrides = nextEscape;
      if (!newFormat) {
        if (patch.siteOverrides) overrides = patch.siteOverrides;
        siteOverrideExpiry = patch.siteOverrideExpiry;
        siteCustomSettings = patch.siteCustomSettings;
        siteCustomModes = patch.siteCustomModes;
      }
      try { updateOverrideResidual({ escapeOverrides: escapeOverrides }, host); } catch (e) {}
      siteCustomMode = isSiteCustomMode(siteCustomModes, host);
      currentMode = data.mode === "custom" ? "custom" : "level";
      const residual = $("overrideResidual");
      if (residual) residual.hidden = true;
      clearResidualBtn.hidden = true;
      renderOverrideHint(currentLevel);
      syncSiteCustomPanel();
      syncCustomPanel();
      syncDisabled();
      paintSiteFeats();
      paintAll();
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  }

  // Global custom features save themselves on every toggle change.
  document.querySelectorAll("[data-feat]").forEach((cb) => {
    cb.addEventListener("change", async () => {
      if (levelLocked()) { paintGlobalFeats(); return; }
      if (customSaveInFlight) { paintGlobalFeats(); return; }
      const inputs = Array.from(document.querySelectorAll("[data-feat]"));
      const siteInputs = Array.from(document.querySelectorAll("[data-site-feat]"));
      inputs.forEach((el) => { el.disabled = true; });
      siteInputs.forEach((el) => { el.disabled = true; });
      customSaveInFlight = true;
      const beforeFeatures = normalizeCustomSettings(customSettings);
      try {
        const cs = {};
        document.querySelectorAll("[data-feat]").forEach((el) => { cs[el.getAttribute("data-feat")] = el.checked; });
        const justChanged = cb.getAttribute("data-feat");
        if (justChanged === "imageFrame" && cb.checked) cs.imageRemove = false;
        if (justChanged === "imageRemove" && cb.checked) cs.imageFrame = false;
        const normalized = normalizeCustomSettings(cs);
        if (S.log) S.log("popup_toggle", host, { scope: "global", feature: justChanged, before: beforeFeatures, after: normalized });
        const ok = await save({ customSettings: normalized });
        if (S.log) S.log("popup_save", host, { scope: "global", ok: ok });
        if (!ok) { paintGlobalFeats(); return; }
        customSettings = normalized;
        customSettingsSaved = true;
        renderOverrideHint(currentLevel);
        paintGlobalFeats();
        paintAll();
      } finally {
        customSaveInFlight = false;
        syncDisabled();
      }
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  });

  // The site's own feature set saves into siteCustomSettings[host] on every change.
  document.querySelectorAll("[data-site-feat]").forEach((cb) => {
    cb.addEventListener("change", async () => {
      if (levelLocked() || !siteCustomMode) { paintSiteFeats(); return; }
      if (customSaveInFlight) { paintSiteFeats(); return; }
      const siteInputs = Array.from(document.querySelectorAll("[data-site-feat]"));
      const globalInputs = Array.from(document.querySelectorAll("[data-feat]"));
      siteInputs.forEach((el) => { el.disabled = true; });
      globalInputs.forEach((el) => { el.disabled = true; });
      customSaveInFlight = true;
      const beforeFeatures = normalizeCustomSettings(siteCustomSettingsOf(findSiteCustomSettingsForHost(siteCustomSettings, host)) || {});
      try {
        const cs = {};
        document.querySelectorAll("[data-site-feat]").forEach((el) => { cs[el.getAttribute("data-site-feat")] = el.checked; });
        const justSiteChanged = cb.getAttribute("data-site-feat");
        if (justSiteChanged === "imageFrame" && cb.checked) cs.imageRemove = false;
        if (justSiteChanged === "imageRemove" && cb.checked) cs.imageFrame = false;
        const normalized = normalizeCustomSettings(cs);
        const data = await getStorage(["siteCustomSettings", "siteOverrideExpiry", "escapeOverrides"]);
        const nowTs = Date.now();
        const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
        const escMap = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
        const raw = normalizeSiteCustomSettings(data.siteCustomSettings);
        const next = {};
        for (const k of Object.keys(raw)) {
          const e = escMap[k];
          // Same rule as init(): a new-format escape entry is not a site-custom
          // expiry, so only legacy entries ({expiresAt}) expire the custom set.
          const exp = (e && typeof e.maxLevel !== "number" && typeof e.expiresAt === "number") ? e.expiresAt : expiryMap[k];
          if (exp && nowTs > exp) continue;
          next[k] = raw[k];
        }
        next[host] = normalized;
        const nextExpiry = Object.assign({}, expiryMap);
        const nextEscape = Object.assign({}, escMap);
        const activeEscape = !!(escMap[host] && (!escMap[host].expiresAt || nowTs <= escMap[host].expiresAt));
        if (!activeEscape) {
          delete nextExpiry[host];
          delete nextEscape[host];
        }
        if (S.log) S.log("popup_toggle", host, { scope: "site", feature: justSiteChanged, before: beforeFeatures, after: normalized });
        if (!(await save({ siteCustomSettings: next, siteOverrideExpiry: nextExpiry, escapeOverrides: nextEscape }))) {
          if (S.log) S.log("popup_save", host, { scope: "site", ok: false });
          paintSiteFeats(); return;
        }
        if (S.log) S.log("popup_save", host, { scope: "site", ok: true });
        siteCustomSettings = next;
        siteOverrideExpiry = nextExpiry;
        escapeOverrides = nextEscape;
        renderOverrideHint(currentLevel);
        paintSiteFeats();
        try { updateOverrideResidual({ escapeOverrides: escapeOverrides }, host); } catch (e) {}
        paintAll();
      } finally {
        customSaveInFlight = false;
        syncDisabled();
      }
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  });

  const siteBlocker = $("siteBlocker");
  if (siteBlocker) {
    siteBlocker.addEventListener("change", async () => {
      if (levelLocked()) { siteBlocker.checked = !siteBlocker.checked; return; }
      const next = siteBlocker.checked;
      if (!(await save({ siteBlockerEnabled: next }))) { siteBlocker.checked = !next; return; }
      await updateBlockBadge();
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  }

  const textFilter = $("textFilterEnabled");
  if (textFilter) {
    textFilter.addEventListener("change", async () => {
      if (levelLocked()) { textFilter.checked = !textFilter.checked; return; }
      const next = textFilter.checked;
      if (!(await save({ textFilterEnabled: next }))) { textFilter.checked = !next; return; }
      const data = await getStorage(["adaptionApiKey"]);
      renderTextFilterStatus(data.adaptionApiKey, null);
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  }

  const toggleMoreBtn = $("toggleMoreBtn");
  if (toggleMoreBtn) {
    toggleMoreBtn.addEventListener("click", () => {
      const open = toggleMoreBtn.getAttribute("aria-expanded") !== "true";
      setCollapsible($("morePanel"), open);
      toggleMoreBtn.setAttribute("aria-expanded", open ? "true" : "false");
      const text = $("toggleMoreText");
      if (text) text.textContent = open ? "折りたたむ" : "サイト別の設定・詳細";
    });
  }

      const reloadTabBtn = $("reloadTabBtn");
  if (reloadTabBtn) {
    reloadTabBtn.addEventListener("click", () => {
      if (!isHttpPage) return;
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (tab && tab.id) chrome.tabs.reload(tab.id);
      });
    });
  }
  const reloadTabBtnInline = $("reloadTabBtnInline");
  if (reloadTabBtnInline) {
    reloadTabBtnInline.addEventListener("click", () => {
      if (!isHttpPage) return;
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (tab && tab.id) chrome.tabs.reload(tab.id);
      });
    });
  }

  const enableAllBtn = $("enableAllBtn");
  if (enableAllBtn) {
    enableAllBtn.addEventListener("click", async () => {
      if (!(await save({ enabled: true }))) return;
      isEnabled = true;
      syncPower();
      syncDisabled();
      renderOverrideHint(currentLevel);
      paintAll();
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  }

  const textFilterOptionsLink = $("textFilterOptionsLink");
  if (textFilterOptionsLink) {
    textFilterOptionsLink.addEventListener("click", () => { chrome.runtime.openOptionsPage(); });
  }

  const optionsBtn = $("optionsBtn");
  if (optionsBtn) optionsBtn.addEventListener("click", () => { chrome.runtime.openOptionsPage(); });

  try { window.addEventListener("beforeunload", () => { if (debugPollId) clearInterval(debugPollId); }); } catch (e) {}

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (customSaveInFlight) {
        if (S.log) S.log("storage_onChanged_skip", host, { keys: Object.keys(changes || {}) });
        return;
      }
      if (changes.blockedDomains || changes.siteBlockerEnabled) updateBlockBadge();
      if (changes.customSettings) {
        customSettings = normalizeCustomSettings(changes.customSettings.newValue);
        customSettingsSaved = isSavedCustomSettings(changes.customSettings.newValue);
        if (S.log) S.log("storage_onChanged_paint", host, { key: "customSettings" });
        paintGlobalFeats();
        paintSiteFeats();
        renderOverrideHint(currentLevel);
        paintAll();
      }
      if (changes.siteOverrides) {
        overrides = normalizeOverrides(changes.siteOverrides.newValue);
        renderOverrideHint(currentLevel);
        paintAll();
      }
      if (changes.mode || changes.globalLevel) {
        getStorage(["mode", "globalLevel"]).then((d) => {
          currentMode = d.mode === "custom" ? "custom" : "level";
          currentLevel = clampLevel(d.globalLevel, 0);
          syncCustomPanel();
          syncDisabled();
          renderOverrideHint(currentLevel);
          paintAll();
        });
      }
      if (changes.disabledSites || changes.escapeOverrides || changes.siteOverrideExpiry || changes.siteCustomSettings || changes.siteCustomModes || changes.enabled || changes.siteBlockerEnabled) {
        getStorage(["disabledSites","escapeOverrides","siteOverrideExpiry","siteCustomSettings","siteCustomModes","enabled","siteBlockerEnabled"]).then((d) => {
          disabledSites = normalizeDisabledSites(d.disabledSites);
          siteDisabled = isHostDisabled(disabledSites, host);
          escapeOverrides = (d.escapeOverrides && typeof d.escapeOverrides === "object") ? d.escapeOverrides : escapeOverrides;
          siteOverrideExpiry = (d.siteOverrideExpiry && typeof d.siteOverrideExpiry === "object") ? d.siteOverrideExpiry : siteOverrideExpiry;
          siteCustomSettings = normalizeSiteCustomSettings(d.siteCustomSettings);
          siteCustomModes = normalizeSiteCustomModes(d.siteCustomModes);
          siteCustomMode = isSiteCustomMode(siteCustomModes, host);
          isEnabled = d.enabled !== false;
          syncPower();
          syncSiteCustomPanel();
          syncDisabled();
          paintAll();
          try { updateOverrideResidual({ escapeOverrides: escapeOverrides }, host); } catch (e) {}
          renderOverrideHint(currentLevel);
        });
      }
    });
  } catch (e) {}

  init();
})();
