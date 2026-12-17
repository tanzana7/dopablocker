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

  function getStorage(keys) { return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {}))); }
  function setStorage(obj) { return new Promise((resolve) => { try { chrome.storage.local.set(obj, () => { if (chrome.runtime.lastError) { resolve(false); return; } resolve(true); }); } catch (e) { resolve(false); } }); }

  function activeTab() { return new Promise((resolve) => { chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve((tabs && tabs[0]) || null)); }); }
  function liveDebug(tabId) { return new Promise((resolve) => { if (typeof tabId !== "number") { resolve(null); return; } try { chrome.tabs.sendMessage(tabId, { type: "db-get-debug" }, { frameId: 0 }, (res) => { if (chrome.runtime.lastError) { resolve(null); return; } resolve(res && res.ok && res.info ? res.info : null); }); } catch (e) { resolve(null); } }); }

  const FEATURES = S.CUSTOM_FEATURES || ["mono","favicon","animStop","imageFrame","imageRemove","mediaMute","shortsBlock","videoCanvasBlock","webglDisable"];

  let currentMode = "level";
  let currentClassifierMode = "rule";
  let currentLevel = 0;
  let host = "";
  let pageIsHttp = false;
  let debugPollId = null;

  // Ask the content script in the active tab to apply settings at once.
  // The storage listener in content.js also fires, but a direct message makes
  // the change immediate even if the storage event is missed.
  async function applyToActiveTab() {
    const tab = await activeTab();
    if (!tab || typeof tab.id !== "number") return;
    try {
      chrome.tabs.sendMessage(tab.id, { type: "db-apply-settings" }, { frameId: 0 }, () => { void chrome.runtime.lastError; });
    } catch (e) {}
  }

  function applyCustomModeUI(on) {
    document.querySelectorAll(".level-btn").forEach((b) => { b.disabled = !!on; });
    const so = $("siteOverride");
    if (so) so.disabled = !!on || !pageIsHttp;
    const hint = $("levelHint");
    if (hint) hint.textContent = on
      ? "カスタムモード中はレベルボタン・サイト別上書きは無効です。"
      : "レベルを押すと全体のレベルが変わり、すべてのサイトに適用されます。";
  }

  async function init() {
    const data = await getStorage(["enabled","globalLevel","siteOverrides","siteOverrideExpiry","escapeOverrides","classifierMode","mode","customSettings","readingImages","siteBlockerEnabled","blockedDomains","textFilterEnabled","textFilterPreset","adaptionApiKey"]);
    const enabled = data.enabled !== false;
    $("enabled").checked = enabled;
    currentMode = data.mode === "custom" ? "custom" : "level";
    currentClassifierMode = data.classifierMode === "model" ? "model" : "rule";
    const initSynth = currentMode === "custom" ? (S.syntheticLevelFromFeatures ? S.syntheticLevelFromFeatures(normalizeCustomSettings(data.customSettings)) : 0) : 0;
    $("modeBadge").textContent = currentMode === "custom" ? "カスタム（実効レベル " + initSynth + "）" : "レベル";
    $("customModeToggle").checked = (currentMode === "custom");
    $("customPanel").style.display = currentMode === "custom" ? "block" : "none";
    const cs = normalizeCustomSettings(data.customSettings);
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    $("readingImages").checked = (data.readingImages !== false);
    $("siteBlocker").checked = (data.siteBlockerEnabled !== false);
    $("textFilterEnabled").checked = data.textFilterEnabled === true;
    renderTextFilterStatus(data.adaptionApiKey, null);

    const tab = await activeTab();
    let tabUrl = "";
    try { tabUrl = tab && tab.url ? tab.url : ""; } catch (e) { tabUrl = ""; }
    const isHttp = /^https?:\/\//i.test(tabUrl);
    pageIsHttp = isHttp;
    applyCustomModeUI(currentMode === "custom");
    try { host = normalizeHost(new URL(tabUrl).hostname); } catch (e) { host = ""; }
    $("siteHost").textContent = host || "(不明なページ)";

    const expiryMap0 = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const now0 = Date.now();
    const rawOverrides0 = normalizeOverrides(data.siteOverrides);
    const overrides = {};
    for (const k of Object.keys(rawOverrides0)) { if (expiryMap0[k] && now0 > expiryMap0[k]) continue; overrides[k] = rawOverrides0[k]; }
    const ov = overrides[host];
    const sel = $("siteOverride");
    if (sel) {
      sel.disabled = !isHttp || currentMode === "custom";
      sel.value = (typeof ov === "number") ? String(ov) : "";
    }
    renderOverrideHint(overrides, clampLevel(data.globalLevel, 0));
    if (!isHttp) {
      const h = $("overrideHint");
      if (h) h.textContent = "http(s) ページでのみ上書きできます。";
    }

    // Block target badge
    const badge = $("blockBadge");
    if (badge) {
      const blockedDomains = (S.normalizeDomains ? S.normalizeDomains(data.blockedDomains || []) : (data.blockedDomains || []));
      const isBlocked = host && blockedDomains.some((d) => (S.hostMatchesDomain ? S.hostMatchesDomain(host, d) : host === d));
      badge.textContent = isBlocked ? "ブロック対象" : "";
      badge.style.display = isBlocked ? "inline-block" : "none";
    }

    // Override residual warning
    updateOverrideResidual(data, host);

    // global level buttons active state
    const gl = clampLevel(data.globalLevel, 0);
    highlightLevel(gl);

    await refreshDebug();
    setTimeout(refreshDebug, 500);
    setTimeout(refreshDebug, 1500);
    if (debugPollId) clearInterval(debugPollId);
    debugPollId = setInterval(() => { try { refreshDebug(); } catch (e) {} }, 2000);
  }

  // Show the direct override, the inherited parent-domain override, or global.
  function renderOverrideHint(overrides, globalLevel) {
    const hint = $("overrideHint");
    if (!hint) return;
    if (typeof overrides[host] === "number") {
      hint.textContent = "このドメインの上書き: レベル " + overrides[host];
      return;
    }
    const found = (S.findOverrideForHost ? S.findOverrideForHost(overrides, host) : null);
    if (found) {
      hint.textContent = "親ドメイン " + found.key + " の上書き（レベル " + found.level + "）を継承しています。";
      return;
    }
    hint.textContent = "グローバル設定（レベル " + globalLevel + "）に従います。";
  }

  function findEscapeHost(escapeOverrides, currentHost) {
    let key = normalizeHost(currentHost);
    if (!key) return null;
    const now = Date.now();
    while (key) {
      const entry = escapeOverrides && escapeOverrides[key];
      if (entry && (!entry.expiresAt || now <= entry.expiresAt)) return key;
      if (key.indexOf(".") === -1) break;
      key = key.slice(key.indexOf(".") + 1);
    }
    return null;
  }
  function updateOverrideResidual(data, currentHost) {
    const el = $("overrideResidual");
    const btn = $("clearOverrideResidualBtn");
    if (!el || !btn) return;
    const escapeOverrides = (data && data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    const found = findEscapeHost(escapeOverrides, currentHost);
    const activeEscape = !!found;
    if (activeEscape) {
      el.style.display = "block";
      el.textContent = "このサイトはブロック脱出設定が残っています。期限後に元のレベルへ戻ります。";
      btn.style.display = "inline-block";
    } else {
      el.style.display = "none";
      btn.style.display = "none";
    }
  }

  function highlightLevel(level) {
    document.querySelectorAll(".level-btn").forEach((b) => {
      const l = parseInt(b.getAttribute("data-level"), 10);
      b.classList.toggle("active", l === level);
    });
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

  async function refreshDebug() {
    const tab = await activeTab();
    const info = await liveDebug(tab && tab.id);
    if (!info) {
      $("siteState").textContent = "状態: 取得できません（リロードが必要な場合があります）";
      $("classifierInfo").textContent = "";
      const _el0 = $("levelChangeInfo");
      if (_el0) _el0.textContent = "";
      await renderMonoDiagnosis(null);
      await refreshDnrError();
      return;
    }
    const suffix = currentMode === "custom" ? "（カスタムモード）" : (currentClassifierMode === "model" ? "（モデル推奨を上限として適用）" : "（分類器は表示のみ）");
    $("siteState").textContent = "有効レベル: " + info.effectiveLevel + " / ユーザー: " + info.userLevel + " / 判定: " + info.classifierLevel + (info.readingMode ? " / リーディング表示" : "") + (info.storageError ? " / storage失敗: " + info.storageError : "");
    $("classifierInfo").textContent = "判定理由: " + ((info.reasons && info.reasons.join(", ")) || "-") + " " + suffix;
    if (info.textFilter) renderTextFilterStatus(info.textFilter.hasApiKey, info.textFilter);
    try {
      const ldata = await getStorage(["dbLogs"]);
      const logs = Array.isArray(ldata.dbLogs) ? ldata.dbLogs : [];
      const pickFn = (S && (S.selectLevelChange || S.latestLevelChange || S.latestLevelChangeForHost || S.getLatestLevelChange || S.pickLevelChange || S.resolveLevelChange)) || null;
      let last = null;
      if (typeof pickFn === "function") {
        last = pickFn(logs, host, info.effectiveLevel);
      } else {
        // Fallback inline implementation matching the pure function rules.
        let cand = null;
        for (let i = logs.length - 1; i >= 0; i--) {
          const e = logs[i];
          if (!e || e.type !== "level_change") continue;
          if (normalizeHost(e.host) !== normalizeHost(host)) continue;
          cand = e;
          break;
        }
        if (cand) {
          const d = cand.details || {};
          if (typeof d.from === "number" && typeof d.to === "number" && isFinite(d.from) && isFinite(d.to) && d.to === info.effectiveLevel) last = cand;
        }
      }
      const el = $("levelChangeInfo");
      if (el) {
        if (last) {
          const d = last.details || {};
          el.textContent = "直近のレベル変化: " + (d.from !== undefined ? d.from : "?") + " → " + (d.to !== undefined ? d.to : "?") + "（" + (d.reason || "-") + "）";
        } else {
          el.textContent = "";
        }
      }
    } catch (e) {
      const el = $("levelChangeInfo");
      if (el) el.textContent = "";
    }
    await renderMonoDiagnosis(info);
    await refreshDnrError();
  }

  function renderTextFilterStatus(apiKey, stats) {
    const el = $("textFilterStatus");
    if (!el) return;
    const hasKey = typeof apiKey === "string" ? !!apiKey.trim() : !!apiKey;
    el.classList.toggle("warn", $("textFilterEnabled").checked && !hasKey);
    if ($("textFilterEnabled").checked && !hasKey) {
      el.textContent = "設定で Adaption API キーを入力してください。";
      return;
    }
    if (stats && stats.active) {
      el.textContent = "非表示 " + stats.hiddenCount + " / 判定済 " + stats.checkedCount + (stats.pendingCount > 0 ? "（判定中 " + stats.pendingCount + "）" : "") + (stats.errorCount > 0 ? " / エラー " + stats.errorCount : "");
    } else el.textContent = "";
  }

  async function refreshDnrError() {
    const data = await getStorage(["dnrError"]);
    const el = $("dnrError");
    if (!el) return;
    if (data && data.dnrError) {
      el.textContent = "DNRエラー: " + data.dnrError;
      el.style.display = "block";
    } else {
      el.textContent = "";
      el.style.display = "none";
    }
  }


  // level button click -> set global level
  document.querySelectorAll(".level-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      if (currentMode === "custom") return;
      const lvl = parseInt(b.getAttribute("data-level"), 10);
      const newLevel = clampLevel(lvl, 1);
      const ok = await setStorage({ globalLevel: newLevel });
      if (!ok) { const h = $("levelHint"); if (h) h.textContent = "保存できませんでした。"; return; }
      const hl = $("levelHint"); if (hl && hl.textContent === "保存できませんでした。") hl.textContent = "";
      highlightLevel(lvl);
      const d = await getStorage(["siteOverrides", "siteOverrideExpiry"]);
      const expiryMap = (d.siteOverrideExpiry && typeof d.siteOverrideExpiry === "object") ? d.siteOverrideExpiry : {};
      const now = Date.now();
      const rawOverrides = normalizeOverrides(d.siteOverrides);
      const overrides = {};
      for (const k of Object.keys(rawOverrides)) { if (expiryMap[k] && now > expiryMap[k]) continue; overrides[k] = rawOverrides[k]; }
      renderOverrideHint(overrides, newLevel);
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  });

  $("enabled").addEventListener("change", async (e) => {
    const prev = !e.target.checked;
    const ok = await setStorage({ enabled: e.target.checked });
    if (!ok) { e.target.checked = prev; const h = $("levelHint"); if (h) h.textContent = "保存できませんでした。"; return; }
    const hl2 = $("levelHint"); if (hl2 && hl2.textContent === "保存できませんでした。") hl2.textContent = "";
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  $("siteOverride").addEventListener("change", async (e) => {
    const tab = await activeTab();
    try { host = normalizeHost(new URL(tab.url).hostname); } catch (e2) {}
    if (!host) return;
    if (currentMode !== "level") return;
    const __u = String(tab && tab.url ? tab.url : "");
    if (!(__u.startsWith("http://") || __u.startsWith("https://"))) return;
    const data = await getStorage(["siteOverrides", "globalLevel", "siteOverrideExpiry", "escapeOverrides", "siteCustomSettings"]);
    const expiryMap0 = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const now0 = Date.now();
    const rawOverrides0 = normalizeOverrides(data.siteOverrides);
    const overrides = {};
    for (const k of Object.keys(rawOverrides0)) { if (expiryMap0[k] && now0 > expiryMap0[k]) continue; overrides[k] = rawOverrides0[k]; }
    const previousValue = (typeof overrides[host] === "number") ? String(overrides[host]) : "";
    const v = e.target.value;
    const hadEscape = !!(data.escapeOverrides && data.escapeOverrides[host]);
    if (v === "") delete overrides[host]; else overrides[host] = clampLevel(parseInt(v, 10), 0);
    const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    delete expiryMap[host];
    const escapeOverrides = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    delete escapeOverrides[host];
    const siteCustom = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(data.siteCustomSettings) : (data.siteCustomSettings || {});
    if (hadEscape) delete siteCustom[host];
    const freshMaps = await getStorage(["siteOverrideExpiry", "escapeOverrides"]);
    const mergedExpiry = (freshMaps.siteOverrideExpiry && typeof freshMaps.siteOverrideExpiry === "object") ? { ...freshMaps.siteOverrideExpiry } : {};
    delete mergedExpiry[host];
    const mergedEscape = (freshMaps.escapeOverrides && typeof freshMaps.escapeOverrides === "object") ? { ...freshMaps.escapeOverrides } : {};
    delete mergedEscape[host];
        const ok = await setStorage({ siteOverrides: overrides, siteOverrideExpiry: mergedExpiry, escapeOverrides: mergedEscape, siteCustomSettings: siteCustom });
    if (!ok) { e.target.value = previousValue; const h = $("overrideHint"); if (h) h.textContent = "保存できませんでした。"; return; }
    const oh = $("overrideHint"); if (oh && oh.textContent === "保存できませんでした。") oh.textContent = "";
    renderOverrideHint(overrides, clampLevel(data.globalLevel, 0));
    updateOverrideResidual({ siteOverrides: overrides, siteOverrideExpiry: expiryMap, escapeOverrides: escapeOverrides }, host);
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  const clearResidualBtn = $("clearOverrideResidualBtn");
  if (clearResidualBtn) {
    clearResidualBtn.addEventListener("click", async () => {
      const tab = await activeTab();
      try { host = normalizeHost(new URL(tab.url).hostname); } catch (e2) {}
      if (!host) return;
      const data = await getStorage(["siteOverrides", "siteCustomSettings", "siteOverrideExpiry", "escapeOverrides"]);
      const overrides = normalizeOverrides(data.siteOverrides);
      const siteCustom = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(data.siteCustomSettings) : (data.siteCustomSettings || {});
      const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
      const escapeOverrides = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
      const escapeHost = findEscapeHost(escapeOverrides, host);
      if (escapeHost) {
        delete escapeOverrides[escapeHost];
        delete expiryMap[escapeHost];
        delete overrides[escapeHost];
        delete siteCustom[escapeHost];
      }
      delete escapeOverrides[host];
      delete expiryMap[host];
      if (escapeHost === host || escapeHost === null) {
        delete overrides[host];
        delete siteCustom[host];
      }
      const freshMaps = await getStorage(["siteOverrideExpiry", "escapeOverrides"]);
      const mergedExpiry = (freshMaps.siteOverrideExpiry && typeof freshMaps.siteOverrideExpiry === "object") ? { ...freshMaps.siteOverrideExpiry } : {};
      const mergedEscape = (freshMaps.escapeOverrides && typeof freshMaps.escapeOverrides === "object") ? { ...freshMaps.escapeOverrides } : {};
      const keysToDelete = [host];
      if (escapeHost && escapeHost !== host) keysToDelete.push(escapeHost);
      for (const k of keysToDelete) { delete mergedExpiry[k]; delete mergedEscape[k]; }
      const ok = await setStorage({ siteOverrides: overrides, siteCustomSettings: siteCustom, siteOverrideExpiry: mergedExpiry, escapeOverrides: mergedEscape });
      if (!ok) { const h = $("overrideHint"); if (h) h.textContent = "保存できませんでした。"; return; }
      const oh2 = $("overrideHint"); if (oh2 && oh2.textContent === "保存できませんでした。") oh2.textContent = "";
      $("overrideResidual").style.display = "none";
      clearResidualBtn.style.display = "none";
      const sel = $("siteOverride");
      if (sel) sel.value = "";
      const freshLevel = await getStorage(["globalLevel"]);
      const now = Date.now();
      const filteredOverrides = {};
      for (const k of Object.keys(overrides)) { if (expiryMap[k] && now > expiryMap[k]) continue; filteredOverrides[k] = overrides[k]; }
      renderOverrideHint(filteredOverrides, clampLevel(freshLevel.globalLevel, 0));
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  }

  $("customModeToggle").addEventListener("change", async (e) => {
    const on = e.target.checked;
    const prev = !on;
    const okMode = await setStorage({ mode: on ? "custom" : "level" });
    if (!okMode) { e.target.checked = prev; $("levelHint").textContent = "保存できませんでした。"; return; }
    const hl3 = $("levelHint"); if (hl3 && hl3.textContent === "保存できませんでした。") hl3.textContent = "";
    $("customPanel").style.display = on ? "block" : "none";
    const toggleData = on ? await getStorage(["customSettings"]) : {};
    const toggleSynth = on ? (S.syntheticLevelFromFeatures ? S.syntheticLevelFromFeatures(normalizeCustomSettings(toggleData.customSettings)) : 0) : 0;
    $("modeBadge").textContent = on ? "カスタム（実効レベル " + toggleSynth + "）" : "レベル";
    currentMode = on ? "custom" : "level";
    applyCustomModeUI(on);
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  $("saveCustomBtn").addEventListener("click", async () => {
    const prevData = await getStorage(["customSettings"]);
    const prevCs = normalizeCustomSettings(prevData.customSettings);
    const cs = {};
    document.querySelectorAll("[data-feat]").forEach((cb) => { cs[cb.getAttribute("data-feat")] = cb.checked; });
    const okSave = await setStorage({ customSettings: normalizeCustomSettings(cs) });
    if (!okSave) {
      document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!prevCs[cb.getAttribute("data-feat")]; });
      $("levelHint").textContent = "保存できませんでした。";
      return;
    }
    if (currentMode === "custom") {
      const saveSynth = S.syntheticLevelFromFeatures ? S.syntheticLevelFromFeatures(normalizeCustomSettings(cs)) : 0;
      $("modeBadge").textContent = "カスタム（実効レベル " + saveSynth + "）";
    }
    await applyToActiveTab();
    $("levelHint").textContent = "カスタム設定を保存しました。チェックは保存まで反映されません。";
    setTimeout(refreshDebug, 300);
  });

  $("siteBlocker").addEventListener("change", async (e) => {
    const prev = !e.target.checked;
    const ok = await setStorage({ siteBlockerEnabled: e.target.checked });
    if (!ok) { e.target.checked = prev; $("levelHint").textContent = "保存できませんでした。"; return; }
    const hl6 = $("levelHint"); if (hl6 && hl6.textContent === "保存できませんでした。") hl6.textContent = "";
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  $("readingImages").addEventListener("change", async (e) => {
    const prev = !e.target.checked;
    const ok = await setStorage({ readingImages: e.target.checked });
    if (!ok) { e.target.checked = prev; return; }
    await applyToActiveTab();
  });

  $("textFilterEnabled").addEventListener("change", async (e) => {
    const prev = !e.target.checked;
    const ok = await setStorage({ textFilterEnabled: e.target.checked });
    if (!ok) { e.target.checked = prev; const h = $("levelHint"); if (h) h.textContent = "保存できませんでした。"; return; }
    const hl5 = $("levelHint"); if (hl5 && hl5.textContent === "保存できませんでした。") hl5.textContent = "";
    const data = await getStorage(["adaptionApiKey"]);
    renderTextFilterStatus(data.adaptionApiKey, null);
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  $("reloadTabBtn").addEventListener("click", () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (tab && tab.id) chrome.tabs.reload(tab.id);
    });
  });
  $("optionsBtn").addEventListener("click", () => { chrome.runtime.openOptionsPage(); });

  try { window.addEventListener("beforeunload", () => { if (debugPollId) clearInterval(debugPollId); }); } catch (e) {}

  init();
})();
