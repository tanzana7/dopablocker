// blocked.js - shows the original URL of the blocked tab.
// The URL is kept in chrome.storage.session by background.js. The worker may
// still be waking up when this page loads, so ask a few times.
(function () {
  "use strict";

  const S = self.DBShared || {};
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));

  // Ignore any ?url= parameter: it could be attacker-supplied. Always ask
  // the background for the stored original URL.
  const el = document.getElementById("orig");

  function show(url) {
    el.textContent = "対象: " + url;
  }

  function showUnknown() {
    el.textContent = "元のURLを取得できませんでした。ブラウザの戻るボタンで戻ってください。";
  }

  function hostOf(url) {
    try { return normalizeHost(new URL(url).hostname); } catch (e) { return ""; }
  }

  let orig = "";

  function ask(triesLeft) {
    try {
      chrome.runtime.sendMessage({ type: "getBlockedUrl" }, (res) => {
        if (chrome.runtime.lastError) { retry(triesLeft); return; }
        if (res && res.url) {
          orig = res.url;
          show(orig);
          return;
        }
        retry(triesLeft);
      });
    } catch (e) {
      retry(triesLeft);
    }
  }

  function retry(triesLeft) {
    if (triesLeft <= 1) {
      showUnknown();
      return;
    }
    setTimeout(() => ask(triesLeft - 1), 300);
  }

  ask(8);
  try {
    chrome.storage.local.get(["dnrError"], (data) => {
      const el = document.getElementById("dnrError");
      if (el && data && data.dnrError) { el.textContent = "DNRエラー: " + data.dnrError; el.style.display = "block"; }
    });
  } catch (e) {}

  // Lower the level for this site only. Writing globalLevel here used to drop
  // every other site to Level 2 as well.
  document.getElementById("lower").addEventListener("click", function () {
    const host = hostOf(orig);
    // If orig is not known yet, try to derive from the page's referrer? No:
    // without a host we cannot scope the change, so just go back.
    if (!host) {
      el.textContent = "元のURLが分からないため、このサイトだけの設定を変更できません。ブラウザの戻るボタンで戻ってください。";
      return;
    }
    chrome.storage.local.get(["siteOverrides", "mode", "customSettings", "siteCustomSettings", "escapeOverrides", "siteOverrideExpiry"], function (data) {
      if (chrome.runtime.lastError) {
        el.textContent = "保存できませんでした: " + (chrome.runtime.lastError.message || chrome.runtime.lastError);
        return;
      }
      const mode = data && data.mode === "custom" ? "custom" : "level";
      const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
      const escapeOverrides = (data && data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
      escapeOverrides[host] = { expiresAt: expiresAt };
      const expiryMap = (data && data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
      expiryMap[host] = expiresAt;
      if (mode === "custom") {
        // Custom mode has no per-site level override: disable only the MAX-level
        // features for this host, so other sites keep their settings.
        const siteCustom = normalizeSiteCustomSettings(data.siteCustomSettings);
        const override = siteCustom[host] || {};
        override.imageRemove = false;
        override.videoCanvasBlock = false;
        override.webglDisable = false;
        siteCustom[host] = override;
        chrome.storage.local.set({ siteCustomSettings: siteCustom, escapeOverrides: escapeOverrides, siteOverrideExpiry: expiryMap }, function () {
          if (chrome.runtime.lastError) {
            el.textContent = "保存できませんでした: " + (chrome.runtime.lastError.message || chrome.runtime.lastError);
            return;
          }
          finishEscape();
        });
        return;
      }
      const overrides = normalizeOverrides(data && data.siteOverrides);
      overrides[host] = 2;
      chrome.storage.local.set({ siteOverrides: overrides, escapeOverrides: escapeOverrides, siteOverrideExpiry: expiryMap }, function () {
        if (chrome.runtime.lastError) {
          el.textContent = "保存できませんでした: " + (chrome.runtime.lastError.message || chrome.runtime.lastError);
          return;
        }
        finishEscape();
      });
    });

    function finishEscape() {
      let moved = false;
      const go = () => {
        if (moved) return;
        moved = true;
        if (orig) location.href = orig;
        else history.back();
      };
      try {
        chrome.runtime.sendMessage({ type: "rebuildRules" }, () => {
          void chrome.runtime.lastError;
          go();
        });
      } catch (e) {
        go();
      }
      setTimeout(go, 2000);
    }
  });

  document.getElementById("opts").addEventListener("click", function (e) {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });
})();