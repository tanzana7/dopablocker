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
  const FEATURE_LABELS = { mono: "画面を白黒にする", favicon: "タブのサイトアイコンを消す", animStop: "アニメーションを止める", imageFrame: "画像を文字だけの枠にする", imageRemove: "画像を消す", mediaMute: "動画の自動再生と音を止める", shortsBlock: "Shortsへの移動を止める", videoCanvasBlock: "動画とCanvasを止める", webglDisable: "WebGLを止める", badgeHide: "通知の赤い数字を消す", scrollStop: "無限スクロールを止める", shortsHide: "Shorts・Reelsを見えなくする" };

  // Cross-context lock (popup/options/background share one name) so a
  // read-modify-write in one context cannot be overwritten by another.
  let __dbLockDepth = 0;
  async function withStorageLock(fn) {
    if (__dbLockDepth > 0) return fn();
    const run = async () => { __dbLockDepth++; try { return await fn(); } finally { __dbLockDepth--; } };
    try {
      if (typeof navigator !== "undefined" && navigator.locks && navigator.locks.request) {
        return await navigator.locks.request("dopamine-blocker-storage", run);
      }
    } catch (e) {}
    return run();
  }
  function getStorage(keys) { return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {}))); }
  function setStorage(obj) { return new Promise((resolve) => { try { chrome.storage.local.set(obj, () => { if (chrome.runtime.lastError) { resolve(false); return; } resolve(true); }); } catch (e) { resolve(false); } }); }
  let saveQueue = Promise.resolve();
  function setStorageSerialized(obj) {
    const run = () => withStorageLock(() => setStorage(obj));
    saveQueue = saveQueue.then(run, run);
    return saveQueue;
  }
  // Read-modify-write as one queued unit: the read happens inside the queue,
  // so two parallel deletions cannot both read the same snapshot and have the
  // second write resurrect what the first deleted. mutator(fresh) returns the
  // patch to write, or null to skip (e.g. the user cancelled a confirm that
  // was worded from the fresh state). mutator must not call the serialized
  // writers itself, or it would queue behind its own task.
  function updateStorageSerialized(keys, mutator) {
    const run = () => withStorageLock(async () => {
      try {
        const fresh = await getStorage(keys);
        const patch = mutator(fresh);
        if (!patch) return { ok: true, skipped: true };
        const ok = await setStorage(patch);
        return { ok: ok, skipped: false };
      } catch (e) {
        return { ok: false, skipped: false };
      }
    });
    const p = saveQueue.then(run, run);
    saveQueue = p.then(() => {}, () => {});
    return p;
  }
  // An escape prev only holds something worth losing when it had a custom
  // set; blocked.js always writes has:true, even for "nothing before".
  function escapePrevMeaningful(entry) {
    const prev = entry && entry.prev;
    return !!(prev && prev.has && (prev.mode || prev.settings));
  }
  function isLegacyEscapeOverride(entry) {
    return !!(entry && typeof entry.maxLevel !== "number");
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
    if (el.id === "customModeToggle") return "custom";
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
        const res = await updateStorageSerialized(["siteOverrides", "siteCustomSettings", "siteCustomModes", "siteOverrideExpiry", "escapeOverrides"], (fresh) => {
          const ov = normalizeOverrides(fresh.siteOverrides);
          const custom = normalizeSiteCustomSettings(fresh.siteCustomSettings);
          const modes = normalizeSiteCustomModes(fresh.siteCustomModes);
          const expiry2 = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? Object.assign({}, fresh.siteOverrideExpiry) : {};
          const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? Object.assign({}, fresh.escapeOverrides) : {};
          // Legacy escapes may hold a prev backup; new-format escapes are an
          // independent timed layer and must survive site-setting cleanup.
          const hasCustomSet = !!(custom && custom[k] !== undefined) || !!modes[k];
          const dropsExpiry = !hasCustomSet;
          const dropsLegacyEscape = dropsExpiry && isLegacyEscapeOverride(escapeOverrides[k]);
          const prevNote = (dropsLegacyEscape && escapePrevMeaningful(escapeOverrides[k]))
            ? "旧形式の一時解除（期限後に戻る元の設定）も削除され、復元できません。" : "";
          if (!confirm(k + " のサイト別レベル上書きを削除します。" + prevNote + "よろしいですか？")) return null;
          delete ov[k];
          if (dropsExpiry) delete expiry2[k];
          if (dropsLegacyEscape) delete escapeOverrides[k];
          return { siteOverrides: ov, siteOverrideExpiry: expiry2, escapeOverrides: escapeOverrides };
        });
        if (res.skipped) return;
        if (!res.ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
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
      span.textContent = k + " → 一時解除（" + (expired ? "期限切れ" : "期限") + ": " + formatTime(e.expiresAt) + "）";
      const btn = document.createElement("button");
      btn.textContent = "解除";
      btn.addEventListener("click", async () => {
        const res = await updateStorageSerialized(["siteCustomSettings", "siteCustomModes", "escapeOverrides", "siteOverrideExpiry"], (fresh) => {
          const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? Object.assign({}, fresh.escapeOverrides) : {};
          const expiry2 = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? Object.assign({}, fresh.siteOverrideExpiry) : {};
          const entry = escapeOverrides[k];
          if (!entry) return { escapeOverrides: escapeOverrides };
          if (!isLegacyEscapeOverride(entry)) {
            if (!confirm(k + " の一時解除を解除し、元の設定に戻します。よろしいですか？")) return null;
            delete escapeOverrides[k];
            return { escapeOverrides: escapeOverrides };
          }
          const prev = entry.prev;
          const msg = escapePrevMeaningful(entry)
            ? k + " の旧形式の一時解除を解除し、元のサイト別カスタム設定に戻します。よろしいですか？"
            : k + " の旧形式の一時解除を解除します。現在のサイト別カスタム設定も削除されます。よろしいですか？";
          if (!confirm(msg)) return null;
          delete escapeOverrides[k];
          const custom = normalizeSiteCustomSettings(fresh.siteCustomSettings);
          const modes = normalizeSiteCustomModes(fresh.siteCustomModes);
          // Restore a legacy prev backup; prev-less legacy escapes also clear
          // the custom set they created.
          if (prev && prev.has) {
            if (prev.settings) custom[k] = normalizeCustomSettings(prev.settings); else delete custom[k];
            if (prev.mode) modes[k] = true; else delete modes[k];
            if (entry && typeof entry.expiresAt === "number" && expiry2[k] === entry.expiresAt) delete expiry2[k];
          } else {
            delete custom[k];
            delete modes[k];
          }
          return { escapeOverrides: escapeOverrides, siteCustomSettings: custom, siteCustomModes: modes, siteOverrideExpiry: expiry2 };
        });
        if (res.skipped) return;
        if (!res.ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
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
      // Current-format escapes are an independent cap, not a custom expiry.
      return (e && typeof e.maxLevel !== "number" && typeof e.expiresAt === "number") ? e.expiresAt : expiry[k];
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
      const features = entry.settings ? Object.keys(entry.settings).filter((f) => entry.settings[f]).map((f) => FEATURE_LABELS[f] || f).join("、") : "（共通設定を引き継ぎ中）";
      span.textContent = k + " → " + (features || "（すべて OFF）") + (entry.mode ? "（有効）" : "（保存のみ）") + (exp ? "（期限: " + formatTime(exp) + "）" : "");
      const btn = document.createElement("button");
      btn.textContent = "削除";
      btn.setAttribute("aria-label", k + " のサイト別カスタム設定を削除");
      btn.addEventListener("click", async () => {
        const res = await updateStorageSerialized(["siteOverrides", "siteCustomSettings", "siteCustomModes", "siteOverrideExpiry", "escapeOverrides"], (fresh) => {
          const m = normalizeSiteCustomSettings(fresh.siteCustomSettings);
          const modes = normalizeSiteCustomModes(fresh.siteCustomModes);
          const overrides = normalizeOverrides(fresh.siteOverrides);
          const expiry2 = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? Object.assign({}, fresh.siteOverrideExpiry) : {};
          const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? Object.assign({}, fresh.escapeOverrides) : {};
          const legacyEscape = isLegacyEscapeOverride(escapeOverrides[k]);
          const prevNote = legacyEscape && escapePrevMeaningful(escapeOverrides[k])
            ? "旧形式の一時解除（期限後に戻る元の設定）も削除され、復元できません。"
            : (legacyEscape && escapeOverrides[k] ? "旧形式の一時解除も削除されます。" : "");
          if (!confirm(k + " のサイト別カスタム設定を削除します。" + prevNote + "よろしいですか？")) return null;
          delete m[k];
          delete modes[k];
          // Drop legacy escapes so a prev backup cannot resurrect the deleted
          // set. New-format escapes are independent and remain until expiry.
          if (legacyEscape) delete escapeOverrides[k];
          if (!overrides || overrides[k] === undefined) delete expiry2[k];
          return { siteCustomSettings: m, siteCustomModes: modes, siteOverrideExpiry: expiry2, escapeOverrides: escapeOverrides };
        });
        if (res.skipped) return;
        if (!res.ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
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
        const res = await updateStorageSerialized(["disabledSites"], (fresh) => {
          if (!confirm(k + " の電源 OFF を解除します。よろしいですか？")) return null;
          const next = Object.assign({}, normalizeDisabledSites(fresh.disabledSites));
          delete next[k];
          return { disabledSites: next };
        });
        if (res.skipped) return;
        if (!res.ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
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
      let detail = "";
      try { detail = JSON.stringify(e.details || {}); } catch (err) { detail = String(e.details || ""); }
      div.textContent = (e.t || "") + " [" + (e.type || "") + "] " + (e.host || "") + " " + detail;
      el.appendChild(div);
    });
  }

  async function refreshKeyWarnings() {
    const data = await getStorage(["adaptionApiKey", "textFilterEnabled", "classifierMode", "textFilterInvalidKey"]);
    const storedKey = String(data.adaptionApiKey || "").trim();
    // Judge by what is in the form right now, not only by what is saved:
    // typing a key must clear the empty-key warning before saving, and
    // switching the mode radio must move the model warning at once. The
    // form fields are populated from storage in init(), so falling back to
    // the stored values only matters before that.
    const keyInput = $("apiKey");
    const key = keyInput ? String(keyInput.value || "").trim() : storedKey;
    const tfToggle = $("textFilterEnabled");
    const tfOn = tfToggle ? !!tfToggle.checked : data.textFilterEnabled === true;
    const modeRadio = document.querySelector('input[name="mode"]:checked');
    const modelOn = modeRadio ? modeRadio.value === "model" : data.classifierMode === "model";
    // The invalid-key flag belongs to the saved key; a different key typed
    // into the form has not been judged yet.
    const invalidKey = data.textFilterInvalidKey === true && key === storedKey && !!key;
    // A save result stays visible until its own timeout clears it and calls
    // back here; a warning refresh must not replace it in the same tick.
    const isSaveResult = (t) => t.indexOf("保存しました") === 0 || t.indexOf("保存できませんでした") === 0;
    const tfEl = $("textFilterStatus");
    if (tfEl && !isSaveResult(tfEl.textContent || "")) {
      const current = tfEl.textContent || "";
      const isWarn = current.indexOf("無効") >= 0 || current.indexOf("空欄") >= 0;
      if (invalidKey) tfEl.textContent = "キーが無効です。Adaption API キーを確認してください。";
      else if (tfOn && !key) tfEl.textContent = "注意: Adaption API キーが空欄です。このままでは文章フィルターは動作しません。";
      else if (isWarn) tfEl.textContent = "";
    }
    const modelEl = $("modelStatus");
    if (modelEl && !isSaveResult(modelEl.textContent || "")) {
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
    syncCustomModeToggle(data.mode);
    refreshDnrError();
    refreshKeyWarnings();
    const cs = normalizeCustomSettings(data.customSettings);
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    renderOverrides();
    renderSiteCustomSettings();
    renderDisabledSites();
    renderLogs();
    } finally { try { setControlsEnabled(true); const t = $("customModeToggle"); syncCustomModeToggle(t && t.checked ? "custom" : "level"); } catch (e) {} }
  }

  function syncCustomModeToggle(modeValue) {
    const customOn = modeValue === "custom";
    const details = $("customDetails");
    if (details && customOn) details.open = true;
    const toggle = $("customModeToggle");
    if (toggle) toggle.checked = customOn;
    const sel = $("globalLevel");
    if (sel) { sel.disabled = customOn; sel.style.opacity = customOn ? "0.45" : ""; }
  }
  const customModeToggleEl = $("customModeToggle");
  if (customModeToggleEl) customModeToggleEl.addEventListener("change", async (e) => {
    const on = e.target.checked;
    let patch = { mode: on ? "custom" : "level" };
    if (on && dirtySections.has("custom")) {
      // Unsaved checkbox edits are what the user sees: turning custom on
      // must apply exactly those, not the older saved set.
      const cs = {};
      document.querySelectorAll("[data-feat]").forEach((cb) => { cs[cb.getAttribute("data-feat")] = cb.checked; });
      patch = { mode: "custom", customSettings: normalizeCustomSettings(cs) };
    } else if (on) {
      // Same seeding as the popup: with no saved custom set, start from the
      // current level's features instead of an all-off set that silently
      // drops the page to zero.
      const data = await getStorage(["customSettings", "globalLevel"]);
      const saved = data.customSettings && typeof data.customSettings === "object" &&
        CUSTOM_FEATURES.some((f) => Object.prototype.hasOwnProperty.call(data.customSettings, f));
      if (!saved) {
        const seeded = normalizeCustomSettings(S.levelFeatures ? S.levelFeatures(clampLevel(data.globalLevel, 0)) : {});
        if (seeded.imageRemove) seeded.imageFrame = false;
        patch = { mode: "custom", customSettings: seeded };
      }
    }
    const ok = await setStorageSerialized(patch);
    if (ok && patch.customSettings) {
      document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!patch.customSettings[cb.getAttribute("data-feat")]; });
    }
    if (!ok) { e.target.checked = !on; syncCustomModeToggle(on ? "level" : "custom"); setText("customStatus", "保存できませんでした"); return; }
    if (patch.customSettings) document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!patch.customSettings[cb.getAttribute("data-feat")]; });
    if (!on) {
      // Discard unsaved checkbox edits so screen and saved set agree again.
      const savedData = await getStorage(["customSettings"]);
      const cs = normalizeCustomSettings(savedData.customSettings);
      document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    }
    clearUnsaved("custom");
    syncCustomModeToggle(on ? "custom" : "level");
    setText("customStatus", on ? "カスタムモードをオンにしました" : "カスタムモードをオフにしました");
    setTimeout(() => setText("customStatus", ""), 3000);
  });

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
    const submitted = $("domains").value;
    const lines = submitted.split("\n");
    const res = await normalizeDomains(lines);
    if (!res.ok) { setText("domainStatus", "保存できませんでした。"); return; }
    const okDomains = await setStorageSerialized({ blockedDomains: res.valid });
    if (!okDomains) { setText("domainStatus", "保存できませんでした。"); return; }
    // Only reflect the normalized list back when the textarea still holds
    // what was submitted; edits made during the save stay untouched.
    const editedDuringSave = $("domains").value !== submitted;
    if (!editedDuringSave) $("domains").value = res.valid.join("\n");
    let msg = "保存しました";
    if (res.invalid.length) msg += "（無効な行を除外: " + res.invalid.join(", ") + "）";
    if (editedDuringSave) msg += "（保存中に編集した内容は未保存です）";
    setText("domainStatus", msg);
    if (editedDuringSave) markUnsaved("domains"); else clearUnsaved("domains");
    setTimeout(() => setText("domainStatus", ""), 4000);
  });

  $("clearOverridesBtn").addEventListener("click", async () => {
    const res = await updateStorageSerialized(["siteOverrides", "siteCustomSettings", "siteCustomModes", "siteOverrideExpiry", "escapeOverrides"], (fresh) => {
      if (!confirm("すべてのサイト別レベル上書きを削除します。旧形式の一時解除は、サイト別カスタム設定が無いホストでは復元できないため削除されます。よろしいですか？")) return null;
      const custom = normalizeSiteCustomSettings(fresh.siteCustomSettings);
      const modes = normalizeSiteCustomModes(fresh.siteCustomModes);
      const hasCustom = (k) => (custom && custom[k] !== undefined) || !!modes[k];
      const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? Object.assign({}, fresh.siteOverrideExpiry) : {};
      const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? Object.assign({}, fresh.escapeOverrides) : {};
      for (const k of Object.keys(expiry)) { if (!hasCustom(k)) delete expiry[k]; }
      for (const k of Object.keys(escapeOverrides)) {
        if (!hasCustom(k) && isLegacyEscapeOverride(escapeOverrides[k])) delete escapeOverrides[k];
      }
      return { siteOverrides: {}, siteOverrideExpiry: expiry, escapeOverrides: escapeOverrides };
    });
    if (res.skipped) return;
    if (!res.ok) { setText("domainStatus", "保存できませんでした。"); return; }
    renderOverrides();
  });
  const clearSiteCustomBtn = $("clearSiteCustomBtn");
  if (clearSiteCustomBtn) clearSiteCustomBtn.addEventListener("click", async () => {
    const res = await updateStorageSerialized(["siteOverrides", "siteOverrideExpiry", "escapeOverrides"], (fresh) => {
      if (!confirm("すべてのサイト別カスタム設定を削除します。旧形式の一時解除（期限後に戻る元の設定を含む）もすべて削除され、復元できません。サイト別レベル上書きが無いホストの期限も削除されます。よろしいですか？")) return null;
      const overrides = normalizeOverrides(fresh.siteOverrides);
      const expiry = (fresh.siteOverrideExpiry && typeof fresh.siteOverrideExpiry === "object") ? Object.assign({}, fresh.siteOverrideExpiry) : {};
      const escapeOverrides = (fresh.escapeOverrides && typeof fresh.escapeOverrides === "object") ? Object.assign({}, fresh.escapeOverrides) : {};
      for (const k of Object.keys(expiry)) { if (!overrides || overrides[k] === undefined) delete expiry[k]; }
      // Legacy prev backups would restore the deleted custom set; new-format
      // escapes are independent and remain until their own expiry.
      for (const k of Object.keys(escapeOverrides)) {
        if (isLegacyEscapeOverride(escapeOverrides[k])) delete escapeOverrides[k];
      }
      return { siteCustomSettings: {}, siteCustomModes: {}, siteOverrideExpiry: expiry, escapeOverrides: escapeOverrides };
    });
    if (res.skipped) return;
    if (!res.ok) { setText("domainStatus", "保存できませんでした。"); return; }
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
    const boxes = Array.from(document.querySelectorAll("[data-feat]"));
    const submitted = {};
    boxes.forEach((cb) => { submitted[cb.getAttribute("data-feat")] = cb.checked; });
    const cs = Object.assign({}, submitted);
    // imageRemove and imageFrame are exclusive; imageRemove wins.
    if (cs.imageRemove && cs.imageFrame) cs.imageFrame = false;
    const normalized = normalizeCustomSettings(cs);
    const ok = await setStorageSerialized({ customSettings: normalized, mode: "custom" });
    if (!ok) { setText("customStatus", "保存できませんでした"); return; }
    // Reflect the normalized set back only when nothing was toggled during
    // the save; otherwise the newer edits stay and remain unsaved.
    const editedDuringSave = boxes.some((cb) => cb.checked !== !!submitted[cb.getAttribute("data-feat")]);
    if (!editedDuringSave) boxes.forEach((cb) => { cb.checked = !!normalized[cb.getAttribute("data-feat")]; });
    syncCustomModeToggle("custom");
    setText("customStatus", editedDuringSave
      ? "保存しました（カスタムモードを有効にしました。保存中に編集した変更は未保存です）"
      : "保存しました（カスタムモードを有効にしました）");
    if (editedDuringSave) markUnsaved("custom"); else clearUnsaved("custom");
    setTimeout(() => setText("customStatus", ""), 3000);
  });
  $("disableCustom").addEventListener("click", async () => {
    const ok = await setStorageSerialized({ mode: "level" });
    if (!ok) { setText("customStatus", "保存できませんでした"); return; }
    const savedData = await getStorage(["customSettings"]);
    const cs = normalizeCustomSettings(savedData.customSettings);
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    syncCustomModeToggle("level");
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
    document.querySelectorAll('input[name="mode"]').forEach((r) => {
      r.addEventListener("change", () => { try { refreshKeyWarnings(); } catch (e) {} });
    });
    const tfToggle = $("textFilterEnabled");
    if (tfToggle) tfToggle.addEventListener("change", () => { try { refreshKeyWarnings(); } catch (e) {} });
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
        getStorage(["enabled", "globalLevel", "mode", "classifierMode", "siteBlockerEnabled"]).then((d) => { updateCurrentState(d); syncCustomModeToggle(d.mode); if (d.globalLevel !== undefined) $("globalLevel").value = String(clampLevel(d.globalLevel, 0)); });
      }
      if (changes.siteOverrides || changes.siteOverrideExpiry || changes.escapeOverrides) renderOverrides();
      if (changes.disabledSites) renderDisabledSites();
      if (changes.dnrError) refreshDnrError();
      if (changes.siteCustomSettings || changes.siteOverrideExpiry || changes.siteCustomModes || changes.escapeOverrides) renderSiteCustomSettings();
      if (changes.customSettings && !dirtySections.has("custom")) {
        const cs = normalizeCustomSettings(changes.customSettings.newValue);
        document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
      }
      if (changes.adaptionApiKey || changes.textFilterInvalidKey || changes.textFilterEnabled || changes.classifierMode) refreshKeyWarnings();
    });
  } catch (e) {}

  init();
})();
