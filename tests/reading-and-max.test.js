// Regression tests for PR #9 review items:
// 1) MAX hides single-image empty wrappers (and preserves card text / button wrappers)
//    and restores both wrappers and images on MAX -> Level 0.
// 2) Reading mode removes a duplicated leading Readability heading (exact or site-title prefix)
//    while preserving unrelated headings and headings after body text.
// 3) Reading mode injects dark-theme contrast CSS and removes images/frames at MAX.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = String(text);
    this.nodeValue = String(text);
    this.parentNode = null;
  }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.childNodes.indexOf(this);
    if (i >= 0) this.parentNode.childNodes.splice(i, 1);
    this.parentNode = null;
  }
}

function parseSimpleHtml(html, parent) {
  const tokenRe = /<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)([^>]*?)\s*(\/?)>|([^<]+)/g;
  const stack = [parent];
  let m;
  while ((m = tokenRe.exec(String(html))) !== null) {
    const cur = stack[stack.length - 1];
    if (m[1]) {
      const closing = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === closing) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const el = new El(m[2]);
      const attrStr = m[3] || "";
      const attrRe = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        el.setAttribute(am[1], am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : ""));
      }
      cur.appendChild(el);
      const voidTag = /^(IMG|BR|HR|INPUT|SOURCE|LINK|META)$/.test(el.tagName);
      if (!m[4] && !voidTag) stack.push(el);
    } else if (m[5]) {
      cur.appendChild(new TextNode(m[5]));
    }
  }
}

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = {};
    this._classes = new Set();
    this.style = {};
    this.dataset = {};
    this.id = "";
    const self = this;
    this.classList = {
      add: (...c) => c.forEach((x) => self._classes.add(x)),
      remove: (...c) => c.forEach((x) => self._classes.delete(x)),
      contains: (c) => self._classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !self._classes.has(c) : !!force;
        if (on) self._classes.add(c);
        else self._classes.delete(c);
        return on;
      },
    };
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get className() { return [...this._classes].join(" "); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n._isRoot === true; }
  get firstChild() { return this.childNodes[0] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    const s = String(v);
    if (s) this.appendChild(new TextNode(s));
  }
  get innerText() { return this.textContent; }
  set innerHTML(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    parseSimpleHtml(v, this);
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "id") this.id = String(v);
    if (k === "class") this.className = v;
    if (k === "style") {
      this.style = {};
      String(v).split(";").forEach((d) => {
        const i = d.indexOf(":");
        if (i > 0) {
          const prop = d.slice(0, i).trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.style[prop] = d.slice(i + 1).trim();
        }
      });
    }
  }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  hasAttribute(k) { return k in this.attributes; }
  removeAttribute(k) {
    delete this.attributes[k];
    if (k === "id") this.id = "";
    if (k === "style") this.style = {};
  }
  appendChild(c) {
    if (c.parentNode) c.remove();
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore(c, ref) {
    if (c.parentNode) c.remove();
    c.parentNode = this;
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(c);
    else this.childNodes.splice(i, 0, c);
    return c;
  }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.childNodes.indexOf(this);
    if (i >= 0) this.parentNode.childNodes.splice(i, 1);
    this.parentNode = null;
  }
  removeChild(c) { c.remove(); return c; }
  replaceWith(node) {
    if (!this.parentNode) return;
    this.parentNode.insertBefore(node, this);
    this.remove();
  }
  contains(o) { let n = o; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  cloneNode(deep) {
    const c = new El(this.tagName);
    c.attributes = { ...this.attributes };
    c.id = this.id;
    c._classes = new Set(this._classes);
    if (deep) {
      for (const ch of this.childNodes) {
        c.appendChild(ch.nodeType === 3 ? new TextNode(ch.textContent) : ch.cloneNode(true));
      }
    }
    return c;
  }
  getBoundingClientRect() { return { width: 120, height: 120, top: 0, left: 0, right: 120, bottom: 120 }; }
  addEventListener() {}
  removeEventListener() {}
  matches(sel) { return sel.split(",").some((s) => matchSimple(this, s.trim())); }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    let n = this;
    while (n && n.nodeType === 1) {
      if (n.matches(sel)) return n;
      n = n.parentNode;
    }
    return null;
  }
}

