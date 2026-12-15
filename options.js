// options.js
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);

  function getStorage(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, (r) => resolve(r || {})));
  }

  // Domain normalization lives in shared.js / background.js only. This avoids
  // two copies that can drift apart. A failed round trip returns ok:false, and
  // the caller must not save: an empty list would erase every stored domain.
  function normalizeDomains(lines) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "normalizeDomains", domains: lines }, (res) => {
          if (chrome.runtime.lastError || !res || !res.ok) {
            resolve({ ok: false, valid: [], invalid: [] });
            return;
          }
          resolve({ ok: true, valid: res.domains || [], invalid: res.invalid || [] });
        });
      } catch (e) {
        resolve({ ok: false, valid: [], invalid: [] });
      }
    });
  }

  async function init() {
    const data = await getStorage(["blockedDomains", "classifierMode", "adaptionApiKey", "adaptionModel", "adaptionStackId"]);
    const domains = data.blockedDomains || [];
    $("domains").value = domains.join("\n");
    const mode = data.classifierMode || "rule";
    const radios = document.querySelectorAll('input[name="mode"]');
    radios.forEach((r) => { r.checked = (r.value === mode); });
    const keyInput = $("apiKey");
    if (keyInput) keyInput.value = data.adaptionApiKey || "";
    const modelInput = $("model");
    if (modelInput) modelInput.value = data.adaptionModel || "";
    const stackInput = $("stackId");
    if (stackInput) stackInput.value = data.adaptionStackId || "";
    const note = document.getElementById("modelNote");
    if (note) note.textContent = "モデル判定は Adaption API を使います。失敗時はルール判定にフォールバックします。";
  }

  $("save").addEventListener("click", async () => {
    const lines = $("domains").value.split("\n");
    const res = await normalizeDomains(lines);
    if (!res.ok) {
      $("status").textContent = "保存できませんでした。もう一度お試しください（ドメイン一覧は変更していません）。";
      return;
    }
    const valid = res.valid;
    const invalid = res.invalid;

    const modeEl = document.querySelector('input[name="mode"]:checked');
    const mode = modeEl ? modeEl.value : "rule";
    const keyInput = $("apiKey");
    const apiKey = keyInput ? keyInput.value.trim() : "";
    const modelInput = $("model");
    const modelId = modelInput ? modelInput.value.trim() : "";
    const stackInput = $("stackId");
    const stackId = stackInput ? stackInput.value.trim() : "";

    await new Promise((resolve) => chrome.storage.local.set({
      blockedDomains: valid,
      classifierMode: mode,
      adaptionApiKey: apiKey,
      adaptionModel: modelId,
      model: modelId,
      adaptionStackId: stackId,
      stackId: stackId,
    }, () => resolve()));

    $("domains").value = valid.join("\n");
    let msg = "保存しました";
    if (invalid.length) msg += "（無効な行を除外: " + invalid.join(", ") + "）";
    $("status").textContent = msg;
    setTimeout(() => { $("status").textContent = ""; }, 4000);
  });

  init();
})();
