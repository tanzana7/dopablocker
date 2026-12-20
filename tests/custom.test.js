// Custom-mode verification: every feature alone (global + site), feature
// swaps, level round trips, and no residue after turning everything off.
// Runs the real shared.js + classifier.js + content.js in a minimal DOM.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const dir = path.join(__dirname, "..");

let uid = 0;
class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase(); this.nodeType = 1; this.children = [];
    this.parentNode = null; this.attributes = {}; this._classes = new Set();
    this.style = {}; this.dataset = {}; this._text = ""; this.id = "";
    this.muted = false; this.paused = true; this.autoplay = false; this._uid = ++uid;
    this.shadowRoot = null;
    const self = this;
    this.classList = {
      add: (...c) => c.forEach((x) => self._classes.add(x)),
      remove: (...c) => c.forEach((x) => self._classes.delete(x)),
      contains: (c) => self._classes.has(c),
      toggle: (c, force) => { const on = force === undefined ? !self._classes.has(c) : !!force; if (on) self._classes.add(c); else self._classes.delete(c); return on; },
    };
  }
  get className() { return [...this._classes].join(" "); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    if (n._isRoot === true) return true;
    return !!(n.host && n.host.isConnected);
  }
  get firstChild() { return this.children[0] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this._text = String(v); this.children = []; }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "id") this.id = String(v);
    if (k === "class") this.className = v;
    if (k === "style") {
      this.style = {};
      String(v).split(";").forEach((d) => { const i = d.indexOf(":"); if (i > 0) this.style[d.slice(0, i).trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = d.slice(i + 1).trim(); });
    }
  }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  hasAttribute(k) { return k in this.attributes; }
  removeAttribute(k) { delete this.attributes[k]; if (k === "id") this.id = ""; if (k === "style") this.style = {}; }
  appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) { if (c.parentNode) c.remove(); c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
  remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); this.parentNode = null; } }
  removeChild(c) { c.remove(); return c; }
  contains(o) { let n = o; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  cloneNode(deep) { const c = new El(this.tagName); c.attributes = { ...this.attributes }; c.id = this.id; c._classes = new Set(this._classes); c._text = this._text; if (deep) this.children.forEach((ch) => c.appendChild(ch.cloneNode(true))); return c; }
  getBoundingClientRect() { return { width: 200, height: 100, top: 0, left: 0, right: 200, bottom: 100 }; }
  getRootNode() { let n = this; while (n.parentNode) n = n.parentNode; return n; }
  attachShadow() {
    const sr = new ShadowRoot(this);
    this.shadowRoot = sr;
    return sr;
  }
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  addEventListener() {}
  removeEventListener() {}
  matches(sel) { return sel.split(",").some((s) => matchSimple(this, s.trim())); }
  querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) { let n = this; while (n && n.nodeType === 1) { if (n.matches(sel)) return n; n = n.parentNode; } return null; }
}
class ShadowRoot extends El {
  constructor(host) {
    super("shadow-root");
    // Real ShadowRoot is a separate tree: its host is not parentNode and
    // host.contains(shadowChild) is false.
    this.nodeType = 11; this.host = host; this.parentNode = null; this._isRoot = false;
  }
}
function matchSimple(el, s) {
  if (!s) return false;
  if (s === "*") return true;
  const parts = s.match(/[^\s[]+(\[[^\]]*\])*/g) || [s];
  if (parts.length > 1) {
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let n = el.parentNode; const need = parts.slice(0, -1).join(" ");
    while (n && n.nodeType === 1) { if (matchSimple(n, need)) return true; n = n.parentNode; }
    return false;
  }
  let rest = s;
  const tagM = rest.match(/^[a-zA-Z][\w-]*/);
  if (tagM) { if (el.tagName !== tagM[0].toUpperCase()) return false; rest = rest.slice(tagM[0].length); }
  while (rest) {
    let m;
    if ((m = rest.match(/^\.([\w-]+)/))) { if (!el._classes.has(m[1])) return false; }
    else if ((m = rest.match(/^#([\w-]+)/))) { if (el.id !== m[1]) return false; }
    else if ((m = rest.match(/^\[([\w-]+)([*~^$|]?=)"([^"]*)"( i)?\]/))) {
      const v = el.getAttribute(m[1]); if (v === null) return false;
      const val = m[4] ? v.toLowerCase() : v, want = m[4] ? m[3].toLowerCase() : m[3];
      if (m[2] === "=" && val !== want) return false;
      if (m[2] === "*=" && !val.includes(want)) return false;
      if (m[2] === "~=" && !val.split(/\s+/).includes(want)) return false;
    } else if ((m = rest.match(/^\[([\w-]+)\]/))) { if (!el.hasAttribute(m[1])) return false; }
    else return false;
    rest = rest.slice(m[0].length);
  }
  return true;
}

const BASE = { enabled: true, globalLevel: 0, mode: "level", customSettings: {}, siteOverrides: {}, siteCustomModes: {}, siteCustomSettings: {}, disabledSites: {}, powerDefaultOnV2: true, classifierMode: "rule" };

function makeWorld(store, setup) {
  const html = new El("html"); html._isRoot = true;
  const head = new El("head"), body = new El("body");
  html.appendChild(head); html.appendChild(body);
  const title = new El("title"); title._text = "Example"; head.appendChild(title);
  const fav = new El("link"); fav.setAttribute("rel", "icon"); fav.setAttribute("href", "https://example.com/favicon.ico"); head.appendChild(fav);
  const img = new El("img"); img.setAttribute("src", "https://example.com/a.png"); img.setAttribute("alt", "cat"); body.appendChild(img);
  const vid = new El("video"); vid.setAttribute("src", "v.mp4"); vid.autoplay = true; body.appendChild(vid);
  const aud = new El("audio"); aud.setAttribute("src", "a.mp3"); body.appendChild(aud);
  const canvas = new El("canvas"); body.appendChild(canvas);
  const svg = new El("svg"); body.appendChild(svg);
  const shorts = new El("a"); shorts.setAttribute("href", "/shorts/abc"); shorts._text = "short"; body.appendChild(shorts);

  if (typeof setup === "function") setup({ html, head, body, title, El });

  const listeners = { storage: [], message: [], doc: {}, win: {} };
  const document = {
    documentElement: html, head, body, title: "Example", readyState: "complete", activeElement: body,
    createElement: (t) => new El(t),
    getElementById: (id) => html.querySelectorAll("#" + id)[0] || null,
    querySelector: (s) => html.querySelector(s), querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener: (t, fn) => { (listeners.doc[t] = listeners.doc[t] || []).push(fn); },
  };
  const chrome = {
    runtime: { id: "test", lastError: null, onMessage: { addListener: (fn) => listeners.message.push(fn) },
      sendMessage: (m, cb) => { if (cb) cb({ ok: true }); }, getURL: (p) => "chrome-extension://x/" + p },
    storage: {
      local: {
        get: (keys, cb) => { const out = {}; (Array.isArray(keys) ? keys : Object.keys(keys || {})).forEach((k) => { if (k in store) out[k] = JSON.parse(JSON.stringify(store[k])); }); setTimeout(() => cb(out), 0); },
        set: (obj, cb) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); if (cb) setTimeout(cb, 0); },
        remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); if (cb) cb(); },
      },
      session: { get: (k, cb) => cb({}), set: (o, cb) => cb && cb(), remove: (k, cb) => cb && cb() },
      onChanged: { addListener: (fn) => listeners.storage.push(fn) },
    },
  };
  const ctx = { console, setTimeout, clearTimeout, setInterval, clearInterval, URL,
    MutationObserver: class { observe() {} disconnect() {} },
    location: { hostname: "example.com", href: "https://example.com/", origin: "https://example.com" },
    history: { pushState() {}, replaceState() {} }, navigator: { userAgent: "test" },
    document, chrome, CSS: { supports: () => true },
    scrollY: 0, innerHeight: 800,
    scrollTo(x, y) { ctx.scrollY = y; },
    addEventListener: (t, fn) => { (listeners.win[t] = listeners.win[t] || []).push(fn); },
    Element: El,
  };
  ctx.window = ctx; ctx.self = ctx; ctx.top = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ["shared.js", "classifier.js", "content.js"]) {
    vm.runInContext(fs.readFileSync(path.join(dir, f), "utf8"), ctx, { filename: f });
  }
  const tick = (ms) => new Promise((r) => setTimeout(r, ms || 60));
  async function setStore(patch) {
    const changes = {};
    for (const k of Object.keys(patch)) { changes[k] = { oldValue: store[k], newValue: patch[k] }; store[k] = patch[k]; }
    for (const fn of listeners.storage) fn(changes, "local");
    await tick(140);
  }
  function clickShorts() {
    let prevented = false;
    const ev = { target: shorts, preventDefault: () => { prevented = true; }, stopPropagation() {} };
    for (const fn of (listeners.doc.click || [])) fn(ev);
    return prevented;
  }
  function dispatchScroll(y) {
    ctx.scrollY = y;
    for (const fn of (listeners.win.scroll || [])) fn({});
    return ctx.scrollY;
  }
  function sendMessage(msg) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      let ret;
      try { ret = listeners.message[0](msg, {}, finish); } catch (e) {}
      // Chrome closes the message port when the listener returns unless it
      // returned true. A later sendResponse from a promise must be ignored.
      if (ret !== true) {
        if (!done) { done = true; resolve(null); }
        return;
      }
      if (!done) setTimeout(() => finish(null), 250);
    });
  }
  function teardown() { try { ctx.__dbContentInstance.teardown(); } catch (e) {} }
  return { ctx, store, html, head, body, img, vid, aud, canvas, svg, shorts, tick, setStore, clickShorts, dispatchScroll, sendMessage, teardown };
}

