// early.js - isolated world, document_start.
// Sets the dopamine level attribute before page scripts run, so inject.js can use it.
// chrome.storage is async: a page script that creates a WebGL context in the first
// few milliseconds can still beat this read. inject.js re-checks the attribute on
// every getContext call, and we set it again at DOMContentLoaded.
(function () {
  "use strict";

  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : fb);
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const levelForHost = (o, h, g) => (S.levelForHost ? S.levelForHost(o, h, g) : g);

  function apply(data) {
    const enabled = data && data.enabled !== false;
    const globalLevel = clampLevel(data && data.globalLevel, 1);
    const overrides = normalizeOverrides(data && data.siteOverrides);
    const host = normalizeHost(location.hostname || "");
    const level = enabled ? levelForHost(overrides, host, globalLevel) : 0;
    try {
      document.documentElement.setAttribute("data-dopamine-level", String(level));
    } catch (e) {}
  }

  function load() {
    try {
      chrome.storage.local.get(["enabled", "globalLevel", "siteOverrides"], (data) => {
        apply(data);
      });
    } catch (e) {}
  }

  load();
  try {
    document.addEventListener("DOMContentLoaded", load, { once: true });
  } catch (e) {}
})();
