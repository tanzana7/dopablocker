"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const filter = require("../text-filter.js");

class MockElement {
  constructor(tag, text, parent = null) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.textContent = text;
    this.innerText = text;
    this.parentElement = parent;
    this.ownerDocument = null;
    this.attributes = new Map();
    this.children = [];
    this.isConnected = true;
    this.classList = [];
    this.style = {};
    this.hidden = false;
    if (parent) parent.children.push(this);
  }
  matches(selector) {
    return selector.split(",").some((part) => {
      const value = part.trim();
      if (/^h[1-6]$/.test(value)) return this.tagName.toLowerCase() === value;
      if (value === "h1,h2,h3,h4,h5,h6,[role='heading'],p") return /^H[1-6]$/.test(this.tagName) || this.getAttribute("role") === "heading" || this.tagName === "P";
      if (value === "h1") return this.tagName === "H1";
      if (value === "article") return this.tagName === "ARTICLE";
      if (value === "li") return this.tagName === "LI";
      if (value === "main") return this.tagName === "MAIN";
      if (value === "body") return this.tagName === "BODY";
      if (value === "html") return this.tagName === "HTML";
      if (value === "p") return this.tagName === "P";
      if (value === "a") return this.tagName === "A";
      if (value === "[role='main']") return this.getAttribute("role") === "main";
      if (value === "[role='article']") return this.getAttribute("role") === "article";
      if (value === "[data-testid='tweetText']") return this.getAttribute("data-testid") === "tweetText";
      return false;
    });
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => node.children.forEach((child) => { if (child.matches(selector)) out.push(child); visit(child); });
    visit(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getAttribute(name) { return this.attributes.get(name) || null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  getBoundingClientRect() { return { top: 10, bottom: 20, height: 10 }; }
  contains(node) { for (let current = node; current; current = current.parentElement) if (current === this) return true; return false; }
}

test("classifiability accepts Japanese and English headings and rejects noise", () => {
  assert.equal(filter.isClassifiableText("驚きの新しい研究結果"), true);
  assert.equal(filter.isClassifiableText("Shocking new research results"), true);
  assert.equal(filter.isClassifiableText("短い"), false);
  assert.equal(filter.isClassifiableText("https://example.com/news"), false);
  assert.equal(filter.isClassifiableText("12345 !!!"), false);
  assert.equal(filter.isClassifiableText("2026年12月16日"), false);
});

test("resolveHideTarget promotes safe cards and refuses unsafe ancestors", () => {
  const li = new MockElement("li", "ニュース記事のタイトル");
  const heading = new MockElement("h2", "ニュース記事のタイトル", li);
  assert.equal(filter.resolveHideTarget(heading), li);

  const body = new MockElement("body", "body text");
  const main = new MockElement("main", "ページ本文");
  main.parentElement = body;
  const mainHeading = new MockElement("h1", "ページ全体を覆う見出し", main);
  assert.equal(filter.resolveHideTarget(mainHeading), mainHeading);

  const article = new MockElement("article", "x".repeat(900));
  const longHeading = new MockElement("h2", "長い記事の見出し", article);
  assert.equal(filter.resolveHideTarget(longHeading), longHeading);

  const card = new MockElement("article", "カード一覧");
  new MockElement("h2", "見出し一つ", card);
  new MockElement("h3", "見出し二つ", card);
  const item = new MockElement("p", "この見出しを個別に判定する");
  item.parentElement = card;
  assert.equal(filter.resolveHideTarget(item), item);

  const root = new MockElement("html", "", null);
  root.classList = ["db-mono", "db-no-anim"];
  const documentMain = new MockElement("main", "記事本文", root);
  const mainArticle = new MockElement("article", "記事本文", documentMain);
  const articleTitle = new MockElement("h1", "短い記事の見出し", mainArticle);
  new MockElement("p", "短い記事本文", mainArticle);
  assert.equal(filter.resolveHideTarget(articleTitle), articleTitle);
});

test("html extension classes do not exclude headings and standalone paragraphs are not submitted", async () => {
  const root = new MockElement("html", "", null);
  root.classList = ["db-mono", "db-no-anim", "db-max", "db-mono-root", "db-reading-mode"];
  const main = new MockElement("main", "", root);
  const article = new MockElement("article", "", main);
  const heading = new MockElement("h2", "見出しカードの文章を判定", article);
  const paragraph = new MockElement("p", "一般の記事本文を送らない", article);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const sent = [];
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style,
    querySelectorAll(selector) { return selector.includes("data-db-text-hidden") ? [] : [heading, paragraph].filter((el) => el.matches(selector)); } };
  globalThis.location = { href: "https://example.test/" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(...message.texts); callback({ ok: true, results: message.texts.map(() => ({ label: 0 })) }); } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  await filter.flush();
  assert.deepEqual(sent, [heading.textContent]);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("articles in separate main wrappers do not promote the main article heading", () => {
  const main = new MockElement("main", "");
  const article = new MockElement("article", "short article", main);
  const heading = new MockElement("h2", "本記事の見出しを短く判定します", article);
  const aside = new MockElement("aside", "related", main);
  new MockElement("article", "related one", aside);
  new MockElement("article", "related two", aside);
  assert.equal(filter.resolveHideTarget(heading), heading);
});

test("main article with h1 is not promoted beside a related article", () => {
  const main = new MockElement("main", "");
  const article = new MockElement("article", "", main);
  const heading = new MockElement("h1", "本記事の見出しを候補に送ります", article);
  new MockElement("p", "短い本文", article);
  const related = new MockElement("article", "", main);
  new MockElement("h2", "関連記事", related);
  assert.equal(filter.resolveHideTarget(heading), heading);
});

test("block links submit the heading without their paragraph text", async () => {
  const link = new MockElement("a", "", null);
  link.ownerDocument = { defaultView: { innerHeight: 1000 } };
  const heading = new MockElement("h3", "衝撃の見出しを単独で判定します", link);
  heading.ownerDocument = link.ownerDocument;
  new MockElement("p", "記事の要約や段落テキストは送信しません", link);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const sent = [];
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style,
    querySelectorAll: (selector) => [link, heading, ...link.children].filter((el) => el.matches(selector)) };
  globalThis.location = { href: "https://example.test/block-link" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(...message.texts); callback({ ok: true, results: message.texts.map(() => ({ label: 0 })) }); } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  await filter.flush();
  assert.deepEqual(sent, [heading.textContent]);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("hidden cards restore when their heading is replaced and a subtitle is added", async () => {
  const list = new MockElement("div", "");
  const card = new MockElement("article", "", list);
  new MockElement("article", "sibling", list);
  const oldHeading = new MockElement("h2", "刺激の強い元見出しを非表示にします", card);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style,
    querySelectorAll: (selector) => selector.includes("data-db-text-hidden") ? (card.hasAttribute("data-db-text-hidden") ? [card] : []) : card.querySelectorAll(selector) };
  globalThis.location = { href: "https://example.test/replace-add" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { callback({ ok: true, results: message.texts.map(() => ({ label: 1 })) }); } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  await filter.flush();
  assert.equal(card.hasAttribute("data-db-text-hidden"), true);
  oldHeading.isConnected = false;
  card.children = card.children.filter((child) => child !== oldHeading);
  const heading = new MockElement("h2", "通常の記事見出しに置き換わりました", card);
  new MockElement("h3", "副見出しを同時に追加します", card);
  filter.observeNodes([heading]);
  assert.equal(card.hasAttribute("data-db-text-hidden"), false);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("updated later link cannot replace a pending heading judgment", async () => {
  const list = new MockElement("div", "");
  const card = new MockElement("article", "", list);
  new MockElement("article", "sibling", list);
  const heading = new MockElement("h2", "見出しの判定中にリンクが更新されても保護", card);
  const link = new MockElement("a", "後続リンクの文言はこちらです", card);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  let finish;
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style, querySelectorAll: () => [heading, link] };
  globalThis.location = { href: "https://example.test/pending-link" };
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(...message.texts); finish = callback; } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  const pending = filter.flush();
  link.textContent = link.innerText = "更新された後続リンクの文言はこちらです";
  filter.observeNodes([card]);
  finish({ ok: true, results: [{ label: 1 }] });
  await pending;
  assert.deepEqual(sent, [heading.textContent]);
  assert.equal(card.hasAttribute("data-db-text-hidden"), true);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("headings under hidden ancestors are not submitted", async () => {
  const section = new MockElement("section", "");
  section.hidden = true;
  const heading = new MockElement("h2", "非表示パネル内の見出しテストです", section);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const sent = [];
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style, querySelectorAll: () => [heading] };
  globalThis.location = { href: "https://example.test/hidden" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(...message.texts); callback({ ok: true, results: [] }); } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  await filter.flush();
  assert.deepEqual(sent, []);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("generic role article submits its heading but never its paragraph body", async () => {
  const card = new MockElement("div", "", null);
  card.setAttribute("role", "article");
  const heading = new MockElement("h2", "見出しだけを判定対象として送信します", card);
  const paragraph = new MockElement("p", "これは一般記事の本文段落で送信してはいけません", card);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const sent = [];
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style,
    querySelectorAll(selector) { return selector.includes("data-db-text-hidden") ? [] : [heading, paragraph].filter((el) => el.matches(selector)); } };
  globalThis.location = { href: "https://example.test/role-article" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(...message.texts); callback({ ok: true, results: message.texts.map(() => ({ label: 0 })) }); } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  await filter.flush();
  assert.deepEqual(sent, [heading.textContent]);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("replaced heading immediately restores a hidden card", async () => {
  const list = new MockElement("div", "");
  const card = new MockElement("article", "", list);
  new MockElement("article", "sibling", list);
  const oldHeading = new MockElement("h2", "刺激的な見出しを隠す対象にします", card);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style,
    querySelectorAll(selector) { return selector.includes("data-db-text-hidden") ? (card.hasAttribute("data-db-text-hidden") ? [card] : []) : [oldHeading]; } };
  globalThis.location = { href: "https://example.test/replace-hidden" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { callback({ ok: true, results: message.texts.map(() => ({ label: 1 })) }); } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  await filter.flush();
  assert.equal(card.hasAttribute("data-db-text-hidden"), true);
  oldHeading.isConnected = false;
  card.children = card.children.filter((child) => child !== oldHeading);
  const replacement = new MockElement("h2", "通常の新しい見出しに差し替えています", card);
  globalThis.document.querySelectorAll = (selector) => selector.includes("data-db-text-hidden") ? [card] : [replacement];
  filter.observeNodes([replacement]);
  assert.equal(card.hasAttribute("data-db-text-hidden"), false);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("detached heading cannot hide a card from a late positive response", async () => {
  const list = new MockElement("div", "");
  const card = new MockElement("article", "", list);
  new MockElement("article", "sibling", list);
  const oldHeading = new MockElement("h2", "古い見出しの判定結果が遅れて返ります", card);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  let finish;
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style, querySelectorAll: () => [oldHeading] };
  globalThis.location = { href: "https://example.test/replace-pending" };
  globalThis.chrome = { runtime: { sendMessage(_message, callback) { finish = callback; } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  const pending = filter.flush();
  oldHeading.isConnected = false;
  new MockElement("h2", "これは新しい通常見出しの内容になります", card);
  finish({ ok: true, results: [{ label: 1 }] });
  await pending;
  assert.equal(card.hasAttribute("data-db-text-hidden"), false);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("heading priority keeps the headline when a later card link is scanned", async () => {
  const list = new MockElement("div", "");
  const card = new MockElement("article", "", list);
  new MockElement("article", "sibling", list);
  const heading = new MockElement("h2", "衝撃の結果が明らかになる見出しです", card);
  const link = new MockElement("a", "続きを読むための別リンクはこちら", card);
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const sent = [];
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style, querySelectorAll: () => [heading, link] };
  globalThis.location = { href: "https://example.test/priority" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(...message.texts); callback({ ok: true, results: [{ label: 1 }] }); } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  await filter.flush();
  assert.deepEqual(sent, [heading.textContent]);
  assert.equal(card.hasAttribute("data-db-text-hidden"), true);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("configure without a preset falls back to the default v14_fast", async () => {
  const target = new MockElement("h2", "既定のプリセットで判定する見出しです");
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const sent = [];
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style, querySelectorAll: () => [target] };
  globalThis.location = { href: "https://example.test/default-preset" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(message); callback({ ok: true, results: message.texts.map(() => ({ label: 0 })) }); } } };
  assert.equal(filter.DEFAULT_PRESET, "v14_fast");
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  assert.equal(filter.getStats().preset, "v14_fast");
  await filter.flush();
  assert.equal(sent[0].preset, "v14_fast");
  filter.configure({ enabled: true, preset: "v13", hasApiKey: true, url: location.href });
  assert.equal(filter.getStats().preset, "v13");
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("batch responses hide only positive labels and restore on disable or preset change", async () => {
  const hidden = new Map();
  const candidate = {
    nodeType: 1,
    tagName: "H2",
    textContent: "刺激的な文章の候補です",
    innerText: "刺激的な文章の候補です",
    isConnected: true,
    attributes: new Map(),
    children: [],
    classList: [],
    ownerDocument: null,
    matches: (selector) => selector.split(",").some((s) => s.trim() === "h2"),
    closest: () => null,
    querySelectorAll: () => [],
    getAttribute(name) { return this.attributes.get(name) || null; },
    setAttribute(name, value) { this.attributes.set(name, value); hidden.set(this, value); },
    hasAttribute(name) { return this.attributes.has(name); },
    removeAttribute(name) { this.attributes.delete(name); hidden.delete(this); },
    getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20 }),
  };
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const document = {
    documentElement: { appendChild() {} },
    head: { appendChild() {} },
    createElement: () => style,
    querySelectorAll(selector) { return selector.includes("data-db-text-hidden") ? (hidden.size ? [candidate] : []) : []; },
  };
  const sent = [];
  globalThis.document = document;
  globalThis.location = { href: "https://example.com/" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) {
    sent.push(message);
    const result = sent.length === 1 ? [{ label: 1 }] : (sent.length === 2 ? [{ label: 0 }] : [{ label: null, error: "invalid model output" }]);
    callback({ ok: true, results: result });
  } } };
  const originalQuery = document.querySelectorAll;
  document.querySelectorAll = (selector) => selector.includes("data-db-text-hidden") ? (hidden.size ? [candidate] : []) : [candidate];
  filter.configure({ enabled: true, preset: "v13", hasApiKey: true, url: location.href });
  await filter.flush();
  assert.equal(candidate.hasAttribute("data-db-text-hidden"), true);
  assert.equal(sent[0].texts.length, 1);

  candidate.textContent = "更新された文章をもう一度分類します";
  candidate.innerText = candidate.textContent;
  filter.observeNodes([candidate]);
  assert.equal(candidate.hasAttribute("data-db-text-hidden"), false);
  await filter.flush();
  assert.equal(candidate.hasAttribute("data-db-text-hidden"), false);

  filter.configure({ enabled: true, preset: "v14_ja", hasApiKey: true, url: location.href });
  assert.equal(candidate.hasAttribute("data-db-text-hidden"), false);
  await filter.flush();
  assert.equal(candidate.hasAttribute("data-db-text-hidden"), false);
  assert.equal(filter.getStats().errorCount, 1);
  assert.equal(filter.getStats().preset, "v14_ja");

  filter.configure({ enabled: true, preset: "v14_ja", hasApiKey: true, apiKeyTag: "rotated", url: location.href });
  assert.equal(filter.getStats().errorCount, 0);
  await filter.flush();
  assert.equal(sent.length, 4);

  filter.configure({ enabled: false, preset: "v14_ja", hasApiKey: true, url: location.href });
  assert.equal(candidate.hasAttribute("data-db-text-hidden"), false);
  document.querySelectorAll = originalQuery;
  delete globalThis.document;
  delete globalThis.location;
  delete globalThis.chrome;
});

test("short replacement during a pending judgment is not hidden by the stale response", async () => {
  const target = new MockElement("h2", "判定中に短文へ差し替わる見出し");
  let finish;
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style, querySelectorAll: () => [target] };
  globalThis.location = { href: "https://example.test/short" };
  globalThis.chrome = { runtime: { sendMessage(_message, callback) { finish = callback; } } };
  filter.configure({ enabled: true, hasApiKey: true, url: location.href });
  const pending = filter.flush();
  target.textContent = target.innerText = "短文";
  filter.observeNodes([target]);
  finish({ ok: true, results: [{ label: 1 }] });
  await pending;
  assert.equal(target.hasAttribute("data-db-text-hidden"), false);
  filter.configure({ enabled: false });
  delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
});

test("stale generation responses are discarded", async () => {
  let finish;
  const target = {
    nodeType: 1, tagName: "H2", textContent: "古い応答を捨てるためのテキスト", innerText: "古い応答を捨てるためのテキスト",
    isConnected: true, attributes: new Map(), children: [], classList: [], ownerDocument: null,
    matches: (s) => s.split(",").some((x) => x.trim() === "h2"), closest: () => null, querySelectorAll: () => [],
    getAttribute(n) { return this.attributes.get(n) || null; }, setAttribute(n, v) { this.attributes.set(n, v); }, hasAttribute(n) { return this.attributes.has(n); }, removeAttribute(n) { this.attributes.delete(n); },
  };
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => ({ isConnected: true, setAttribute() {} }), querySelectorAll: () => [target] };
  globalThis.location = { href: "https://example.org/" };
  globalThis.chrome = { runtime: { sendMessage(_msg, cb) { finish = cb; } } };
  filter.configure({ enabled: true, preset: "v13", hasApiKey: true, url: location.href });
  const pending = filter.flush();
  filter.configure({ enabled: false, preset: "v13", hasApiKey: true, url: location.href });
  finish({ ok: true, results: [{ label: 1 }] });
  await pending;
  assert.equal(target.hasAttribute("data-db-text-hidden"), false);
  delete globalThis.document;
  delete globalThis.location;
  delete globalThis.chrome;
});

test("failure backoff doubles from 5s and caps at 5 minutes", () => {
  const text = "バックオフ段階延長の検証用テキストです";
  const realNow = Date.now;
  let now = 1700000000000;
  Date.now = () => now;
  try {
    assert.equal(filter.inBackoff(text), false);
    filter.noteFailure("");
    assert.equal(filter.inBackoff(""), false);
    // 1st failure: 5s. Still backing off just before, free exactly at 5s.
    filter.noteFailure(text);
    assert.equal(filter.inBackoff(text), true);
    now += 4999;
    assert.equal(filter.inBackoff(text), true);
    now += 1;
    assert.equal(filter.inBackoff(text), false);
    // 2nd failure after expiry escalates to 10s (pruning must not reset the
    // count): at +5s it is still backing off, unlike the first round.
    filter.noteFailure(text);
    now += 5000;
    assert.equal(filter.inBackoff(text), true);
    now += 4999;
    assert.equal(filter.inBackoff(text), true);
    now += 1;
    assert.equal(filter.inBackoff(text), false);
    // 3rd failure: 20s.
    filter.noteFailure(text);
    now += 10000;
    assert.equal(filter.inBackoff(text), true);
    now += 9999;
    assert.equal(filter.inBackoff(text), true);
    now += 1;
    assert.equal(filter.inBackoff(text), false);
    // 4th-8th failures: 40s, 80s, 160s, then capped at 300s (not 320s/640s).
    for (const delay of [40000, 80000, 160000, 300000, 300000]) {
      filter.noteFailure(text);
      now += delay - 1;
      assert.equal(filter.inBackoff(text), true);
      now += 1;
      assert.equal(filter.inBackoff(text), false);
    }
    filter.pruneFailures();
    assert.equal(filter.inBackoff(text), false);
  } finally {
    Date.now = realNow;
  }
});

test("credit limit inside an ok response suppresses resend without failure backoff, and level/key changes clear it", async () => {
  const heading = new MockElement("h2", "クレジット上限の抑制を検証する見出し");
  heading.ownerDocument = { defaultView: { innerHeight: 1000 } };
  const style = { isConnected: true, setAttribute() {}, textContent: "" };
  const sent = [];
  const responses = [
    { ok: true, results: [{ label: null, error: "credit limit" }] },
    { ok: true, results: [{ label: null, error: "credit limit" }] },
    { ok: true, results: [{ label: 0 }] },
  ];
  globalThis.document = { documentElement: { appendChild() {} }, head: { appendChild() {} }, createElement: () => style,
    querySelectorAll: (selector) => selector.includes("data-db-text-hidden") ? [] : [heading] };
  globalThis.location = { href: "https://example.test/credit-limit" };
  globalThis.chrome = { runtime: { sendMessage(message, callback) { sent.push(...message.texts); callback(responses.shift()); } } };
  try {
    filter.configure({ enabled: true, hasApiKey: true, apiKeyTag: "key-a", level: 1, url: location.href });
    await filter.flush();
    assert.equal(sent.length, 1);
    assert.equal(filter.getStats().lastError, "credit limit");
    // The 60s suppression replaces the 5s per-text failure backoff.
    assert.equal(filter.inBackoff(heading.textContent), false);
    // Immediate retry is suppressed (no second send).
    await filter.flush();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.length, 1);
    // A level change clears the suppression.
    filter.configure({ enabled: true, hasApiKey: true, apiKeyTag: "key-a", level: 2, url: location.href });
    await filter.flush();
    assert.equal(sent.length, 2);
    await filter.flush();
    assert.equal(sent.length, 2);
    // A key change clears it too, so a swapped key is not silenced for 60s.
    filter.configure({ enabled: true, hasApiKey: true, apiKeyTag: "key-b", level: 2, url: location.href });
    await filter.flush();
    assert.equal(sent.length, 3);
    assert.equal(heading.hasAttribute("data-db-text-hidden"), false);
  } finally {
    filter.configure({ enabled: false });
    delete globalThis.document; delete globalThis.location; delete globalThis.chrome;
  }
});