function snap(w) {
  return {
    monoOverlay: !!w.html.querySelector(".db-mono-overlay"),
    dbMono: w.html.classList.contains("db-mono"), dbMax: w.html.classList.contains("db-max"),
    dbNoAnim: w.html.classList.contains("db-no-anim"),
    dbHideShorts: w.html.classList.contains("db-hide-shorts"),
    faviconBlank: w.head.querySelectorAll('link[rel*="icon"]').every((l) => (l.getAttribute("href") || "").startsWith("data:")),
    faviconOrig: w.head.querySelectorAll('link[rel*="icon"]').some((l) => (l.getAttribute("href") || "").includes("favicon.ico")),
    placeholders: w.body.querySelectorAll(".db-placeholder").length,
    imgHidden: w.img.style.display === "none",
    vidMuted: w.vid.muted, vidHidden: w.vid.style.display === "none",
    audMuted: w.aud.muted, canvasHidden: w.canvas.style.display === "none",
    webgl: w.html.getAttribute("data-dopamine-webgl"), level: w.html.getAttribute("data-dopamine-level"),
    shortsPrevented: w.clickShorts(),
  };
}
const CLEAN = { monoOverlay: false, dbMono: false, dbMax: false, dbNoAnim: false, dbHideShorts: false,
  faviconBlank: false, faviconOrig: true, placeholders: 0, imgHidden: false, vidMuted: false, vidHidden: false,
  audMuted: false, canvasHidden: false, webgl: "0", level: "0", shortsPrevented: false };