function matchSimple(el, s) {
  if (!s) return false;
  const parts = s.match(/[^\s[]+(\[[^\]]*\])*/g) || [s];
  if (parts.length > 1) {
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let n = el.parentNode;
    const need = parts.slice(0, -1).join(" ");
    while (n && n.nodeType === 1) {
      if (matchSimple(n, need)) return true;
      n = n.parentNode;
    }
    return false;
  }
  let rest = s;
  const tagM = rest.match(/^[a-zA-Z][\w-]*/);
  if (tagM) {
    if (el.tagName !== tagM[0].toUpperCase()) return false;
    rest = rest.slice(tagM[0].length);
  }
  while (rest) {
    let m;
    if ((m = rest.match(/^\.([\w-]+)/))) { if (!el._classes.has(m[1])) return false; }
    else if ((m = rest.match(/^#([\w-]+)/))) { if (el.id !== m[1]) return false; }
    else if ((m = rest.match(/^\[([\w-]+)([*~^$|]?=)(?:"([^"]*)"|'([^']*)')( i)?\]/))) {
      const v = el.getAttribute(m[1]);
      if (v === null) return false;
      const rawWant = m[3] !== undefined ? m[3] : m[4];
      const val = m[5] ? v.toLowerCase() : v;
      const want = m[5] ? rawWant.toLowerCase() : rawWant;
      if (m[2] === "=" && val !== want) return false;
      if (m[2] === "*=" && !val.includes(want)) return false;
      if (m[2] === "~=" && !val.split(/\s+/).includes(want)) return false;
    } else if ((m = rest.match(/^\[([\w-]+)\]/))) { if (!el.hasAttribute(m[1])) return false; }
    else return false;
    rest = rest.slice(m[0].length);
  }
  return true;
}

function makeHarness(options = {}) {
  const store = {
    enabled: true,
    globalLevel: 0,
    mode: "level",
    customSettings: {},
    siteOverrides: {},
    siteCustomModes: {},
    siteCustomSettings: {},
    disabledSites: {},
    powerDefaultOnV2: true,
    classifierMode: "rule",
    ...(options.store || {}),
  };
  const html = new El("html");
  html._isRoot = true;
  const head = new El("head");
  const body = new El("body");
  html.appendChild(head);
  html.appendChild(body);
  if (options.setupBody) options.setupBody(body);

  const listeners = { storage: [] };
  const document = {
    documentElement: html,
    head,
    body,
    title: options.title || "Example",
    readyState: "complete",
    activeElement: body,
    createElement: (t) => new El(t),
    cloneNode: (deep) => html.cloneNode(deep),
    getElementById: (id) => html.querySelectorAll("#" + id)[0] || null,
    querySelector: (s) => html.querySelector(s),
    querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener() {},
  };
  const chrome = {
    runtime: {
      id: "test",
      lastError: null,
      onMessage: { addListener() {} },
      sendMessage: (m, cb) => { if (cb) cb({ ok: true }); },
      getURL: (p) => "chrome-extension://x/" + p,
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const out = {};
          (Array.isArray(keys) ? keys : Object.keys(keys || {})).forEach((k) => {
            if (k in store) out[k] = JSON.parse(JSON.stringify(store[k]));
          });
          setTimeout(() => cb(out), 0);
        },
        set: (obj, cb) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); if (cb) setTimeout(cb, 0); },
      },
      onChanged: { addListener: (fn) => listeners.storage.push(fn) },
    },
  };
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    MutationObserver: class { observe() {} disconnect() {} },
    location: {
      hostname: options.hostname || "example.com",
      pathname: options.pathname || "/article",
      href: options.href || "https://example.com/article",
      origin: "https://example.com",
    },
    history: { pushState() {}, replaceState() {} },
    navigator: { userAgent: "test" },
    document,
    chrome,
    CSS: { supports: () => true },
    scrollY: 0,
    innerHeight: 800,
    scrollTo(x, y) { ctx.scrollY = y; },
    addEventListener() {},
    Element: El,
  };
  if (options.article) {
    ctx.Readability = class {
      parse() { return options.article; }
    };
  }
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.top = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ["shared.js", "classifier.js", "content.js"]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  }
  const tick = (ms = 140) => new Promise((r) => setTimeout(r, ms));
  async function setStore(patch) {
    const changes = {};
    for (const k of Object.keys(patch)) {
      changes[k] = { oldValue: store[k], newValue: patch[k] };
      store[k] = patch[k];
    }
    for (const fn of listeners.storage) fn(changes, "local");
    await tick(140);
  }
  function teardown() { try { ctx.__dbContentInstance.teardown(); } catch (e) {} }
  return { ctx, html, head, body, document, tick, setStore, teardown };
}

