// options.js
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const S = self.DBShared || {};
  const clampLevel = (v, fb) => (S.clampLevel ? S.clampLevel(v, fb) : fb);
  const normalizeHost = (h) => (S.normalizeHost ? S.normalizeHost(h) : String(h || "").toLowerCase());
  const normalizeOverrides = (m) => (S.normalizeOverrides ? S.normalizeOverrides(m) : (m || {}));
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

  async function renderOverrides() {
    const data = await getStorage(["siteOverrides"]);
    const overrides = normalizeOverrides(data.siteOverrides);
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
        const fresh = await getStorage(["siteOverrides"]);
        const ov = normalizeOverrides(fresh.siteOverrides);
        delete ov[k];
        await setStorage({ siteOverrides: ov });
        renderOverrides();
      });
      div.appendChild(span);
      div.appendChild(btn);
      list.appendChild(div);
    });
  }

  async function renderSiteCustomSettings() {
    const data = await getStorage(["siteCustomSettings"]);
    const map = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(data.siteCustomSettings) : (data.siteCustomSettings || {});
    const list = $("siteCustomList");
    if (!list) return;
    list.innerHTML = "";
    const keys = Object.keys(map).sort();
    if (!keys.length) { list.textContent = "（サイト別カスタム設定はありません）"; return; }
    keys.forEach((k) => {
      const div = document.createElement("div");
      const span = document.createElement("span");
      span.textContent = k + " → " + JSON.stringify(map[k]);
      const btn = document.createElement("button");
      btn.textContent = "削除";
      btn.addEventListener("click", async () => {
        const fresh = await getStorage(["siteCustomSettings"]);
        const m = normalizeSiteCustomSettings ? normalizeSiteCustomSettings(fresh.siteCustomSettings) : (fresh.siteCustomSettings || {});
        delete m[k];
        await setStorage({ siteCustomSettings: m });
        renderSiteCustomSettings();
      });
      div.appendChild(span);
      div.appendChild(btn);
      list.appendChild(div);
    });
  }

  async function init() {
    const data = await getStorage(["enabled","globalLevel","blockedDomains","classifierMode","adaptionApiKey","adaptionModel","adaptionStackId","customSettings","mode","textFilterEnabled","textFilterPreset"]);
    $("enabled").checked = data.enabled !== false;
    $("globalLevel").value = String(clampLevel(data.globalLevel, 0));
    const domains = data.blockedDomains || [];
    $("domains").value = domains.join("\n");
    const mode = data.classifierMode || "rule";
    document.querySelectorAll('input[name="mode"]').forEach((r) => { r.checked = (r.value === mode); });
    $("apiKey").value = data.adaptionApiKey || "";
    $("model").value = data.adaptionModel || "";
    $("stackId").value = data.adaptionStackId || "";
    $("textFilterEnabled").checked = data.textFilterEnabled !== false;
    const cs = normalizeCustomSettings(data.customSettings);
    document.querySelectorAll("[data-feat]").forEach((cb) => { cb.checked = !!cs[cb.getAttribute("data-feat")]; });
    renderOverrides();
    renderSiteCustomSettings();
  }

  // global level / enabled save on change
  $("globalLevel").addEventListener("change", async (e) => {
    const ok = await setStorage({ globalLevel: clampLevel(parseInt(e.target.value, 10), 1) });
    if (!ok) $("domainStatus").textContent = "保存できませんでした。";
  });
  $("enabled").addEventListener("change", async (e) => {
    const ok = await setStorage({ enabled: e.target.checked });
    if (!ok) $("domainStatus").textContent = "保存できませんでした。";
  });

  $("saveDomains").addEventListener("click", async () => {
    const lines = $("domains").value.split("\n");
    const res = await normalizeDomains(lines);
    if (!res.ok) { $("domainStatus").textContent = "保存できませんでした。"; return; }
    await setStorage({ blockedDomains: res.valid });
    $("domains").value = res.valid.join("\n");
    let msg = "保存しました";
    if (res.invalid.length) msg += "（無効な行を除外: " + res.invalid.join(", ") + "）";
    $("domainStatus").textContent = msg;
    setTimeout(() => { $("domainStatus").textContent = ""; }, 4000);
  });

  $("clearOverridesBtn").addEventListener("click", async () => {
    await setStorage({ siteOverrides: {} });
    renderOverrides();
  });
  const clearSiteCustomBtn = $("clearSiteCustomBtn");
  if (clearSiteCustomBtn) clearSiteCustomBtn.addEventListener("click", async () => {
    await setStorage({ siteCustomSettings: {} });
    renderSiteCustomSettings();
  });

  $("saveCustom").addEventListener("click", async () => {
    const cs = {};
    document.querySelectorAll("[data-feat]").forEach((cb) => { cs[cb.getAttribute("data-feat")] = cb.checked; });
    const ok = await setStorage({ customSettings: normalizeCustomSettings(cs), mode: "custom" });
    $("customStatus").textContent = ok ? "保存しました（カスタムモードを有効にしました）" : "保存できませんでした";
    setTimeout(() => { $("customStatus").textContent = ""; }, 3000);
  });
  $("disableCustom").addEventListener("click", async () => {
    const ok = await setStorage({ mode: "level" });
    $("customStatus").textContent = ok ? "カスタムモードをオフにしました" : "保存できませんでした";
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
      model: modelId,
      adaptionStackId: stackId,
      stackId: stackId,
    });
    $("modelStatus").textContent = ok ? "保存しました" : "保存できませんでした";
    setTimeout(() => { $("modelStatus").textContent = ""; }, 3000);
  });

  $("saveTextFilter").addEventListener("click", async () => {
    const ok = await setStorage({
      textFilterEnabled: $("textFilterEnabled").checked,
      adaptionApiKey: $("apiKey").value.trim(),
    });
    $("textFilterStatus").textContent = ok ? "保存しました" : "保存できませんでした";
    setTimeout(() => { $("textFilterStatus").textContent = ""; }, 3000);
  });
  $("clearTextFilterCache").addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "clearTextFilterCache" }, (res) => {
      $("textFilterStatus").textContent = res && res.ok ? "キャッシュを消去しました" : "消去できませんでした";
      setTimeout(() => { $("textFilterStatus").textContent = ""; }, 3000);
    });
  });

  init();
})();