// feature -> [expected synthetic level, snapshot checks while ON]
const CASES = {
  mono: [1, { monoOverlay: true, dbMono: true }],
  favicon: [1, { faviconBlank: true, faviconOrig: false }],
  animStop: [1, { dbNoAnim: true }],
  imageFrame: [2, { placeholders: 1, imgHidden: true }],
  imageRemove: [3, { dbMax: true, imgHidden: true }],
  mediaMute: [2, { vidMuted: true, audMuted: true }],
  shortsBlock: [1, { shortsPrevented: true }],
  videoCanvasBlock: [3, { placeholders: 2, vidHidden: true, canvasHidden: true, vidMuted: true }],
  webglDisable: [3, { webgl: "1" }],
  scrollStop: [1, {}],
  shortsHide: [1, { dbHideShorts: true }],
};

test("shared: custom features resolve, level paths never enable custom-only ones", () => {
  const ctx = { console }; ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(dir, "shared.js"), "utf8"), ctx);
  const S = ctx.DBShared;
  assert.deepEqual([...S.CUSTOM_FEATURES].sort(), Object.keys(CASES).sort());
  for (const f of Object.keys(CASES)) {
    const eff = S.resolveEffective({ enabled: true, mode: "custom", customSettings: { [f]: true } }, "example.com");
    assert.equal(eff.path, "custom", f);
    assert.equal(eff.features[f], true, f);
    assert.equal(eff.level, CASES[f][0], f + " synthetic level");
    // site custom (partial) merges over global custom
    const site = S.resolveEffective({ enabled: true, mode: "custom", customSettings: { mono: true },
      siteCustomModes: { "example.com": true }, siteCustomSettings: { "example.com": { [f]: true } } }, "example.com");
    assert.equal(site.path, "siteCustom", f);
    assert.equal(site.features[f], true, f + " site");
    assert.equal(site.features.mono, true, f + " site merges global");
  }
  for (const f of ["favicon", "scrollStop", "shortsHide"]) {
    assert.equal(S.levelFeatures(3)[f], false, f + " stays off at MAX");
  }
  // saved set round-trips through normalize (save/restore shape)
  const all = {}; for (const f of S.CUSTOM_FEATURES) all[f] = true;
  // imageFrame/imageRemove are exclusive: imageRemove wins in normalize.
  assert.deepEqual(S.normalizeCustomSettings(JSON.parse(JSON.stringify(all))), { ...all, imageFrame: false });
  assert.deepEqual(S.normalizeCustomSettings({}), Object.fromEntries(S.CUSTOM_FEATURES.map((f) => [f, false])));
});