test("MAX hides single-image empty wrappers, keeps card text and button wrappers, and restores on level 0", async () => {
  let outer, inner, loneImg, merchBox, merchImg, card, title, btn, btnSpan, btnImg;
  const h = makeHarness({
    setupBody(body) {
      // Pure nested single-image wrapper
      outer = new El("div");
      inner = new El("div");
      loneImg = new El("img");
      loneImg.setAttribute("src", "https://example.com/1.png");
      inner.appendChild(loneImg);
      outer.appendChild(inner);
      body.appendChild(outer);

      // YouTube merch-like card: image box + sibling title/price
      const merchItem = new El("ytd-merch-shelf-item-renderer");
      const link = new El("a");
      link.setAttribute("href", "https://shop.example.com/1");
      merchBox = new El("div");
      merchBox.setAttribute("id", "img-container");
      const shadow = new El("yt-img-shadow");
      merchImg = new El("img");
      merchImg.setAttribute("src", "https://example.com/merch.png");
      shadow.appendChild(merchImg);
      merchBox.appendChild(shadow);
      title = new El("div");
      title.textContent = "公式グッズ 1";
      link.appendChild(merchBox);
      link.appendChild(title);
      merchItem.appendChild(link);
      body.appendChild(merchItem);

      // Card where <img> is directly next to text (parent card has text, so card must stay visible)
      card = new El("div");
      const cardImg = new El("img");
      cardImg.setAttribute("src", "https://example.com/card.png");
      const label = new El("span");
      label.textContent = "商品名 ¥1,500";
      card.appendChild(cardImg);
      card.appendChild(label);
      body.appendChild(card);

      // Interactive button with icon img (button wrapper must stay visible)
      btn = new El("button");
      btnSpan = new El("span");
      btnImg = new El("img");
      btnImg.setAttribute("src", "https://example.com/icon.png");
      btnSpan.appendChild(btnImg);
      btn.appendChild(btnSpan);
      body.appendChild(btn);
    },
  });
  try {
    await h.tick();
    await h.setStore({ globalLevel: 3 });

    assert.equal(outer.style.display, "none");
    assert.equal(loneImg.style.display, "none");
    assert.equal(merchBox.style.display, "none");
    assert.equal(merchImg.style.display, "none");
    assert.notEqual(card.style.display, "none");
    assert.notEqual(title.style.display, "none");
    assert.notEqual(btn.style.display, "none");
    assert.notEqual(btnSpan.style.display, "none");

    // Drop MAX -> Level 0: hidden wrappers and images must all be restored.
    await h.setStore({ globalLevel: 0 });
    assert.equal(outer.style.display || "", "");
    assert.equal(loneImg.style.display || "", "");
    assert.equal(merchBox.style.display || "", "");
    assert.equal(merchImg.style.display || "", "");
  } finally {
    h.teardown();
  }
});

test("reading mode removes duplicated leading Readability heading (exact & prefix) and keeps non-matching headings", async () => {
  const longBody = "あ".repeat(260);
  const cases = [
    {
      name: "prefix match inside nested Readability wrappers",
      title: "Codex CLI | ChatGPT Learn",
      html: `<div id="readability-page-1"><article><header><h1>Codex CLI</h1></header><p>${longBody}</p><h2>次の節</h2></article></div>`,
      expectH1Texts: ["Codex CLI | ChatGPT Learn"],
      expectH2Texts: ["次の節"],
    },
    {
      name: "exact match leading H2",
      title: "Exact Article Title",
      html: `<div id="readability-page-1"><h2>Exact Article Title</h2><p>${longBody}</p></div>`,
      expectH1Texts: ["Exact Article Title"],
      expectH2Texts: [],
    },
    {
      name: "unrelated leading H2 is preserved",
      title: "Article Title",
      html: `<div id="readability-page-1"><h2>Introduction</h2><p>${longBody}</p></div>`,
      expectH1Texts: ["Article Title"],
      expectH2Texts: ["Introduction"],
    },
    {
      name: "heading after body text is preserved",
      title: "Article Title",
      html: `<div id="readability-page-1"><p>${longBody}</p><h2>Article Title</h2></div>`,
      expectH1Texts: ["Article Title"],
      expectH2Texts: ["Article Title"],
    },
  ];

  for (const c of cases) {
    const h = makeHarness({
      store: { globalLevel: 3 },
      title: c.title,
      article: { title: c.title, content: c.html, textContent: longBody },
      setupBody(body) {
        const p = new El("p");
        p.textContent = longBody;
        body.appendChild(p);
      },
    });
    try {
      await h.tick(160);
      const reading = h.document.getElementById("db-reading");
      assert.ok(reading, `reading view entered for: ${c.name}`);
      const h1Texts = reading.querySelectorAll("h1").map((el) => el.textContent.trim());
      const h2Texts = reading.querySelectorAll("h2").map((el) => el.textContent.trim());
      assert.deepEqual(h1Texts, c.expectH1Texts, `h1 mismatch for: ${c.name}`);
      assert.deepEqual(h2Texts, c.expectH2Texts, `h2 mismatch for: ${c.name}`);
    } finally {
      h.teardown();
    }
  }
});

