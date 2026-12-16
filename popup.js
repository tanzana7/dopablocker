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

  function getStorage(keys) { return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {}))); }
  function setStorage(obj) { return new Promise((resolve) => { try { chrome.storage.local.set(obj, () => { if (chrome.runtime.lastError) { resolve(false); return; } resolve(true); }); } catch (e) { resolve(false); } }); }

  function activeTab() { return new Promise((resolve) => { chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve((tabs && tabs[0]) || null)); }); }
  function liveDebug(tabId) { return new Promise((resolve) => { if (typeof tabId !== "number") { resolve(null); return; } try { chrome.tabs.sendMessage(tabId, { type: "db-get-debug" }, { frameId: 0 }, (res) => { if (chrome.runtime.lastError) { resolve(null); return; } resolve(res && res.ok && res.info ? res.info : null); }); } catch (e) { resolve(null); } }); }

  const FEATURES = S.CUSTOM_FEATURES || ["mono","favicon","animStop","imageFrame","imageRemove","mediaMute","shortsBlock","videoCanvasBlock","webglDisable"];

  let currentMode = "level";
  let currentClassifierMode = "rule";
  let currentLevel = 0;
  let host = "";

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
    if (so) so.disabled = !!on;
    const hint = $("levelHint");
    if (hint) hint.textContent = on
      ? "カスタムモード中はレベルボタン・サイト別上書きは無効です。"
      : "レベルを押すと全体のレベルが変わり、すべてのサイトに適用されます。";
  }

  async function init() {
    const data = await getStorage(["enabled","globalLevel","siteOverrides","classifierMode","mode","customSettings","readingImages","siteBlockerEnabled","textFilterEnabled","textFilterPreset","adaptionApiKey"]);
    const enabled = data.enabled !== false;
    $("enabled").checked = enabled;
    currentMode = data.mode === "custom" ? "custom" : "level";
    currentClassifierMode = data.classifierMode === "model" ? "model" : "rule";
    const initSynth = currentMode === "custom" ? (S.syntheticLevelFromFeatures ? S.syntheticLevelFromFeatures(normalizeCustomSettings(data.customSettings)) : 0) : 0;
    $("modeBadge").textContent = currentMode === "custom" ? "カスタム（実効レベル " + initSynth + "）" : "レベル";
    $("customModeToggle").checked = (currentMode === "custom");
    $("customPanel").style.display = currentMode === "custom" ? "block" : "none";
    applyCustomModeUI(currentMode === "custom");
    const cs = normalizeCustomSettings(data.customSettings);
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    $("readingImages").checked = (data.readingImages !== false);
    $("siteBlocker").checked = (data.siteBlockerEnabled !== false);
    $("textFilterEnabled").checked = data.textFilterEnabled !== false;
    renderTextFilterStatus(data.adaptionApiKey, null);

    const tab = await activeTab();
    try { host = normalizeHost(new URL(tab.url).hostname); } catch (e) { host = ""; }
    $("siteHost").textContent = host || "(不明なページ)";

    const overrides = normalizeOverrides(data.siteOverrides);
    const ov = overrides[host];
    $("siteOverride").value = (typeof ov === "number") ? String(ov) : "";
    renderOverrideHint(overrides, clampLevel(data.globalLevel, 0));

    // global level buttons active state
    const gl = clampLevel(data.globalLevel, 0);
    highlightLevel(gl);

    await refreshDebug();
    setTimeout(refreshDebug, 500);
    setTimeout(refreshDebug, 1500);
    setInterval(refreshDebug, 1500);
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

  function highlightLevel(level) {
    document.querySelectorAll(".level-btn").forEach((b) => {
      const l = parseInt(b.getAttribute("data-level"), 10);
      b.classList.toggle("active", l === level);
    });
  }

  async function refreshDebug() {
    const tab = await activeTab();
    const info = await liveDebug(tab && tab.id);
    if (!info) {
      $("siteState").textContent = "状態: 取得できません（リロードが必要な場合があります）";
      $("classifierInfo").textContent = "";
      return;
    }
    const suffix = currentMode === "custom" ? "（カスタムモード）" : (currentClassifierMode === "model" ? "（モデル推奨を上限として適用）" : "（分類器は表示のみ）");
    $("siteState").textContent = "有効レベル: " + info.effectiveLevel + " / ユーザー: " + info.userLevel + " / 判定: " + info.classifierLevel + (info.readingMode ? " / リーディング表示" : "") + (info.storageError ? " / storage失敗: " + info.storageError : "");
    $("classifierInfo").textContent = "判定理由: " + ((info.reasons && info.reasons.join(", ")) || "-") + " " + suffix;
    const filter = info.textFilter;
    if (filter) renderTextFilterStatus(filter.hasApiKey ? "set" : "", filter);
    await refreshDnrError();
  }

  function renderTextFilterStatus(apiKey, stats) {
    const el = $("textFilterStatus");
    if (!el) return;
    el.classList.toggle("warn", $("textFilterEnabled").checked && !apiKey);
    if ($("textFilterEnabled").checked && !apiKey) {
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
      highlightLevel(lvl);
      const d = await getStorage(["siteOverrides"]);
      const overrides = normalizeOverrides(d.siteOverrides);
      renderOverrideHint(overrides, newLevel);
      await applyToActiveTab();
      setTimeout(refreshDebug, 300);
    });
  });

  $("enabled").addEventListener("change", async (e) => {
    await setStorage({ enabled: e.target.checked });
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  $("siteOverride").addEventListener("change", async (e) => {
    const tab = await activeTab();
    try { host = normalizeHost(new URL(tab.url).hostname); } catch (e2) {}
    if (!host) return;
    const data = await getStorage(["siteOverrides", "globalLevel"]);
    const overrides = normalizeOverrides(data.siteOverrides);
    const v = e.target.value;
    if (v === "") delete overrides[host]; else overrides[host] = clampLevel(parseInt(v, 10), 0);
        const ok = await setStorage({ siteOverrides: overrides });
    if (!ok) { const h = $("overrideHint"); if (h) h.textContent = "保存できませんでした。"; return; }
    renderOverrideHint(overrides, clampLevel(data.globalLevel, 0));
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  $("customModeToggle").addEventListener("change", async (e) => {
    const on = e.target.checked;
    const okMode = await setStorage({ mode: on ? "custom" : "level" });
    if (!okMode) { $("levelHint").textContent = "保存できませんでした。"; return; }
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
    const cs = {};
    document.querySelectorAll("[data-feat]").forEach((cb) => { cs[cb.getAttribute("data-feat")] = cb.checked; });
    const okSave = await setStorage({ customSettings: normalizeCustomSettings(cs) });
    if (!okSave) { $("levelHint").textContent = "保存できませんでした。"; return; }
    if (currentMode === "custom") {
      const saveSynth = S.syntheticLevelFromFeatures ? S.syntheticLevelFromFeatures(normalizeCustomSettings(cs)) : 0;
      $("modeBadge").textContent = "カスタム（実効レベル " + saveSynth + "）";
    }
    await applyToActiveTab();
    $("levelHint").textContent = "カスタム設定を保存しました。チェックは保存まで反映されません。";
    setTimeout(refreshDebug, 300);
  });

  $("siteBlocker").addEventListener("change", async (e) => {
    await setStorage({ siteBlockerEnabled: e.target.checked });
    await applyToActiveTab();
    setTimeout(refreshDebug, 300);
  });

  $("readingImages").addEventListener("change", async (e) => {
    await setStorage({ readingImages: e.target.checked });
    await applyToActiveTab();
  });

  $("textFilterEnabled").addEventListener("change", async (e) => {
    await setStorage({ textFilterEnabled: e.target.checked });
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

  init();
})();
