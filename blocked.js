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
  const normalizeSiteCustomModes = (m) => (S.normalizeSiteCustomModes ? S.normalizeSiteCustomModes(m) : (m || {}));

  // Ignore any ?url= parameter: it could be attacker-supplied. Always ask
  // the background for the stored original URL.
  const el = document.getElementById("orig");
  const lowerBtn = document.getElementById("lower");
  const reasonEl = document.getElementById("reason");
  const expiryEl = document.getElementById("expiry");

  function show(url) {
    let display = url;
    try {
      const u = new URL(url);
      display = u.hostname + (u.pathname && u.pathname !== "/" ? u.pathname : "");
    } catch (e) {}
    el.textContent = "対象: " + display;
    if (lowerBtn) lowerBtn.disabled = false;
    renderInfo(url);
  }

  function showUnknown() {
    el.textContent = "元のURLを取得できませんでした。ブラウザの戻るボタンで戻ってください。";
    if (reasonEl) reasonEl.textContent = "原因: 元のURLを取得できませんでした。";
  }

  function hostOf(url) {
    try { return normalizeHost(new URL(url).hostname); } catch (e) { return ""; }
  }

  function formatTime(t) {
    try {
      const d = new Date(t);
      const pad = (n) => String(n).padStart(2, "0");
      return d.getFullYear() + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    } catch (e) { return ""; }
  }

  function renderInfo(url) {
    const host = hostOf(url);
    if (!host) return;
    chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides", "siteOverrideExpiry", "escapeOverrides", "siteCustomSettings", "siteCustomModes", "disabledSites", "blockedDomains", "siteBlockerEnabled", "mode", "customSettings", "expiredEscapeNotices"], function (data) {
      if (chrome.runtime.lastError || !data) return;
      const now = Date.now();
      const escMap = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
      const esc = escMap[host] || null;
      const expiryMap = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
      const expAt = (esc && typeof esc.expiresAt === "number") ? esc.expiresAt : expiryMap[host];
      const reasons = [];
      if (esc && typeof esc.expiresAt === "number" && now > esc.expiresAt) {
        reasons.push("24時間の脱出期限（" + formatTime(esc.expiresAt) + "）が切れたため、元のブロック設定に戻りました。");
      }
      const rawNotices = (data.expiredEscapeNotices && typeof data.expiredEscapeNotices === "object") ? data.expiredEscapeNotices : {};
      const maxAge = 7 * 24 * 60 * 60 * 1000;
      const notices = {};
      for (const k of Object.keys(rawNotices)) {
        const n = rawNotices[k];
        const at = (n && typeof n.at === "number") ? n.at : (n && typeof n.expiresAt === "number" ? n.expiresAt : 0);
        if (n && typeof n.expiresAt === "number" && Date.now() - at <= maxAge) notices[k] = n;
      }
      const notice = notices[host];
      if (notice && typeof notice.expiresAt === "number") {
        reasons.push("期限切れで戻った（" + formatTime(notice.expiresAt) + "）。");
        try {
          const nextNotices = Object.assign({}, notices);
          delete nextNotices[host];
          chrome.storage.local.set({ expiredEscapeNotices: nextNotices }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
      } else if (Object.keys(notices).length !== Object.keys(rawNotices).length) {
        try { chrome.storage.local.set({ expiredEscapeNotices: notices }, () => { void chrome.runtime.lastError; }); } catch (e) {}
      }
      const domains = (S.normalizeDomains ? S.normalizeDomains(data.blockedDomains || []) : (data.blockedDomains || []));
      const matched = domains.find((d) => (S.hostMatchesDomain ? S.hostMatchesDomain(host, d) : host === d));
      if (matched) reasons.push("ブロック対象ドメイン「" + matched + "」が登録されていて、");
      const eff = S.resolveEffective ? S.resolveEffective(data, host, now) : null;
      if (reasonEl) {
        const lvl = eff ? eff.level : null;
        const cause = (lvl === null) ? "有効レベルを取得できませんでした。" : (lvl >= 3 ? "有効レベルが MAX のためブロックしています。" : ("有効レベルが " + lvl + " のためブロックしています。"));
        let text = reasons.length ? reasons.join("") + cause : cause;
        if (eff) text += "（現在の有効レベル: " + eff.level + "）";
        reasonEl.textContent = "原因: " + text;
      }
      if (expiryEl) {
        if (typeof expAt === "number" && expAt > now) expiryEl.textContent = "解除の期限: " + formatTime(expAt) + "（この時刻に元の設定へ戻ります）";
        else if (typeof expAt === "number" && expAt <= now) expiryEl.textContent = "解除の期限: " + formatTime(expAt) + "（期限切れ）";
        else expiryEl.textContent = "解除の期限: なし（解除すると 24 時間後に元へ戻ります）";
      }
    });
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

  if (reasonEl) reasonEl.textContent = "原因: URL取得中…";
  ask(8);
  try {
    chrome.storage.local.get(["dnrError"], (data) => {
      const el = document.getElementById("dnrError");
      if (el && data && data.dnrError) {
        el.textContent = "サイトブロックのルール更新に失敗しました。拡張を再読み込みしてください。";
        el.style.display = "block";
      }
    });
  } catch (e) {}

  // Escape the blocked page for this site only, regardless of the cause.
  // Always write the top layer: site custom mode on with the current effective
  // feature set minus the MAX-only features. siteOverrides is never touched.
  // The existing site custom set is backed up and restored at expiry.
  if (lowerBtn) lowerBtn.addEventListener("click", function () {
    if (lowerBtn.disabled) return;
    lowerBtn.disabled = true;
    const host = hostOf(orig);
    if (!host) {
      el.textContent = "元のURLが分からないため、このサイトだけの設定を変更できません。ブラウザの戻るボタンで戻ってください。";
      if (lowerBtn) lowerBtn.disabled = false;
      return;
    }
    chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides", "mode", "customSettings", "siteCustomSettings", "siteCustomModes", "disabledSites", "escapeOverrides"], function (data) {
      if (chrome.runtime.lastError) {
        el.textContent = "保存できませんでした。拡張を再読み込みしてからやり直してください。";
        lowerBtn.disabled = false;
        return;
      }
      const now = Date.now();
    const existingEscape = (data.escapeOverrides && data.escapeOverrides[host]) ? data.escapeOverrides[host] : null;
    if (existingEscape && typeof existingEscape.expiresAt === "number" && now < existingEscape.expiresAt) {
      el.textContent = "すでに解除中です。";
      if (lowerBtn) lowerBtn.disabled = false;
      return;
    }
      const expiresAt = now + 24 * 60 * 60 * 1000;
      const eff = S.resolveEffective ? S.resolveEffective(data || {}, host, now) : { features: normalizeCustomSettings(null) };
      const baseFeatures = (eff && eff.features) ? eff.features : normalizeCustomSettings(null);
      const nextFeatures = {};
      for (const f of (S.CUSTOM_FEATURES || Object.keys(baseFeatures))) nextFeatures[f] = !!baseFeatures[f];
      nextFeatures.imageRemove = false;
      nextFeatures.videoCanvasBlock = false;
      nextFeatures.webglDisable = false;
      const rawSiteCustom = normalizeSiteCustomSettings(data && data.siteCustomSettings);
      const hadSettings = Object.prototype.hasOwnProperty.call(rawSiteCustom, host);
      const siteCustom = Object.assign({}, rawSiteCustom);
      siteCustom[host] = nextFeatures;
      const rawModes = normalizeSiteCustomModes(data && data.siteCustomModes);
      const hadMode = rawModes[host] === true;
      const modes = Object.assign({}, rawModes);
      modes[host] = true;
      const escapeOverrides = (data && data.escapeOverrides && typeof data.escapeOverrides === "object") ? Object.assign({}, data.escapeOverrides) : {};
      // Re-escaping after the previous escape expired but before the worker
      // restored it must not overwrite the backed-up prev with the escape's
      // own weakened settings: keep the original backup so expiry still
      // restores the user's real settings.
      const expiredPrev = (existingEscape && typeof existingEscape.expiresAt === "number" && now > existingEscape.expiresAt &&
        existingEscape.prev && existingEscape.prev.has) ? existingEscape.prev : null;
      escapeOverrides[host] = {
        expiresAt: expiresAt,
        prev: expiredPrev || { has: true, mode: hadMode, settings: hadSettings ? rawSiteCustom[host] : null },
      };
      chrome.storage.local.set({ siteCustomModes: modes, siteCustomSettings: siteCustom, escapeOverrides: escapeOverrides }, function () {
        if (chrome.runtime.lastError) {
          el.textContent = "保存できませんでした。拡張を再読み込みしてからやり直してください。";
          lowerBtn.disabled = false;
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
