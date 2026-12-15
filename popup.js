// popup.js
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : fb);
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const levelForHost = (o, h, g) => (S.levelForHost ? S.levelForHost(o, h, g) : g);

  function getStorage(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {})));
  }
  function setStorage(obj) {
    return new Promise((resolve) => chrome.storage.local.set(obj, () => resolve()));
  }

  function activeTab() {
    return new Promise((resolve) => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve((tabs && tabs[0]) || null));
    });
  }

  // Ask the content script in the current tab for its live state.
  function liveDebug(tabId) {
    return new Promise((resolve) => {
      if (typeof tabId !== "number") { resolve(null); return; }
      try {
        chrome.tabs.sendMessage(tabId, { type: "db-get-debug" }, (res) => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(res && res.ok && res.info ? res.info : null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  let classifierMode = "rule";
  function renderDebug(info) {
    const hint = $("reloadHint");
    if (!info) {
      $("classifierInfo").textContent = "判定: 取得できません。このページで拡張が動いていないか、リロードが必要です。";
      $("monoInfo").textContent = "";
      hint.textContent = "レベルを下げた場合はリロードが必要なことがあります。";
      hint.classList.remove("warn");
      return;
    }

    const suffix = classifierMode === "model"
      ? "（モデル推奨を上限として適用）"
      : "（ルール判定は表示のみ）";
    $("classifierInfo").textContent = "判定: user " + info.userLevel +
      " / classifier " + info.classifierLevel +
      " / effective " + info.effectiveLevel + suffix;

    $("monoInfo").textContent = "モノクロ: 膜 " + (info.overlayInDom ? "あり(" + info.overlayParent + ")" : "なし") +
      " / backdrop " + (info.backdropSupported ? "対応" : "非対応(ルートfilter)") +
      " / 画像等 " + info.mediaElements + "件" +
      (info.placeholders ? " / 置換 " + info.placeholders + "件" : "");

    hint.textContent = "レベルの変更は自動で反映されます。反映されない場合はリロードしてください。";
    hint.classList.remove("warn");
  }

  async function refreshDebug() {
    const tab = await activeTab();
    renderDebug(await liveDebug(tab && tab.id));
  }

  async function init() {
    const data = await getStorage(["enabled", "globalLevel", "siteOverrides", "classifierMode"]);
    const enabled = data.enabled !== false;
    $("enabled").checked = enabled;
    $("globalLevel").value = String(clampLevel(data.globalLevel, 1));
    classifierMode = data.classifierMode || "rule";

    const tab = await activeTab();
    let host = "";
    try { host = normalizeHost(new URL(tab.url).hostname); } catch (e) {}
    $("siteHost").textContent = host || "(不明なページ)";
    // Keys are normalised, so an old "www.youtube.com" entry still matches.
    const overrides = normalizeOverrides(data.siteOverrides);
    const ov = overrides[host];
    $("siteOverride").value = (typeof ov === "number") ? String(ov) : "";
    // Subdomains inherit the parent-domain override, so show where the level
    // comes from when this host has no entry of its own.
    if (typeof ov !== "number" && host) {
      const g = clampLevel(data.globalLevel, 1);
      const inherited = levelForHost(overrides, host, g);
      if (inherited !== g) $("siteHost").textContent = host + "（親ドメインの設定 " + inherited + " を継承）";
    }

    await refreshDebug();
    // The page applies a new level a moment later; read it again.
    setTimeout(refreshDebug, 500);
    setTimeout(refreshDebug, 1500);
  }

  $("enabled").addEventListener("change", async (e) => {
    await setStorage({ enabled: e.target.checked });
    setTimeout(refreshDebug, 500);
  });
  $("globalLevel").addEventListener("change", async (e) => {
    await setStorage({ globalLevel: clampLevel(parseInt(e.target.value, 10), 1) });
    setTimeout(refreshDebug, 500);
  });
  $("siteOverride").addEventListener("change", async (e) => {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tab = tabs && tabs[0];
      let host = "";
      try { host = normalizeHost(new URL(tab.url).hostname); } catch (e2) {}
      if (!host) return;
      const data = await getStorage(["siteOverrides"]);
      // Rewrite the map with normalised keys: the blocked-domain list uses the
      // same key, so a "www." entry can no longer miss the DNR rule.
      const overrides = normalizeOverrides(data.siteOverrides);
      const v = e.target.value;
      if (v === "") {
        delete overrides[host];
      } else {
        overrides[host] = clampLevel(parseInt(v, 10), 0);
      }
      await setStorage({ siteOverrides: overrides });
      setTimeout(refreshDebug, 500);
    });
  });
  $("reloadTabBtn").addEventListener("click", () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (tab && tab.id) chrome.tabs.reload(tab.id);
    });
  });
  $("optionsBtn").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  init();
})();