test("popup/options expose exactly the custom feature set", () => {
  const popup = fs.readFileSync(path.join(dir, "popup.html"), "utf8");
  const options = fs.readFileSync(path.join(dir, "options.html"), "utf8");
  const feats = Object.keys(CASES).sort();
  const pick = (html, attr) => [...html.matchAll(new RegExp(attr + '="([a-zA-Z]+)"', "g"))].map((m) => m[1]).sort();
  assert.deepEqual(pick(popup, "data-feat"), feats);
  assert.deepEqual(pick(popup, "data-site-feat"), feats);
  assert.deepEqual(pick(options, "data-feat"), feats);
  // bar greys out in custom mode (global and site)
  const popupJs = fs.readFileSync(path.join(dir, "popup.js"), "utf8");
  assert.match(popupJs, /levelTrack\.classList\.toggle\("is-disabled", levelOff \|\| customOn\)/);
  assert.match(popupJs, /overrideTrack\.classList\.toggle\("is-disabled", overrideOff \|\| siteCustomMode\)/);
  assert.match(popup, /\.track\.is-disabled \{ opacity: 0\.4/);
});

for (const [feature, [level, checks]] of Object.entries(CASES)) {
  test("global custom only: " + feature + " works and leaves no residue", async () => {
    const store = JSON.parse(JSON.stringify(BASE));
    store.mode = "custom"; store.customSettings = { [feature]: true };
    const w = makeWorld(store);
    try {
      await w.tick(180);
      const on = snap(w);
      assert.equal(on.level, String(level), "level attribute");
      for (const [k, v] of Object.entries(checks)) assert.equal(on[k], v, k);
      await w.setStore({ customSettings: {} });
      assert.deepEqual(snap(w), CLEAN);
    } finally { w.teardown(); }
  });
}

test("site custom works and turning it off restores the global level", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.siteCustomModes = { "example.com": true };

  store.siteCustomSettings = { "example.com": { mono: true, imageFrame: true, shortsHide: true } };
  const w = makeWorld(store);
  try {
    await w.tick(180);
    const on = snap(w);
    assert.equal(on.monoOverlay, true);
    assert.equal(on.placeholders, 1);

    assert.equal(on.dbHideShorts, true);
    await w.setStore({ siteCustomModes: {} });
    assert.deepEqual(snap(w), CLEAN);
  } finally { w.teardown(); }
});

