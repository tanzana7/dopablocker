// blocked.js - shows the original URL of the blocked tab.
// The URL is kept in chrome.storage.session by background.js. The worker may
// still be waking up when this page loads, so ask a few times.
(function () {
  "use strict";

  const S = self.DBShared || {};
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));

  const params = new URLSearchParams(location.search);
  let orig = params.get("url") || "";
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

  if (orig) {
    show(orig);
  } else {
    ask(4);
  }

  // Lower the level for this site only. Writing globalLevel here used to drop
  // every other site to Level 3 as well.
  document.getElementById("lower").addEventListener("click", function () {
    const host = hostOf(orig);
    if (!host) {
      el.textContent = "元のURLが分からないため、このサイトだけの設定を変更できません。ブラウザの戻るボタンで戻ってください。";
      return;
    }
    chrome.storage.local.get(["siteOverrides"], function (data) {
      const overrides = normalizeOverrides(data && data.siteOverrides);
      overrides[host] = 3;
      chrome.storage.local.set({ siteOverrides: overrides }, function () {
        // The DNR rules are rebuilt asynchronously. Navigating now can hit the
        // old rule and land back here, so wait for the rebuild to finish.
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
        // Do not wait forever if the worker does not answer.
        setTimeout(go, 2000);
      });
    });
  });

  document.getElementById("opts").addEventListener("click", function (e) {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });
})();