test("reading mode injects dark-theme contrast CSS and removes images/frames at MAX", async () => {
  const longBody = "記事本文のテストです。".repeat(30);
  const h = makeHarness({
    store: { globalLevel: 3 },
    title: "Dark Theme Article",
    article: {
      title: "Dark Theme Article",
      byline: "Author",
      content: `<div id="readability-page-1"><p>${longBody}</p><figure><img src="a.png" alt="図1" /><figcaption>キャプション</figcaption></figure></div>`,
      textContent: longBody,
    },
    setupBody(body) {
      const p = new El("p");
      p.textContent = longBody;
      body.appendChild(p);
    },
  });
  try {
    await h.tick(160);
    const reading = h.document.getElementById("db-reading");
    assert.ok(reading, "#db-reading created");
    assert.equal(reading.querySelectorAll("img").length, 0);
    assert.equal(reading.querySelectorAll(".db-reading-media-frame").length, 0);
    assert.ok(reading.querySelector(".db-reading-byline"), "byline class applied");

    const styleEl = h.document.getElementById("db-reading-style");
    assert.ok(styleEl, "#db-reading-style injected");
    const css = styleEl.textContent;
    assert.match(css, /html\.db-reading-mode,\s*html\.db-reading-mode body\s*\{[^}]*background:\s*#f5f5f5 !important;[^}]*color:\s*#111 !important;[^}]*color-scheme:\s*light !important/);
    assert.match(css, /html\.db-reading-mode #db-reading h1[\s\S]*?color:\s*#111 !important;\s*opacity:\s*1 !important;\s*-webkit-text-fill-color:\s*currentColor !important/);
    assert.match(css, /background-color:\s*transparent !important;\s*background-image:\s*none !important/);
  } finally {
    h.teardown();
  }
});

test("MAX hides YouTube thumbnail frames (old and new layouts) and restores them", async () => {
  let thumb, a, img, view, imgDiv;
  const h = makeHarness({
    setupBody(body) {
      thumb = new El("ytd-thumbnail");
      a = new El("a");
      a.setAttribute("id", "thumbnail");
      const ytimg = new El("yt-image");
      img = new El("img");
      img.setAttribute("src", "https://example.com/t.png");
      ytimg.appendChild(img);
      a.appendChild(ytimg);
      const overlay = new El("div");
      overlay.setAttribute("id", "overlays");
      const badge = new El("div");
      badge.className = "badge";
      badge.textContent = "1:23";
      overlay.appendChild(badge);
      a.appendChild(overlay);
      thumb.appendChild(a);
      body.appendChild(thumb);

      view = new El("yt-thumbnail-view-model");
      imgDiv = new El("div");
      imgDiv.className = "ytThumbnailViewModelImage";
      const img2 = new El("img");
      img2.setAttribute("src", "https://example.com/t2.png");
      imgDiv.appendChild(img2);
      view.appendChild(imgDiv);
      const ov2 = new El("div");
      ov2.className = "ytThumbnailBottomOverlayViewModelHost";
      const badge2 = new El("span");
      badge2.className = "badge";
      badge2.textContent = "NEW";
      ov2.appendChild(badge2);
      view.appendChild(ov2);
      body.appendChild(view);
    },
  });
  try {
    await h.tick();
    await h.setStore({ globalLevel: 3 });

    assert.equal(img.style.display, "none");
    assert.equal(a.style.display, "none");
    assert.equal(thumb.style.display, "none");
    assert.equal(imgDiv.style.display, "none");
    assert.equal(view.style.display, "none");

    await h.setStore({ globalLevel: 0 });
    assert.equal(img.style.display || "", "");
    assert.equal(a.style.display || "", "");
    assert.equal(thumb.style.display || "", "");
    assert.equal(imgDiv.style.display || "", "");
    assert.equal(view.style.display || "", "");
  } finally {
    h.teardown();
  }
});