test("feature swaps at the same synthetic level leave no residue", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.mode = "custom"; store.customSettings = { imageFrame: true };
  const w = makeWorld(store);
  try {
    await w.tick(180);
    assert.equal(snap(w).placeholders, 1);
    await w.setStore({ customSettings: { mediaMute: true } });
    let s = snap(w);
    assert.equal(s.placeholders, 0); assert.equal(s.imgHidden, false); assert.equal(s.vidMuted, true);
    await w.setStore({ customSettings: { imageRemove: true } });
    s = snap(w);
    assert.equal(s.dbMax, true); assert.equal(s.vidMuted, false);
    await w.setStore({ customSettings: { videoCanvasBlock: true } });
    s = snap(w);
    assert.equal(s.dbMax, false); assert.equal(s.imgHidden, false); assert.equal(s.placeholders, 2);
    await w.setStore({ customSettings: {} });
    assert.deepEqual(snap(w), CLEAN);
  } finally { w.teardown(); }
});

test("level MAX -> custom mono -> level 0 -> level 2 -> level 0 round trip", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.globalLevel = 3;
  const w = makeWorld(store);
  try {
    await w.tick(220);
    let s = snap(w);
    assert.equal(s.dbMax, true); assert.equal(s.webgl, "1"); assert.equal(s.shortsPrevented, true);
    await w.setStore({ mode: "custom", customSettings: { mono: true } });
    s = snap(w);
    assert.equal(s.monoOverlay, true); assert.equal(s.dbMax, false);
    assert.equal(s.imgHidden, false); assert.equal(s.vidHidden, false); assert.equal(s.placeholders, 0);
    await w.setStore({ mode: "level", globalLevel: 0 });
    assert.deepEqual(snap(w), CLEAN);
    await w.setStore({ globalLevel: 2 });
    s = snap(w);
    assert.equal(s.placeholders, 1); assert.equal(s.vidMuted, true);
    await w.setStore({ globalLevel: 0 });
    assert.deepEqual(snap(w), CLEAN);
  } finally { w.teardown(); }
});

test("scrollStop caps scrolling two screens past switch-on, off removes the cap", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.mode = "custom"; store.customSettings = { scrollStop: true };
  const w = makeWorld(store);
  try {
    await w.tick(180);
    assert.equal(w.dispatchScroll(1000), 1000); // within cap (0 + 800*2)
    assert.equal(w.dispatchScroll(5000), 1600); // pulled back to cap
    assert.ok(w.html.querySelector("#db-scroll-stop-toast"));
    await w.setStore({ customSettings: {} });
    assert.equal(w.dispatchScroll(5000), 5000);
  } finally { w.teardown(); }
});

