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

  // Escape the blocked page for this site only, regardless of the cause.
  // Always write the top layer: site custom mode on with the current effective
  // feature set minus the MAX-only features. siteOverrides is never touched.
  // Expiry ends the escape and the original decision comes back.
  document.getElementById("lower").addEventListener("click", function () {
    const host = hostOf(orig);
    // If orig is not known yet, try to derive from the page's referrer? No:
    // without a host we cannot scope the change, so just go back.
    if (!host) {
      el.textContent = "元のURLが分からないため、このサイトだけの設定を変更できません。ブラウザの戻るボタンで戻ってください。";
      return;
    }
    chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides", "mode", "customSettings", "siteCustomSettings", "disabledSites", "siteCustomModes", "escapeOverrides", "siteOverrideExpiry"], function (data) {
      if (chrome.runtime.lastError) {
        el.textContent = "保存できませんでした: " + (chrome.runtime.lastError.message || chrome.runtime.lastError);
        return;
      }
      const now = Date.now();
      const expiresAt = now + 24 * 60 * 60 * 1000;
      const eff = S.resolveEffective ? S.resolveEffective(data || {}, host, now) : { features: normalizeCustomSettings(null) };
      const baseFeatures = (eff && eff.features) ? eff.features : normalizeCustomSettings(null);
      const nextFeatures = {};
      for (const f of (S.CUSTOM_FEATURES || Object.keys(baseFeatures))) nextFeatures[f] = !!baseFeatures[f];
      nextFeatures.imageRemove = false;
      nextFeatures.videoCanvasBlock = false;
      nextFeatures.webglDisable = false;
      const siteCustom = normalizeSiteCustomSettings(data && data.siteCustomSettings);
      siteCustom[host] = nextFeatures;
      const modes = (data && data.siteCustomModes && typeof data.siteCustomModes === "object") ? Object.assign({}, data.siteCustomModes) : {};
      modes[host] = true;
      const escapeOverrides = (data && data.escapeOverrides && typeof data.escapeOverrides === "object") ? Object.assign({}, data.escapeOverrides) : {};
      escapeOverrides[host] = { expiresAt: expiresAt };
      const expiryMap = (data && data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? Object.assign({}, data.siteOverrideExpiry) : {};
      expiryMap[host] = expiresAt;
      chrome.storage.local.set({ siteCustomModes: modes, siteCustomSettings: siteCustom, escapeOverrides: escapeOverrides, siteOverrideExpiry: expiryMap }, function () {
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