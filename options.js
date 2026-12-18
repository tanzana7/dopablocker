// options.js
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : fb);
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
  const normalizeSiteCustomSettings = (m) => (S.normalizeSiteCustomSettings ? S.normalizeSiteCustomSettings(m) : (m || {}));
  const normalizeSiteCustomModes = (m) => (S.normalizeSiteCustomModes ? S.normalizeSiteCustomModes(m) : (m && typeof m === "object" ? m : {}));
  const normalizeDisabledSites = (m) => (S.normalizeDisabledSites ? S.normalizeDisabledSites(m) : (m && typeof m === "object" ? m : {}));
  const normalizeCustomSettings = (o) => (S.normalizeCustomSettings ? S.normalizeCustomSettings(o) : (o || {}));
  const CUSTOM_FEATURES = S.CUSTOM_FEATURES || [];

  function getStorage(keys) { return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {}))); }
  function setStorage(obj) { return new Promise((resolve) => { try { chrome.storage.local.set(obj, () => { if (chrome.runtime.lastError) { resolve(false); return; } resolve(true); }); } catch (e) { resolve(false); } }); }
  let saveQueue = Promise.resolve();
  function setStorageSerialized(obj) {
    const run = () => setStorage(obj);
    saveQueue = saveQueue.then(run, run);
    return saveQueue;
  }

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

  const dirtySections = new Set();
  function renderUnsavedBar() {
    const el = $("unsavedBar");
    if (el) el.style.display = dirtySections.size ? "block" : "none";
  }
  function clearUnsaved(section) {
    if (section) dirtySections.delete(section); else dirtySections.clear();
    renderUnsavedBar();
  }
  function markUnsaved(section) {
    dirtySections.add(section || "general");
    renderUnsavedBar();
  }
  function sectionFor(el) {
    if (!el) return "general";
    if (el.id === "domains") return "domains";
    if (el.id === "apiKey" || el.id === "textFilterEnabled") return "textfilter";
    if (el.id === "model" || el.id === "stackId" || el.name === "mode") return "model";
    if (el.getAttribute && el.getAttribute("data-feat")) return "custom";
    return "global";
  }
  function setText(id, msg) {
    const el = $(id);
    if (el) el.textContent = msg || "";
  }
  function formatTime(t) {
    try {
      const d = new Date(t);
      const pad = (n) => String(n).padStart(2, "0");
      return d.getFullYear() + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    } catch (e) { return ""; }
  }
  function levelLabel(n) {
    const lvl = clampLevel(n, 0);
    return lvl >= 3 ? "MAX" : String(lvl);
  }

  function updateCurrentState(data) {
    const el = $("currentState");
    if (!el) return;
    const enabled = data && data.enabled !== false;
    const blocker = data && data.siteBlockerEnabled !== false;
    const appMode = (data && data.mode === "custom") ? "カスタム" : "レベル";
    el.textContent = "現在: " + (enabled ? "有効" : "無効") + " / モード: " + appMode + " / サイトブロッカー: " + (blocker ? "ON" : "OFF");
  }
  async function refreshDnrError() {
    const data = await getStorage(["dnrError"]);
    const el = $("dnrError");
    if (!el) return;
    if (data && data.dnrError) {
      el.textContent = "サイトブロックのルール更新に失敗しました。拡張を再読み込みしてください。";
      el.style.display = "block";
    } else {
      el.textContent = "";
      el.style.display = "none";
    }
  }

  async function renderOverrides() {
    const data = await getStorage(["siteOverrides", "siteOverrideExpiry", "escapeOverrides"]);
    const expiry = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const escapes = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    const now = Date.now();
    const raw = normalizeOverrides(data.siteOverrides);
    const overrides = {};
    for (const k of Object.keys(raw)) { if (expiry[k] && now > expiry[k]) continue; overrides[k] = raw[k]; }
    const list = $("overrideList");
    if (!list) return;
    list.innerHTML = "";
    const keys = Object.keys(overrides).sort();
    const escapeKeys = Object.keys(escapes).sort();
    if (!keys.length && !escapeKeys.length) { list.textContent = "（サイト別設定はありません）"; return; }
    keys.forEach((k) => {
      const div = document.createElement("div");
      const span = document.createElement("span");
      const exp = expiry[k];
      span.textContent = k + " → " + levelLabel(overrides[k]) + (exp ? "（期限: " + formatTime(exp) + "）" : "");
      const btn = document.createElement("button");
      btn.textContent = "削除";
      btn.addEventListener("click", async () => {
        const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteOverrideExpiry", "escapeOverrides"]);
        const ov = normalizeOverrides(fresh.siteOverrides);
        delete ov[k];
        const custom = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(fresh.siteCustomSettings) : (fresh.siteCustomSettings || {});
        const expiry2 = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
        const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
        if (!custom || custom[k] === undefined) { delete expiry2[k]; delete escapeOverrides[k]; }
        const ok = await setStorageSerialized({ siteOverrides: ov, siteOverrideExpiry: expiry2, escapeOverrides: escapeOverrides });
        if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
        renderOverrides();
      });
      div.appendChild(span);
      div.appendChild(btn);
      list.appendChild(div);
    });
    escapeKeys.forEach((k) => {
      const e = escapes[k];
      if (!e || typeof e.expiresAt !== "number") return;
      const expired = now > e.expiresAt;
      const div = document.createElement("div");
      const span = document.createElement("span");
      span.textContent = k + " → 脱出設定（" + (expired ? "期限切れ" : "期限") + ": " + formatTime(e.expiresAt) + "）";
      const btn = document.createElement("button");
      btn.textContent = "解除";
      btn.addEventListener("click", async () => {
        const fresh = await getStorage(["siteCustomSettings", "siteCustomModes", "escapeOverrides"]);
        const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? Object.assign({}, fresh.escapeOverrides) : {};
        delete escapeOverrides[k];
        const custom = normalizeSiteCustomSettings(fresh.siteCustomSettings);
        const modes = normalizeSiteCustomModes(fresh.siteCustomModes);
        delete custom[k];
        delete modes[k];
        const ok = await setStorageSerialized({ escapeOverrides: escapeOverrides, siteCustomSettings: custom, siteCustomModes: modes });
        if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
        renderOverrides();
        renderSiteCustomSettings();
      });
      div.appendChild(span);
      div.appendChild(btn);
      list.appendChild(div);
    });
  }

  async function renderSiteCustomSettings() {
    const data = await getStorage(["siteCustomSettings", "siteCustomModes", "siteOverrideExpiry", "escapeOverrides"]);
    const expiry = (data.siteOverrideExpiry && typeof data.siteOverrideExpiry === "object") ? data.siteOverrideExpiry : {};
    const escapes = (data.escapeOverrides && typeof data.escapeOverrides === "object") ? data.escapeOverrides : {};
    const now = Date.now();
    const raw = normalizeSiteCustomSettings(data.siteCustomSettings);
    const modesRaw = normalizeSiteCustomModes(data.siteCustomModes);
    const siteExpiryFor = (k) => {
      const e = escapes[k];
      return (e && typeof e.expiresAt === "number") ? e.expiresAt : expiry[k];
    };
    const map = {};
    for (const k of Object.keys(raw)) { const exp = siteExpiryFor(k); if (exp && now > exp) continue; map[k] = { settings: raw[k], mode: !!modesRaw[k] }; }
    for (const k of Object.keys(modesRaw)) {
      if (map[k]) continue;
      const exp = siteExpiryFor(k);
      if (exp && now > exp) continue;
      if (modesRaw[k]) map[k] = { settings: null, mode: true };
    }
    const list = $("siteCustomList");
    if (!list) return;
    list.innerHTML = "";
    const keys = Object.keys(map).sort();
    if (!keys.length) { list.textContent = "（サイト別カスタム設定はありません）"; return; }
    keys.forEach((k) => {
      const entry = map[k];
      const exp = siteExpiryFor(k);
      const div = document.createElement("div");
      const span = document.createElement("span");
      const features = entry.settings ? Object.keys(entry.settings).filter((f) => entry.settings[f]).join(", ") : "（設定なし・モードのみ）";
      span.textContent = k + " → " + (features || "（すべて OFF）") + (exp ? "（期限: " + formatTime(exp) + "）" : "");
      const btn = document.createElement("button");
      btn.textContent = "削除";
      btn.addEventListener("click", async () => {
        const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteCustomModes", "siteOverrideExpiry", "escapeOverrides"]);
        const m = normalizeSiteCustomSettings(fresh.siteCustomSettings);
        delete m[k];
        const modes = normalizeSiteCustomModes(fresh.siteCustomModes);
        delete modes[k];
        const overrides = normalizeOverrides(fresh.siteOverrides);
        const expiry2 = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
        const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
        if (!overrides || overrides[k] === undefined) { delete expiry2[k]; delete escapeOverrides[k]; }
        const ok = await setStorageSerialized({ siteCustomSettings: m, siteCustomModes: modes, siteOverrideExpiry: expiry2, escapeOverrides: escapeOverrides });
        if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
        renderSiteCustomSettings();
        renderOverrides();
      });
      div.appendChild(span);
      div.appendChild(btn);
      list.appendChild(div);
    });
  }

  async function renderDisabledSites() {
    const data = await getStorage(["disabledSites"]);
    const map = normalizeDisabledSites(data.disabledSites);
    const list = $("disabledSitesList");
    if (!list) return;
    list.innerHTML = "";
    const keys = Object.keys(map).filter((k) => map[k] === true).sort();
    if (!keys.length) { list.textContent = "（電源 OFF のサイトはありません）"; return; }
    keys.forEach((k) => {
      const div = document.createElement("div");
      const span = document.createElement("span");
      span.textContent = k + " → 電源 OFF（このホストのみ）";
      const btn = document.createElement("button");
      btn.textContent = "解除";
      btn.addEventListener("click", async () => {
        const fresh = await getStorage(["disabledSites"]);
        const next = Object.assign({}, normalizeDisabledSites(fresh.disabledSites));
        delete next[k];
        const ok = await setStorageSerialized({ disabledSites: next });
        if (!ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
        renderDisabledSites();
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
      div.style.cssText = "white-space:pre-wrap;border-bottom:1px solid #eee;padding:4px 0;font-size:11px;";
      let detail = "";
      try { detail = JSON.stringify(e.details || {}); } catch (err) { detail = String(e.details || ""); }
      div.textContent = (e.t || "") + " [" + (e.type || "") + "] " + (e.host || "") + " " + detail;
      el.appendChild(div);
    });
  }

  async function refreshKeyWarnings() {
    const data = await getStorage(["adaptionApiKey", "textFilterEnabled", "classifierMode", "textFilterInvalidKey"]);
    const key = String(data.adaptionApiKey || "").trim();
    const tfOn = data.textFilterEnabled === true || ($("textFilterEnabled") && $("textFilterEnabled").checked);
    const tfEl = $("textFilterStatus");
    if (tfEl) {
      const current = tfEl.textContent || "";
      const isWarn = current.indexOf("無効") >= 0 || current.indexOf("空欄") >= 0;
      if (data.textFilterInvalidKey === true) tfEl.textContent = "キーが無効です。Adaption API キーを確認してください。";
      else if (tfOn && !key) tfEl.textContent = "注意: Adaption API キーが空欄です。このままでは文章フィルターは動作しません。";
      else if (isWarn) tfEl.textContent = "";
    }
    const modelOn = data.classifierMode === "model";
    const modelEl = $("modelStatus");
    if (modelEl) {
      const current = modelEl.textContent || "";
      const isWarn = current.indexOf("空欄") >= 0;
      if (modelOn && !key) modelEl.textContent = "注意: Adaption API キーが空欄です。このままではモデル判定は動かず、ルール判定になります。";
      else if (isWarn) modelEl.textContent = "";
    }
  }

  function setControlsEnabled(enabled) {
    try { document.querySelectorAll("button, input, select, textarea").forEach((el) => { el.disabled = !enabled; }); } catch (e) {}
  }
  async function init() {
    setControlsEnabled(false);
    try {
    const data = await getStorage(["enabled", "globalLevel", "blockedDomains", "classifierMode", "adaptionApiKey", "adaptionModel", "adaptionStackId", "model", "stackId", "customSettings", "mode", "siteBlockerEnabled", "textFilterEnabled", "textFilterPreset"]);
    $("enabled").checked = data.enabled !== false;
    if ($("siteBlockerEnabled")) $("siteBlockerEnabled").checked = data.siteBlockerEnabled !== false;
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
    refreshKeyWarnings();
    const cs = normalizeCustomSettings(data.customSettings);
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    renderOverrides();
    renderSiteCustomSettings();
    renderDisabledSites();
    renderLogs();
    } finally { try { setControlsEnabled(true); } catch (e) {} }
  }

  // global level / enabled save on change
  $("globalLevel").addEventListener("change", async (e) => {
    const before = await getStorage(["globalLevel"]);
    const prev = String(clampLevel(before.globalLevel, 0));
    const ok = await setStorageSerialized({ globalLevel: clampLevel(parseInt(e.target.value, 10), 1), mode: "level" });
    if (!ok) { e.target.value = prev; setText("globalStatus", "保存できませんでした。"); return; }
    setText("globalStatus", "保存しました");
    clearUnsaved("global");
    setTimeout(() => setText("globalStatus", ""), 3000);
  });
  $("enabled").addEventListener("change", async (e) => {
    const prev = !e.target.checked;
    const ok = await setStorageSerialized({ enabled: e.target.checked });
    if (!ok) { e.target.checked = prev; setText("globalStatus", "保存できませんでした。"); return; }
    setText("globalStatus", "保存しました");
    clearUnsaved("global");
    setTimeout(() => setText("globalStatus", ""), 3000);
  });
  const sb = $("siteBlockerEnabled");
  if (sb) sb.addEventListener("change", async (e) => {
    const prev = !e.target.checked;
    const ok = await setStorageSerialized({ siteBlockerEnabled: e.target.checked });
    if (!ok) { e.target.checked = prev; setText("globalStatus", "保存できませんでした。"); return; }
    setText("globalStatus", "保存しました");
    clearUnsaved("global");
    setTimeout(() => setText("globalStatus", ""), 3000);
  });

  $("saveDomains").addEventListener("click", async () => {
    const lines = $("domains").value.split("\n");
    const res = await normalizeDomains(lines);
    if (!res.ok) { setText("domainStatus", "保存できませんでした。"); return; }
    const okDomains = await setStorageSerialized({ blockedDomains: res.valid });
    if (!okDomains) { setText("domainStatus", "保存できませんでした。"); return; }
    $("domains").value = res.valid.join("\n");
    let msg = "保存しました";
    if (res.invalid.length) msg += "（無効な行を除外: " + res.invalid.join(", ") + "）";
    setText("domainStatus", msg);
    clearUnsaved("domains");
    setTimeout(() => setText("domainStatus", ""), 4000);
  });

  $("clearOverridesBtn").addEventListener("click", async () => {
    if (!confirm("すべてのサイト別レベル上書きを削除します。対象リスト外ホストの脱出設定（prev含む）も消え、復元できません。よろしいですか？")) return;
    const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteOverrideExpiry", "escapeOverrides"]);
    const custom = normalizeSiteCustomSettings(fresh.siteCustomSettings);
    const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
    const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
    const ov = normalizeOverrides(fresh.siteOverrides);
    for (const k of Object.keys(ov)) {
      if (!custom || custom[k] === undefined) { delete expiry[k]; delete escapeOverrides[k]; }
    }
    for (const k of Object.keys(expiry)) { if (!custom || custom[k] === undefined) delete expiry[k]; }
    for (const k of Object.keys(escapeOverrides)) { if (!custom || custom[k] === undefined) delete escapeOverrides[k]; }
    const ok = await setStorageSerialized({ siteOverrides: {}, siteOverrideExpiry: expiry, escapeOverrides: escapeOverrides });
    if (!ok) { setText("domainStatus", "保存できませんでした。"); return; }
    renderOverrides();
  });
  const clearSiteCustomBtn = $("clearSiteCustomBtn");
  if (clearSiteCustomBtn) clearSiteCustomBtn.addEventListener("click", async () => {
    if (!confirm("すべてのサイト別カスタム設定を削除します。対象リスト外ホストの脱出設定（prev含む）も消え、復元できません。よろしいですか？")) return;
    const fresh = await getStorage(["siteOverrides", "siteCustomSettings", "siteCustomModes", "siteOverrideExpiry", "escapeOverrides"]);
    const overrides = normalizeOverrides(fresh.siteOverrides);
    const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? fresh.siteOverrideExpiry : {};
    const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? fresh.escapeOverrides : {};
    const m = normalizeSiteCustomSettings(fresh.siteCustomSettings);
    for (const k of Object.keys(m)) {
      if (!overrides || overrides[k] === undefined) { delete expiry[k]; delete escapeOverrides[k]; }
    }
    for (const k of Object.keys(expiry)) { if (!overrides || overrides[k] === undefined) delete expiry[k]; }
    for (const k of Object.keys(escapeOverrides)) { if (!overrides || overrides[k] === undefined) delete escapeOverrides[k]; }
    const modes = normalizeSiteCustomModes(fresh.siteCustomModes);
    for (const k of Object.keys(modes)) {
      if (!overrides || overrides[k] === undefined) { delete expiry[k]; delete escapeOverrides[k]; }
    }
    const ok = await setStorageSerialized({ siteCustomSettings: {}, siteCustomModes: {}, siteOverrideExpiry: expiry, escapeOverrides: escapeOverrides });
    if (!ok) { setText("domainStatus", "保存できませんでした。"); return; }
    renderSiteCustomSettings();
    renderOverrides();
  });

  const copyLogsBtn = $("copyLogsBtn");
  if (copyLogsBtn) copyLogsBtn.addEventListener("click", async () => {
    const data = await getStorage(["dbLogs"]);
    const text = JSON.stringify(Array.isArray(data.dbLogs) ? data.dbLogs : [], null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setText("logStatus", "コピーしました");
    } catch (e) {
      setText("logStatus", "コピーできませんでした");
    }
    setTimeout(() => setText("logStatus", ""), 3000);
  });
  const clearLogsBtn = $("clearLogsBtn");
  if (clearLogsBtn) clearLogsBtn.addEventListener("click", async () => {
    await setStorageSerialized({ dbLogs: [] });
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
          setText("logStatus", "保存できませんでした");
          return;
        }
        setText("logStatus", "保存しました: ダウンロード/" + filename);
      });
    } catch (e) {
      setText("logStatus", "保存できませんでした");
      return;
    }
    setTimeout(() => setText("logStatus", ""), 4000);
  });

  $("saveCustom").addEventListener("click", async () => {
    const cs = {};
    document.querySelectorAll("[data-feat]").forEach((cb) => { cs[cb.getAttribute("data-feat")] = cb.checked; });
    // imageRemove and imageFrame are exclusive; imageRemove wins.
    if (cs.imageRemove && cs.imageFrame) cs.imageFrame = false;
    const normalized = normalizeCustomSettings(cs);
    const ok = await setStorageSerialized({ customSettings: normalized, mode: "custom" });
    if (!ok) { setText("customStatus", "保存できませんでした"); return; }
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!normalized[cb.getAttribute("data-feat")]; });
    setText("customStatus", "保存しました（カスタムモードを有効にしました）");
    clearUnsaved("custom");
    setTimeout(() => setText("customStatus", ""), 3000);
  });
  $("disableCustom").addEventListener("click", async () => {
    const ok = await setStorageSerialized({ mode: "level" });
    if (!ok) { setText("customStatus", "保存できませんでした"); return; }
    setText("customStatus", "カスタムモードをオフにしました");
    clearUnsaved("custom");
    setTimeout(() => setText("customStatus", ""), 3000);
  });

  $("saveModel").addEventListener("click", async () => {
    const modeEl = document.querySelector('input[name="mode"]:checked');
    const mode = modeEl ? modeEl.value : "rule";
    const apiKey = $("apiKey").value.trim();
    const modelId = $("model").value.trim();
    const stackId = $("stackId").value.trim();
    const ok = await setStorageSerialized({
      classifierMode: mode,
      adaptionApiKey: apiKey,
      adaptionModel: modelId,
      adaptionStackId: stackId,
      textFilterInvalidKey: false,
    });
    if (!ok) { setText("modelStatus", "保存できませんでした"); return; }
    try { chrome.storage.local.remove(["model", "stackId"], () => { void chrome.runtime.lastError; }); } catch (e) {}
    if (mode === "model" && !apiKey) {
      setText("modelStatus", "保存しました。ただし Adaption API キーが空欄のため、モデル判定は動かずルール判定になります。");
    } else {
      setText("modelStatus", "保存しました");
    }
    try { refreshKeyWarnings(); } catch (e) {}
    clearUnsaved("model");
    setTimeout(() => { try { setText("modelStatus", ""); refreshKeyWarnings(); } catch (e) {} }, 6000);
  });

  $("saveTextFilter").addEventListener("click", async () => {
    const ok = await setStorageSerialized({
      textFilterEnabled: $("textFilterEnabled").checked,
      adaptionApiKey: $("apiKey").value.trim(),
      textFilterInvalidKey: false,
    });
    if (!ok) {
      const d = await getStorage(["textFilterEnabled", "adaptionApiKey"]);
      $("textFilterEnabled").checked = d.textFilterEnabled === true;
      $("apiKey").value = d.adaptionApiKey || "";
      setText("textFilterStatus", "保存できませんでした");
      return;
    }
    if ($("textFilterEnabled").checked && !$("apiKey").value.trim()) {
      setText("textFilterStatus", "保存しました。ただし Adaption API キーが空欄のため、文章フィルターは動作しません。");
    } else {
      setText("textFilterStatus", "保存しました");
    }
    try { refreshKeyWarnings(); } catch (e) {}
    clearUnsaved("textfilter");
    setTimeout(() => { try { setText("textFilterStatus", ""); refreshKeyWarnings(); } catch (e) {} }, 6000);
  });
  $("clearTextFilterCache").addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "clearTextFilterCache" }, (res) => {
      setText("textFilterStatus", res && res.ok ? "キャッシュを消去しました" : "消去できませんでした");
      setTimeout(() => setText("textFilterStatus", ""), 3000);
    });
  });

  // Any edit flags unsaved changes; a successful save clears the flag.
  try {
    document.querySelectorAll('[data-feat="imageFrame"], [data-feat="imageRemove"]').forEach((cb) => {
      cb.addEventListener("change", () => {
        if (!cb.checked) return;
        const other = cb.getAttribute("data-feat") === "imageFrame" ? "imageRemove" : "imageFrame";
        const otherCb = document.querySelector('[data-feat="' + other + '"]');
        if (otherCb) otherCb.checked = false;
      });
    });
  } catch (e) {}
  try {
    const apiKeyInput = $("apiKey");
    if (apiKeyInput) apiKeyInput.addEventListener("input", () => { try { refreshKeyWarnings(); } catch (e) {} });
  } catch (e) {}
  try {
    document.querySelectorAll("input, textarea, select").forEach((el) => {
      el.addEventListener("input", () => markUnsaved(sectionFor(el)));
      el.addEventListener("change", () => markUnsaved(sectionFor(el)));
    });
  } catch (e) {}

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.dbLogs) renderLogs();
      if (changes.enabled || changes.globalLevel || changes.mode || changes.classifierMode || changes.siteBlockerEnabled) {
        getStorage(["enabled", "globalLevel", "mode", "classifierMode", "siteBlockerEnabled"]).then((d) => updateCurrentState(d));
      }
      if (changes.siteOverrides || changes.siteOverrideExpiry || changes.escapeOverrides) renderOverrides();
      if (changes.disabledSites) renderDisabledSites();
      if (changes.dnrError) refreshDnrError();
      if (changes.siteCustomSettings || changes.siteOverrideExpiry || changes.siteCustomModes || changes.escapeOverrides) renderSiteCustomSettings();
      if (changes.adaptionApiKey || changes.textFilterInvalidKey || changes.textFilterEnabled || changes.classifierMode) refreshKeyWarnings();
    });
  } catch (e) {}

  init();
})();
