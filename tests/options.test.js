"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function element() {
  const listeners = {};
  return {
    children: [],
    style: {},
    textContent: "",
    set innerHTML(value) { assert.equal(value, ""); this.children = []; },
    appendChild(child) { this.children.push(child); },
    addEventListener(type, listener) { listeners[type] = listener; },
    setAttribute() {},
    getAttribute() { return null; },
    click() { return listeners.click(); },
  };
}

async function loadOptions(state) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    createElement: element,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const sandbox = {
    document,
    confirm: () => true,
    setTimeout,
    chrome: {
      runtime: {},
      storage: {
        local: {
          get(keys, cb) {
            cb(structuredClone(Object.fromEntries(keys.map((key) => [key, state[key]]))));
          },
          set(patch, cb) {
            Object.assign(state, JSON.parse(JSON.stringify(patch)));
            cb();
          },
        },
        onChanged: { addListener() {} },
      },
    },
  };
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  for (const file of ["shared.js", "options.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
  }
  await new Promise(setImmediate);
  return { document, resolveEffective: sandbox.DBShared.resolveEffective };
}

test("deleting one site custom setting also clears its mode and restores the global level", async () => {
  const host = "a.example.com";
  const escape = { maxLevel: 2, expiresAt: Date.now() + 60000 };
  const state = {
    globalLevel: 3,
    siteCustomSettings: { [host]: { mono: true }, "b.example.com": { favicon: true } },
    siteCustomModes: { [host]: true, "b.example.com": true },
    escapeOverrides: { [host]: escape },
  };
  const { document, resolveEffective } = await loadOptions(state);
  assert.equal(resolveEffective(state, host).path, "siteCustom");

  await document.getElementById("siteCustomList").children[0].children[1].click();

  assert.equal(state.siteCustomSettings[host], undefined);
  assert.deepEqual(state.siteCustomModes, { "b.example.com": true });
  assert.deepEqual(state.escapeOverrides, { [host]: escape });
  const result = resolveEffective(state, host);
  assert.equal(result.path, "level");
  assert.equal(result.level, 2);
});

test("an orphaned site custom mode can be deleted and clearing all removes both maps", async () => {
  const host = "a.example.com";
  const state = {
    globalLevel: 2,
    siteOverrides: { "b.example.com": 1 },
    siteCustomSettings: { "b.example.com": { favicon: true } },
    siteCustomModes: { [host]: true, "b.example.com": true },
  };
  const { document, resolveEffective } = await loadOptions(state);
  const list = document.getElementById("siteCustomList");
  assert.ok(list.children[0].children[0].textContent.includes(host));

  await list.children[0].children[1].click();
  assert.equal(resolveEffective(state, host).level, 2);

  await document.getElementById("clearSiteCustomBtn").click();
  assert.deepEqual(state.siteCustomSettings, {});
  assert.deepEqual(state.siteCustomModes, {});
  assert.deepEqual(state.siteOverrides, { "b.example.com": 1 });
  assert.equal(resolveEffective(state, "b.example.com").path, "override");
});

test("custom mode summary follows the saved mode while the extension is globally off", async () => {
  const state = {
    enabled: false,
    mode: "custom",
    customSettings: { mono: true },
    globalLevel: 1,
    siteBlockerEnabled: true,
  };
  const { document } = await loadOptions(state);
  assert.equal(document.getElementById("customModeState").textContent, "有効");
  assert.equal(document.getElementById("customModeToggle").checked, true);
  assert.match(document.getElementById("currentState").textContent, /現在: 無効 \/ モード: カスタム/);
});

test("releasing a legacy escape also cleans its level override and expiry", async () => {
  const host = "a.example.com";
  const expiresAt = Date.now() + 60000;
  const state = {
    globalLevel: 1,
    siteOverrides: { [host]: 2 },
    siteOverrideExpiry: { [host]: expiresAt },
    escapeOverrides: { [host]: { expiresAt } },
  };
  const { document, resolveEffective } = await loadOptions(state);
  const list = document.getElementById("overrideList");
  const release = list.children.find((row) => row.children[1].textContent === "解除" && row.children[0].textContent.startsWith(host));
  assert.ok(release);
  await release.children[1].click();

  assert.equal(state.escapeOverrides[host], undefined);
  assert.equal(state.siteOverrides[host], undefined);
  assert.equal(state.siteOverrideExpiry[host], undefined);
  const result = resolveEffective(state, host);
  assert.equal(result.path, "level");
  assert.equal(result.level, 1);
});
