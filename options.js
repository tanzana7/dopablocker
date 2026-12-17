// options.js
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : fb);
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));
  const normalizeSiteCustomModes = (m) => (S.normalizeSiteCustomModes ? S.normalizeSiteCustomModes(m) : (m || {}));
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const CUSTOM_FEATURES = S.CUSTOM_FEATURES || [];

  function getStorage(keys) { return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {}))); }
  function setStorage(obj) { return new Promise((resolve) => { try { chrome.storage.local.set(obj, () => { if (chrome.runtime.lastError) { resolve(false); return; } resolve(true); }); } catch (e) { resolve(false); } }); }

  function normalizeDomains(lines) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "normalizeDomains", domains: lines }, (res) => {
          if (chrome.runtime.lastError || !res || !res.ok) { resolve({ ok: false, valid: [], invalid: [] }); return; }
          resolve({ ok: true, valid: res.domains || [], invalid: res.invalid || [] });
        });
      } catch (e) { resolve({ ok: false, valid: [], invalid: [] }); }
    });
  }

  function updateCurrentState(data) {
    const el = $("currentState");
    const enabled = data && data.enabled !== false;
    const blocker = data && data.siteBlockerEnabled !== false;
    const custom = data && data.mode === "custom";
    if (el) {
      const appMode = custom ? "カスタム" : "レベル";
      el.textContent = "現在: " + (enabled ? "有効" : "無効") + " / モード: " + appMode + " / サイトブロッカー: " + (blocker ? "ON" : "OFF");
    }
    const customModeState = $("customModeState");
    if (customModeState) customModeState.textContent = custom && enabled ? "有効" : "無効";
  }
  async function refreshDnrError() {
    const data = await getStorage(["dnrError"]);
    const el = $("dnrError");
    if (!el) return;
    if (data && data.dnrError) { el.textContent = "DNRエラー: " + data.dnrError; el.style.display = "block"; }
    else { el.textContent = ""; el.style.display = "none"; }
  }

  async function renderOverrides() {
    const data = await getStorage(["siteOverrides", "siteOverrideExpiry"]);
    const expiry = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const now = Date.now();
    const raw = normalizeOverrides(data.siteOverrides);
    const overrides = {};
    for (const k of Object.keys(raw)) { if (expiry[k] && now > expiry[k]) continue; overrides[k] = raw[k]; }
    const list = $("overrideList");
    list.innerHTML = "";
    const keys = Object.keys(overrides).sort();
    if (!keys.length) { list.textContent = "（サイト別設定はありません）"; return; }
    keys.forEach((k) => {
      const div = document.createElement("div");
      const span = document.createElement("span");
      span.textContent = k + " → " + overrides[k];
      const btn = document.createElement("button");
      btn.textContent = "削除";
      btn.addEventListener("click", async () => {
        const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteOverrideExpiry", "escapeOverrides"]);
        const ov = normalizeOverrides(fresh.siteOverrides);
        delete ov[k];
        const custom = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(fresh.siteCustomSettings) : (fresh.siteCustomSettings || {});
        const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
        const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
        if (!custom || custom[k] === undefined) { delete expiry[k]; delete escapeOverrides[k]; }
        const ok = await setStorage({ siteOverrides: ov, siteOverrideExpiry: expiry, escapeOverrides: escapeOverrides });
        if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
        renderOverrides();
      });
      div.appendChild(span);
      div.appendChild(btn);
      list.appendChild(div);
    });
  }

  async function renderLogs() {
    const data = await getStorage(["dbLogs"]);
    const list = Array.isArray(data.dbLogs) ? data.dbLogs : [];
    const el = $("logList");
    if (!el) return;
    el.innerHTML = "";
    const recent = list.slice(-100).reverse();
    if (!recent.length) { el.textContent = "（ログはありません）"; return; }
    recent.forEach((e) => {
      const div = document.createElement("div");
      let detail = "";
      try { detail = JSON.stringify(e.details || {}); } catch (err) { detail = String(e.details || ""); }
      div.textContent = (e.t || "") + " [" + (e.type || "") + "] " + (e.host || "") + " " + detail;
      el.appendChild(div);
    });
  }

  async function renderSiteCustomSettings() {
    const data = await getStorage(["siteCustomSettings", "siteCustomModes", "siteOverrideExpiry"]);
    const expiry = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const now = Date.now();
    const map = normalizeSiteCustomSettings(data.siteCustomSettings);
    const modes = normalizeSiteCustomModes(data.siteCustomModes);
    const list = $("siteCustomList");
    if (!list) return;
    list.innerHTML = "";
    const keys = [...new Set([...Object.keys(map), ...Object.keys(modes)])]
      .filter((k) => !expiry[k] || now <= expiry[k]).sort();
    if (!keys.length) { list.textContent = "（サイト別カスタム設定はありません）"; return; }
    keys.forEach((k) => {
      const div = document.createElement("div");
      const span = document.createElement("span");
      span.textContent = Object.hasOwn(map, k) ? k + " → " + JSON.stringify(map[k]) : k;
      const btn = document.createElement("button");
      btn.textContent = "削除";
      btn.addEventListener("click", async () => {
        const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteCustomModes", "siteOverrideExpiry", "escapeOverrides"]);
        const siteCustomSettings = normalizeSiteCustomSettings(fresh.siteCustomSettings);
        const siteCustomModes = normalizeSiteCustomModes(fresh.siteCustomModes);
        delete siteCustomSettings[k];
        delete siteCustomModes[k];
        const overrides = normalizeOverrides(fresh.siteOverrides);
        const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
        const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
        if (overrides[k] === undefined) {
          delete expiry[k];
          if (isLegacyEscapeOverride(escapeOverrides[k])) delete escapeOverrides[k];
        }
        const ok = await setStorage({ siteCustomSettings, siteCustomModes, siteOverrideExpiry: expiry, escapeOverrides });
        if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
        renderSiteCustomSettings();
      });
      div.appendChild(span);
      div.appendChild(btn);
      list.appendChild(div);
    });
  }

  async function init() {
    const data = await getStorage(["enabled","globalLevel","blockedDomains","classifierMode","adaptionApiKey","adaptionModel","adaptionStackId","model","stackId","customSettings","mode","siteBlockerEnabled","textFilterEnabled","textFilterPreset"]);
    $("enabled").checked = data.enabled !== false;
    $("globalLevel").value = String(clampLevel(data.globalLevel, 0));
    const domains = data.blockedDomains || [];
    $("domains").value = domains.join("\n");
    const mode = data.classifierMode || "rule";
    document.querySelectorAll('input[name="mode"]').forEach((r) => { r.checked = (r.value === mode); });
    $("apiKey").value = data.adaptionApiKey || "";
    $("model").value = data.adaptionModel || data.model || "";
    $("stackId").value = data.adaptionStackId || data.stackId || "";
    $("textFilterEnabled").checked = data.textFilterEnabled === true;
    updateCurrentState(data);
    refreshDnrError();
    const cs = normalizeCustomSettings(data.customSettings);
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    renderOverrides();
    renderSiteCustomSettings();
    renderLogs();
  }

  // global level / enabled save on change
  $("globalLevel").addEventListener("change", async (e) => {
    const before = await getStorage(["globalLevel"]);
    const prev = String(clampLevel(before.globalLevel, 0));
    const ok = await setStorage({ globalLevel: clampLevel(parseInt(e.target.value, 10), 1) });
    if (!ok) { e.target.value = prev; $("domainStatus").textContent = "保存できませんでした。"; }
  });
  $("enabled").addEventListener("change", async (e) => {
    const prev = !e.target.checked;
    const ok = await setStorage({ enabled: e.target.checked });
    if (!ok) { e.target.checked = prev; $("domainStatus").textContent = "保存できませんでした。"; }
  });

  $("saveDomains").addEventListener("click", async () => {
    const lines = $("domains").value.split("\n");
    const res = await normalizeDomains(lines);
    if (!res.ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
    const okDomains = await setStorage({ blockedDomains: res.valid });
    if (!okDomains) { $("domainStatus").textContent = "保存できませんでした。"; return; }
    $("domains").value = res.valid.join("\n");
    let msg = "保存しました";
    if (res.invalid.length) msg += "（無効な行を除外: " + res.invalid.join(", ") + "）";
    $("domainStatus").textContent = msg;
    setTimeout(() => { $("domainStatus").textContent = ""; }, 4000);
  });

  // 新形式の一時解除（maxLevel を持つエントリ）は siteOverrides / siteCustomSettings に依存しない
  // 独立設定なので、どちらの一括削除でも旧形式のエントリだけを消して新形式は保持する。
  const isLegacyEscapeOverride = (entry) => !!(entry && typeof entry.maxLevel !== "number");

  $("clearOverridesBtn").addEventListener("click", async () => {
    const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteOverrideExpiry", "escapeOverrides"]);
    const custom = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(fresh.siteCustomSettings) : (fresh.siteCustomSettings || {});
    const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
    const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
    const ov = normalizeOverrides(fresh.siteOverrides);
    for (const k of Object.keys(ov)) {
      if (!custom || custom[k] === undefined) { delete expiry[k]; if (isLegacyEscapeOverride(escapeOverrides[k])) delete escapeOverrides[k]; }
    }
    // Clean orphan keys that belong to neither map.
    for (const k of Object.keys(expiry)) { if (!custom || custom[k] === undefined) delete expiry[k]; }
    for (const k of Object.keys(escapeOverrides)) {
      if ((!custom || custom[k] === undefined) && isLegacyEscapeOverride(escapeOverrides[k])) delete escapeOverrides[k];
    }
    const ok = await setStorage({ siteOverrides: {}, siteOverrideExpiry: expiry, escapeOverrides: escapeOverrides });
    if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
    renderOverrides();
  });
  const clearSiteCustomBtn = $("clearSiteCustomBtn");
  if (clearSiteCustomBtn) clearSiteCustomBtn.addEventListener("click", async () => {
    const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteOverrideExpiry", "escapeOverrides"]);
    const overrides = normalizeOverrides(fresh.siteOverrides);
    const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
    const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
    const m = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(fresh.siteCustomSettings) : (fresh.siteCustomSettings || {});
    for (const k of Object.keys(m)) {
      if (!overrides || overrides[k] === undefined) { delete expiry[k]; if (isLegacyEscapeOverride(escapeOverrides[k])) delete escapeOverrides[k]; }
    }
    // Clean orphan keys that belong to neither map.
    for (const k of Object.keys(expiry)) { if (!overrides || overrides[k] === undefined) delete expiry[k]; }
    for (const k of Object.keys(escapeOverrides)) {
      if ((!overrides || overrides[k] === undefined) && isLegacyEscapeOverride(escapeOverrides[k])) delete escapeOverrides[k];
    }
    const ok = await setStorage({ siteCustomSettings: {}, siteCustomModes: {}, siteOverrideExpiry: expiry, escapeOverrides: escapeOverrides });
    if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
    renderSiteCustomSettings();
  });

  const copyLogsBtn = $("copyLogsBtn");
  if (copyLogsBtn) copyLogsBtn.addEventListener("click", async () => {
    const data = await getStorage(["dbLogs"]);
    const text = JSON.stringify(Array.isArray(data.dbLogs) ? data.dbLogs : [], null, 2);
    try {
      await navigator.clipboard.writeText(text);
      $("logStatus").textContent = "コピーしました";
    } catch (e) {
      $("logStatus").textContent = "コピーできませんでした";
    }
    setTimeout(() => { const s = $("logStatus"); if (s) s.textContent = ""; }, 3000);
  });
  const clearLogsBtn = $("clearLogsBtn");
  if (clearLogsBtn) clearLogsBtn.addEventListener("click", async () => {
    await setStorage({ dbLogs: [] });
    renderLogs();
  });
  const downloadLogsBtn = $("downloadLogsBtn");
  if (downloadLogsBtn) downloadLogsBtn.addEventListener("click", async () => {
    const data = await getStorage(["dbLogs"]);
    const logs = Array.isArray(data.dbLogs) ? data.dbLogs : [];
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + "-" + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    const filename = "dopamine-log-" + stamp + ".json";
    const url = "data:application/json;charset=utf-8," + encodeURIComponent(JSON.stringify(logs, null, 2));
    try {
      chrome.downloads.download({ url: url, filename: filename, saveAs: false, conflictAction: "uniquify" }, (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          $("logStatus").textContent = "保存できませんでした";
          return;
        }
        $("logStatus").textContent = "保存しました: ダウンロード/" + filename;
      });
    } catch (e) {
      $("logStatus").textContent = "保存できませんでした";
      return;
    }
    setTimeout(() => { const s = $("logStatus"); if (s) s.textContent = ""; }, 4000);
  });

  $("saveCustom").addEventListener("click", async () => {
    const cs = {};
    document.querySelectorAll("[data-feat]").forEach((cb) => { cs[cb.getAttribute("data-feat")] = cb.checked; });
    const ok = await setStorage({ customSettings: normalizeCustomSettings(cs), mode: "custom" });
    $("customStatus").textContent = ok ? "保存しました（カスタムモードを有効にしました）" : "保存できませんでした";
    if (!ok) return;
    setTimeout(() => { $("customStatus").textContent = ""; }, 3000);
  });
  $("disableCustom").addEventListener("click", async () => {
    const ok = await setStorage({ mode: "level" });
    $("customStatus").textContent = ok ? "カスタムモードをオフにしました" : "保存できませんでした";
    if (!ok) return;
    setTimeout(() => { $("customStatus").textContent = ""; }, 3000);
  });

  $("saveModel").addEventListener("click", async () => {
    const modeEl = document.querySelector('input[name="mode"]:checked');
    const mode = modeEl ? modeEl.value : "rule";
    const apiKey = $("apiKey").value.trim();
    const modelId = $("model").value.trim();
    const stackId = $("stackId").value.trim();
    const ok = await setStorage({
      classifierMode: mode,
      adaptionApiKey: apiKey,
      adaptionModel: modelId,
      adaptionStackId: stackId,
    });
    if (ok) {
      try { chrome.storage.local.remove(["model", "stackId"], () => { void chrome.runtime.lastError; }); } catch (e) {}
    }
    $("modelStatus").textContent = ok ? "保存しました" : "保存できませんでした";
    setTimeout(() => { $("modelStatus").textContent = ""; }, 3000);
  });

  $("saveTextFilter").addEventListener("click", async () => {
    const wasChecked = $("textFilterEnabled").checked;
    const wasApiKey = $("apiKey").value;
    const ok = await setStorage({
      textFilterEnabled: $("textFilterEnabled").checked,
      adaptionApiKey: $("apiKey").value.trim(),
    });
    if (!ok) {
      const d = await getStorage(["textFilterEnabled", "adaptionApiKey"]);
      $("textFilterEnabled").checked = d.textFilterEnabled === true;
      $("apiKey").value = d.adaptionApiKey || "";
      $("textFilterStatus").textContent = "保存できませんでした";
      return;
    }
    $("textFilterStatus").textContent = "保存しました";
    setTimeout(() => { const s = $("textFilterStatus"); if (s) s.textContent = ""; }, 3000);
  });
  $("clearTextFilterCache").addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "clearTextFilterCache" }, (res) => {
      $("textFilterStatus").textContent = res && res.ok ? "キャッシュを消去しました" : "消去できませんでした";
      setTimeout(() => { const s = $("textFilterStatus"); if (s) s.textContent = ""; }, 3000);
    });
  });

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.dbLogs) renderLogs();
      if (changes.enabled || changes.globalLevel || changes.mode || changes.classifierMode || changes.siteBlockerEnabled) {
        getStorage(["enabled","globalLevel","mode","classifierMode","siteBlockerEnabled"]).then((d) => updateCurrentState(d));
      }
      if (changes.siteOverrides || changes.siteOverrideExpiry) renderOverrides();
      if (changes.dnrError) refreshDnrError();
      if (changes.siteCustomSettings || changes.siteCustomModes || changes.siteOverrideExpiry) renderSiteCustomSettings();
    });
  } catch (e) {}

  init();
})();