test("shared: exclusivity, host collision merge, proto safety, migration key cleanup", () => {
  const ctx = { console }; ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(dir, "shared.js"), "utf8"), ctx);
  const S = ctx.DBShared;
  // normalize: imageRemove wins; merge: explicit site imageFrame wins
  assert.equal(S.normalizeCustomSettings({ imageFrame: true, imageRemove: true }).imageFrame, false);
  const merged = S.mergeCustomSettings({ imageRemove: true }, { imageFrame: true });
  assert.equal(merged.imageFrame, true); assert.equal(merged.imageRemove, false);
  // www / bare host partial sets merge instead of replacing
  const site = S.normalizeSiteCustomSettings({ "www.example.com": { mono: true }, "example.com": { shortsHide: true } });
  assert.deepEqual(site["example.com"], { mono: true, shortsHide: true });
  // __proto__ host does not pollute / vanish into prototype
  const weird = S.normalizeSiteCustomSettings(JSON.parse('{"__proto__":{"mono":true}}'));
  assert.equal({}.mono, undefined);
  assert.equal(weird["__proto__"].mono, true);
  // migration removes the un-normalised original key and marks restored
  const mig = S.migrateLegacyEscapes({
    escapeOverrides: { "www.example.com": { expiresAt: Date.now() + 60000, prev: { has: true, mode: true, settings: { mono: true } } } },
    siteCustomModes: {}, siteCustomSettings: {}, siteOverrides: {}, siteOverrideExpiry: {},
  }, Date.now());
  assert.equal(mig.changed, true);
  assert.equal(mig.patch.escapeOverrides["www.example.com"], undefined);
  assert.equal(mig.patch.escapeOverrides["example.com"].restored, true);
  assert.equal(mig.patch.siteCustomModes["example.com"], true);
});

test("content CSS covers animStop and shorts selectors", () => {
  const content = fs.readFileSync(path.join(dir, "content.js"), "utf8");
  assert.match(content, /html\.db-no-anim \*, html\.db-no-anim \*::before/);
  assert.match(content, /ytd-compact-video-renderer:has/);
  assert.match(content, /auxclick/);
  assert.match(content, /html\.db-max yt-img-shadow/);
});

test("db-apply-settings acknowledges immediately and applies a level change", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  const w = makeWorld(store);
  try {
    await w.tick(180);
    w.store.globalLevel = 3;
    const res = await w.sendMessage({ type: "db-apply-settings" });
    assert.ok(res && res.ok, "the message port must receive a response");
    assert.equal(res.build, w.ctx.DBShared.DB_BUILD);
    await w.tick(140);
    assert.equal(w.html.classList.contains("db-max"), true);
    assert.equal(w.img.style.display, "none");
    w.store.globalLevel = 0;
    const back = await w.sendMessage({ type: "db-apply-settings" });
    assert.ok(back && back.ok);
    await w.tick(140);
    assert.equal(w.html.classList.contains("db-max"), false);
    assert.notEqual(w.img.style.display, "none");
  } finally { w.teardown(); }
});

test("MAX hides open-shadow-root images and restores them at level 0", async () => {
  let host = null, shadowRoot = null, shadowImg = null;
  const store = JSON.parse(JSON.stringify(BASE));
  store.globalLevel = 3;
  const w = makeWorld(store, ({ body }) => {
    host = new El("div");
    body.appendChild(host);
    const sr = host.attachShadow({ mode: "open" });
    shadowRoot = sr;
    shadowImg = new El("img");
    shadowImg.setAttribute("src", "https://example.com/shadow.png");
    sr.appendChild(shadowImg);
  });
  try {
    // ShadowRoot is a separate tree: host.contains() does not cross the boundary.
    assert.equal(host.contains(shadowImg), false);
    assert.equal(shadowImg.getRootNode(), shadowRoot);
    assert.equal(shadowImg.isConnected, true);
    await w.tick(180);
    assert.equal(w.html.classList.contains("db-max"), true);
    assert.equal(shadowImg.style.display, "none");
    await w.setStore({ globalLevel: 0 });
    assert.equal(w.html.classList.contains("db-max"), false);
    assert.notEqual(shadowImg.style.display, "none");
  } finally { w.teardown(); }
});

test("custom: turning every feature on one by one stays cheap and leaves no residue", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.mode = "custom"; store.customSettings = {};
  const w = makeWorld(store);
  try {
    await w.tick(180);
    const features = Object.keys(CASES);
    let cur = {};
    const startRuns = w.ctx.DBMetrics.processPendingRuns;
    for (const f of features) {
      cur[f] = true;
      if (cur.imageRemove) cur.imageFrame = false;
      const before = w.ctx.DBMetrics.processPendingRuns;
      await w.setStore({ customSettings: JSON.parse(JSON.stringify(cur)) });
      const delta = w.ctx.DBMetrics.processPendingRuns - before;
      assert.ok(delta <= 4, f + " triggered too many processPending runs: " + delta);
    }
    await w.setStore({ customSettings: {} });
    assert.deepEqual(snap(w), CLEAN);
    const totalDelta = w.ctx.DBMetrics.processPendingRuns - startRuns;
    assert.ok(totalDelta <= features.length * 4 + 4, "too many processPending runs total: " + totalDelta);
  } finally { w.teardown(); }
});

test("custom: all features on leaves placeholders non-blocking and page intact", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.mode = "custom"; store.customSettings = {};
  const w = makeWorld(store);
  try {
    await w.tick(180);
    const features = Object.keys(CASES);
    let cur = {};
    for (const f of features) {
      cur[f] = true;
      if (cur.imageRemove) cur.imageFrame = false;
      await w.setStore({ customSettings: JSON.parse(JSON.stringify(cur)) });
    }
    for (const ph of w.body.querySelectorAll(".db-placeholder")) {
      assert.equal(ph.style.pointerEvents, "none");
    }
    const ov = w.html.querySelector(".db-mono-overlay");
    if (ov) assert.equal(ov.style.pointerEvents, "none");
    assert.ok(w.body, "body remains");
    await w.setStore({ customSettings: {} });
    assert.deepEqual(snap(w), CLEAN);
  } finally { w.teardown(); }
});

test("custom: switching from all features to shortsHide+scrollStop leaves no click-blocking residue", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.mode = "custom"; store.customSettings = {};
  const w = makeWorld(store);
  try {
    await w.tick(180);
    const features = Object.keys(CASES);
    let cur = {};
    for (const f of features) {
      cur[f] = true;
      if (cur.imageRemove) cur.imageFrame = false;
      await w.setStore({ customSettings: JSON.parse(JSON.stringify(cur)) });
    }
    const next = { shortsHide: true, scrollStop: true };
    await w.setStore({ customSettings: JSON.parse(JSON.stringify(next)) });
    await w.tick(200);
    const s = snap(w);
    assert.equal(s.dbMax, false);
    assert.equal(s.imgHidden, false);
    assert.equal(s.placeholders, 0);
    assert.equal(s.dbHideShorts, true);
    for (const ph of w.body.querySelectorAll(".db-placeholder")) {
      assert.equal(ph.style.pointerEvents, "none");
    }
    await w.setStore({ customSettings: {} });
    assert.deepEqual(snap(w), CLEAN);
  } finally { w.teardown(); }
});

test("custom: all-on to shortsHide+scrollStop only keeps switches stable and page clickable", async () => {
  const store = JSON.parse(JSON.stringify(BASE));
  store.mode = "custom"; store.customSettings = {};
  const w = makeWorld(store);
  try {
    await w.tick(180);
    const features = Object.keys(CASES);
    let cur = {};
    for (const f of features) {
      cur[f] = true;
      if (cur.imageRemove) cur.imageFrame = false;
      await w.setStore({ customSettings: JSON.parse(JSON.stringify(cur)) });
    }
    const next = { shortsHide: true, scrollStop: true };
    await w.setStore({ customSettings: JSON.parse(JSON.stringify(next)) });
    await w.tick(200);
    const s = snap(w);
    assert.equal(s.dbMax, false);
    assert.equal(s.imgHidden, false);
    assert.equal(s.placeholders, 0);
    assert.equal(s.dbHideShorts, true);
    for (const ph of w.body.querySelectorAll(".db-placeholder")) {
      assert.equal(ph.style.pointerEvents, "none");
    }
    const ov = w.html.querySelector(".db-mono-overlay");
    if (ov) assert.equal(ov.style.pointerEvents, "none");
    await w.setStore({ customSettings: {} });
    assert.deepEqual(snap(w), CLEAN);
  } finally { w.teardown(); }
});
