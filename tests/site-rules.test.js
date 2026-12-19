"use strict";

// PR #6 のレビュー指摘 #2 / #3 / #4 の回帰テスト。
// shared.js は self 前提で書かれているため、node:vm のサンドボックスに読み込んで DBShared を取り出す。

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const NOW = 1700000000000;
const BLOCKED_URL = "chrome-extension://test/blocked.html";
const HOST = "video.example.com";

function loadShared() {
  const sandbox = {};
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "shared.js"), "utf8"), sandbox, {
    filename: "shared.js",
  });
  return sandbox.DBShared;
}

const DBShared = loadShared();

function makeState(patch) {
  return Object.assign(
    {
      enabled: true,
      siteBlockerEnabled: true,
      mode: "level",
      globalLevel: 0,
      customSettings: {},
      siteOverrides: {},
      siteOverrideExpiry: {},
      siteCustomSettings: {},
      disabledSites: {},
      siteCustomModes: {},
      escapeOverrides: {},
    },
    patch,
  );
}

function resolve(state, host, now) {
  return DBShared.resolveEffective(state, host, now === undefined ? NOW : now);
}

const ALL_FEATURES_OFF = { mono: false, imageRemove: false, videoCanvasBlock: false, webglDisable: false };
const ALL_FEATURES_ON = { mono: true, imageRemove: true, videoCanvasBlock: true, webglDisable: true };

// --- 指摘 #2: 有効レベルの解決と、サイト別カスタム設定の一貫性 -------------------

test("#2: サイト別カスタムで全機能 OFF なら globalLevel 1 でも level 0 / path siteCustom", () => {
  const state = makeState({
    globalLevel: 1,
    siteCustomModes: { [HOST]: true },
    siteCustomSettings: { [HOST]: Object.assign({}, ALL_FEATURES_OFF) },
  });

  const eff = resolve(state, HOST);

  assert.equal(eff.level, 0);
  assert.equal(eff.path, "siteCustom");
});

test("#2: サイト別カスタムの有効機能から level が導出される（mono のみ -> level 1）", () => {
  const state = makeState({
    globalLevel: 0,
    siteCustomModes: { [HOST]: true },
    siteCustomSettings: { [HOST]: { mono: true } },
  });

  const eff = resolve(state, HOST);

  assert.equal(eff.level, 1);
  assert.equal(eff.features.mono, true);
});

test("#2: disabledSites は全体 MAX でもサイト別カスタム MAX でも level 0 / path off", () => {
  const globalMax = resolve(makeState({ globalLevel: 3, disabledSites: { [HOST]: true } }), HOST);
  assert.equal(globalMax.level, 0);
  assert.equal(globalMax.path, "off");

  const siteCustomMax = resolve(
    makeState({
      globalLevel: 0,
      siteCustomModes: { [HOST]: true },
      siteCustomSettings: { [HOST]: Object.assign({}, ALL_FEATURES_ON) },
      disabledSites: { [HOST]: true },
    }),
    HOST,
  );
  assert.equal(siteCustomMax.level, 0);
  assert.equal(siteCustomMax.path, "off");
});

test("#2: disabledSites はサブドメインへ継承されない", () => {
  const state = makeState({ globalLevel: 2, disabledSites: { "shop.example.com": true } });

  assert.equal(resolve(state, "shop.example.com").level, 0);
  assert.equal(resolve(state, "a.shop.example.com").level, 2);
});

test("#2: 期限切れの siteOverrides は無視され globalLevel に戻る", () => {
  const live = resolve(
    makeState({
      globalLevel: 1,
      siteOverrides: { [HOST]: 3 },
      siteOverrideExpiry: { [HOST]: NOW + 1000 },
    }),
    HOST,
  );
  assert.equal(live.level, 3);

  const expired = resolve(
    makeState({
      globalLevel: 1,
      siteOverrides: { [HOST]: 3 },
      siteOverrideExpiry: { [HOST]: NOW - 1 },
    }),
    HOST,
  );
  assert.equal(expired.level, 1);
});

test("#2: 期限切れのサイト別カスタムモードは無視され globalLevel に戻る", () => {
  const live = resolve(
    makeState({
      globalLevel: 1,
      siteCustomModes: { [HOST]: true },
      siteCustomSettings: { [HOST]: { mono: true, imageRemove: true } },
      siteOverrideExpiry: { [HOST]: NOW + 1000 },
    }),
    HOST,
  );
  assert.equal(live.level, 3);
  assert.equal(live.features.imageRemove, true);

  const expired = resolve(
    makeState({
      globalLevel: 1,
      siteCustomModes: { [HOST]: true },
      siteCustomSettings: { [HOST]: { mono: true, imageRemove: true } },
      siteOverrideExpiry: { [HOST]: NOW - 1 },
    }),
    HOST,
  );
  assert.equal(expired.level, 1);
  assert.equal(expired.features.imageRemove, false);
});

test("#2: 全体カスタムモードよりサイト別レベル上書きが優先される", () => {
  const state = makeState({
    mode: "custom",
    customSettings: { imageRemove: true },
    siteOverrides: { [HOST]: 1 },
  });

  const eff = resolve(state, HOST);

  assert.equal(eff.level, 1);
  assert.equal(eff.path, "override");
});

// --- 指摘 #3: ブロック画面からの期限付き一時解除と自動復元 ------------------------

test("#3 パターン A: サイト別カスタム中の一時解除は maxLevel で抑止され、期限後に復元する", () => {
  const state = makeState({
    globalLevel: 1,
    siteCustomModes: { [HOST]: true },
    siteCustomSettings: { [HOST]: { mono: true, imageRemove: true } },
    escapeOverrides: { [HOST]: { maxLevel: 2, expiresAt: NOW + 60000 } },
  });

  const escapedState = resolve(state, HOST, NOW);
  assert.equal(escapedState.escaped, true);
  assert.ok(escapedState.level <= 2, `level は maxLevel 以下であること: ${escapedState.level}`);
  assert.equal(escapedState.features.imageRemove, false);
  assert.equal(escapedState.features.videoCanvasBlock, false);
  assert.equal(escapedState.features.webglDisable, false);
  assert.equal(escapedState.features.mono, true);

  const restored = resolve(state, HOST, NOW + 60001);
  assert.equal(restored.escaped, false);
  assert.equal(restored.level, 3);
  assert.equal(restored.features.imageRemove, true);
});

test("#3 パターン B: サイト別レベル上書き中の一時解除も期限後に上書きレベルへ復元する", () => {
  const state = makeState({
    mode: "custom",
    customSettings: { imageRemove: true },
    siteOverrides: { [HOST]: 3 },
    escapeOverrides: { [HOST]: { maxLevel: 2, expiresAt: NOW + 60000 } },
  });

  const escapedState = resolve(state, HOST, NOW);
  assert.equal(escapedState.escaped, true);
  assert.equal(escapedState.level, 2);
  assert.equal(escapedState.features.imageRemove, false);

  const restored = resolve(state, HOST, NOW + 60001);
  assert.equal(restored.escaped, false);
  assert.equal(restored.level, 3);
  assert.equal(restored.features.imageRemove, true);
});

test("#3 パターン C: 一時解除は exact host にのみ効きサブドメインへ波及しない", () => {
  const state = makeState({
    globalLevel: 3,
    escapeOverrides: { "shop.example.com": { maxLevel: 2, expiresAt: NOW + 60000 } },
  });

  const sub = resolve(state, "a.shop.example.com", NOW);
  assert.equal(sub.escaped, false);
  assert.equal(sub.level, 3);

  const exact = resolve(state, "shop.example.com", NOW);
  assert.equal(exact.escaped, true);
});

// --- 指摘 #4: DNR ルール生成と exact host の範囲 ----------------------------------

function buildRules(state, options) {
  return DBShared.buildDnrRules(
    Object.assign({ state, blockedDomains: [], blockedUrl: BLOCKED_URL, now: NOW }, options),
  );
}

// DNR の regexFilter はリクエスト URL 全体に対して適用されるため、先頭一致のみを成功とみなす。
function matchesUrl(regexFilter, url) {
  const match = new RegExp(regexFilter).exec(url);
  return Boolean(match) && match.index === 0;
}

function redirectRuleFor(rules, urlFilter) {
  return rules.find(
    (rule) =>
      rule.condition &&
      rule.condition.urlFilter === urlFilter &&
      rule.action &&
      rule.action.type === "redirect",
  );
}

function regexRulesFor(rules, actionType, url) {
  return rules.filter(
    (rule) =>
      rule.action &&
      rule.action.type === actionType &&
      rule.condition &&
      typeof rule.condition.regexFilter === "string" &&
      matchesUrl(rule.condition.regexFilter, url),
  );
}

function excludedDomains(rule) {
  return (rule && rule.condition && rule.condition.excludedRequestDomains) || [];
}

const EXACT_SHOP_URLS = [
  "https://shop.example.com/",
  "http://shop.example.com/path?x=1",
  "https://www.shop.example.com/",
  "https://shop.example.com:8443/a",
];
const NON_EXACT_SHOP_URLS = [
  "https://a.shop.example.com/",
  "https://shop.example.com.evil.com/",
  "https://myshop.example.com/",
];

test("#4: ブロック許可サイトは excludedRequestDomains ではなく exact host allow で扱う", () => {
  const rules = buildRules(
    makeState({ globalLevel: 3, disabledSites: { "shop.example.com": true } }),
    { blockedDomains: ["example.com"] },
  );

  const redirect = redirectRuleFor(rules, "||example.com^");
  assert.ok(redirect, "||example.com^ の redirect ルールが必要");
  assert.equal(redirect.action.type, "redirect");
  assert.ok(
    !excludedDomains(redirect).includes("shop.example.com"),
    "excludedRequestDomains はサブドメインまで除外してしまうため使わないこと",
  );

  const allows = regexRulesFor(rules, "allow", "https://shop.example.com/");
  assert.equal(allows.length, 1, "shop.example.com の allow ルールが 1 つ必要");
  const allow = allows[0];
  assert.equal(allow.priority, 2);

  for (const url of EXACT_SHOP_URLS) {
    assert.ok(matchesUrl(allow.condition.regexFilter, url), `allow 対象であること: ${url}`);
  }
  for (const url of NON_EXACT_SHOP_URLS) {
    assert.ok(!matchesUrl(allow.condition.regexFilter, url), `allow 対象外であること: ${url}`);
  }
});

test("#4: ルートドメインの許可は allow を出しつつサブドメインのブロックを維持する", () => {
  const rules = buildRules(makeState({ globalLevel: 3, disabledSites: { "example.com": true } }), {
    blockedDomains: ["example.com"],
  });

  const redirect = redirectRuleFor(rules, "||example.com^");
  assert.ok(redirect, "||example.com^ の redirect ルールが必要");
  assert.equal(redirect.priority, 1);

  const allows = regexRulesFor(rules, "allow", "https://example.com/");
  assert.equal(allows.length, 1, "example.com の allow ルールが 1 つ必要");
  assert.equal(allows[0].priority, 2);
  assert.ok(matchesUrl(allows[0].condition.regexFilter, "http://www.example.com/"));
  assert.ok(!matchesUrl(allows[0].condition.regexFilter, "https://a.example.com/"), "a.example.com はブロック維持");
});

test("#4: 一時解除中は exact host allow に切り替わり、期限切れで消える", () => {
  const state = makeState({
    globalLevel: 3,
    escapeOverrides: { "shop.example.com": { maxLevel: 2, expiresAt: NOW + 60000 } },
  });

  const liveRules = buildRules(state, { blockedDomains: ["example.com"], now: NOW });
  const liveRedirect = redirectRuleFor(liveRules, "||example.com^");
  assert.ok(liveRedirect, "||example.com^ の redirect ルールが必要");
  assert.ok(!excludedDomains(liveRedirect).includes("shop.example.com"));
  assert.equal(regexRulesFor(liveRules, "allow", "https://shop.example.com/").length, 1);
  assert.equal(regexRulesFor(liveRules, "allow", "https://shop.example.com/")[0].priority, 2);

  const expiredRules = buildRules(state, { blockedDomains: ["example.com"], now: NOW + 60001 });
  assert.equal(
    regexRulesFor(expiredRules, "allow", "https://shop.example.com/").length,
    0,
    "期限切れ後は shop.example.com の allow を生成しない",
  );
});

test("#4: サイト別レベル上書きがある場合は除外ドメイン扱いになり allow を作らない", () => {
  const rules = buildRules(
    makeState({ globalLevel: 3, siteOverrides: { "shop.example.com": 1 } }),
    { blockedDomains: ["example.com"] },
  );

  const redirect = redirectRuleFor(rules, "||example.com^");
  assert.ok(redirect, "||example.com^ の redirect ルールが必要");
  assert.ok(excludedDomains(redirect).includes("shop.example.com"));
  assert.equal(regexRulesFor(rules, "allow", "https://shop.example.com/").length, 0);
});

test("#4: サイト別カスタム時は urlFilter ではなく exact host の regexFilter redirect になる", () => {
  const rules = buildRules(
    makeState({
      globalLevel: 1,
      siteCustomModes: { "shop.example.com": true },
      siteCustomSettings: { "shop.example.com": { imageRemove: true } },
    }),
    { blockedDomains: ["example.com"] },
  );

  assert.ok(
    !rules.some((rule) => rule.condition && rule.condition.urlFilter === "||shop.example.com^"),
    "exact host には urlFilter の ||host^ を作らない",
  );

  const exactRedirects = regexRulesFor(rules, "redirect", "https://shop.example.com/");
  assert.equal(exactRedirects.length, 1, "exact host の regexFilter redirect が必要");
  assert.ok(
    !matchesUrl(exactRedirects[0].condition.regexFilter, "https://a.shop.example.com/"),
    "サブドメインへ波及しない",
  );
});

test("#4: buildExactHostRegex は exact host だけを対象にする", () => {
  const regexFilter = DBShared.buildExactHostRegex("shop.example.com");

  for (const url of EXACT_SHOP_URLS) {
    assert.ok(matchesUrl(regexFilter, url), `対象であること: ${url}`);
  }
  for (const url of NON_EXACT_SHOP_URLS) {
    assert.ok(!matchesUrl(regexFilter, url), `対象外であること: ${url}`);
  }
});

test("#4: buildExactHostRegex は末尾ドット付き URL も exact host として扱う", () => {
  const regexFilter = DBShared.buildExactHostRegex("shop.example.com");

  for (const url of ["https://shop.example.com./", "https://shop.example.com.:8443/a"]) {
    assert.ok(matchesUrl(regexFilter, url), `対象であること: ${url}`);
  }
  assert.ok(!matchesUrl(regexFilter, "https://shop.example.com.evil.com/"), "evil.com は対象外であること");
});

test("#1: サイト別カスタムのあるホストは除外しても、そのサブドメインへのブロックは維持する", () => {
  const rules = buildRules(
    makeState({
      globalLevel: 3,
      classifierMode: "model",
      modelCaps: { "parent.example.com": 0 },
      siteCustomModes: { "parent.example.com": true },
      siteCustomSettings: { "parent.example.com": { imageRemove: true } },
    }),
    { blockedDomains: ["example.com"] },
  );

  const redirect = redirectRuleFor(rules, "||example.com^");
  assert.ok(redirect, "||example.com^ の redirect ルールが必要");
  assert.ok(
    excludedDomains(redirect).includes("parent.example.com"),
    "parent.example.com は除外ドメインとして扱う（child.parent.example.com を巻き込まない）",
  );

  const exactRedirects = regexRulesFor(rules, "redirect", "https://parent.example.com/");
  assert.equal(exactRedirects.length, 1, "parent.example.com の exact host redirect が必要");
  assert.ok(matchesUrl(exactRedirects[0].condition.regexFilter, "https://parent.example.com/"));
  assert.ok(
    !matchesUrl(exactRedirects[0].condition.regexFilter, "https://child.parent.example.com/"),
    "サブドメインへ波及しない",
  );
});

// --- PR #8: 後続指摘 #1 / #2 / #3 の回帰テスト --------------------------------

{
  // chrome.storage.local.set(patch) はトップレベルキーを置換するので、移行の各段階は
  // マージではなくトップレベル置換で再現する。
  function migratedState(data, patch) {
    return makeState(Object.assign({}, data, patch));
  }

  function entry(map, host) {
    return map && map[host];
  }

  function migrateLegacy(state, now) {
    const res = DBShared.migrateLegacyEscapes(state, now);
    if (res.changed && res.patch) Object.assign(state, res.patch);
    return res.changed;
  }

  test("#1: ベース判定はモデルキャップで潰さず、キャップは分類側だけで効かせる", () => {
    const capped = resolve(
      migratedState({ globalLevel: 3, classifierMode: "model" }, { modelCaps: { "example.com": 0 } }),
      "example.com",
    );
    assert.equal(capped.level, 0, "モデルキャップ中は level 0");
    assert.equal(capped.features.webglDisable, false, "キャップ中は webgl を無効化しない");

    const uncapped = resolve(migratedState({ globalLevel: 3, classifierMode: "model" }, {}), "example.com");
    assert.equal(uncapped.levelDriven, true, "キャップが無ければレベル駆動のまま");
    assert.equal(uncapped.level, 3);
  });

  test("#1: disabledSites と globalLevel 0 はモデルキャップの有無に関わらず level 0", () => {
    for (const modelCaps of [{ "example.com": 0 }, {}]) {
      const disabled = resolve(
        migratedState(
          { globalLevel: 3, classifierMode: "model", disabledSites: { "example.com": true } },
          { modelCaps },
        ),
        "example.com",
      );
      assert.equal(disabled.level, 0, "無効化サイトは level 0");

      const zero = resolve(migratedState({ globalLevel: 0, classifierMode: "model" }, { modelCaps }), "example.com");
      assert.equal(zero.level, 0, "globalLevel 0 は level 0");
    }
  });

  test("#2: nextExpiryTimestamp はモデルキャップ期限も含めて最も早い期限を返す", () => {
    assert.equal(
      DBShared.nextExpiryTimestamp({
        modelCaps: { "example.com": { level: 0, at: NOW - 100000 } },
        modelCapTtlMs: 600000,
        now: NOW,
      }),
      NOW + 500000,
    );

    assert.equal(
      DBShared.nextExpiryTimestamp({
        escapeOverrides: { "escape.example.com": { maxLevel: 2, expiresAt: NOW + 900000 } },
        modelCaps: { "example.com": { level: 0, at: NOW - 100000 } },
        modelCapTtlMs: 600000,
        now: NOW,
      }),
      NOW + 500000,
      "escape より早いモデルキャップ期限を優先する",
    );

    assert.equal(
      DBShared.nextExpiryTimestamp({
        escapeOverrides: { "escape.example.com": { maxLevel: 2, expiresAt: NOW - 1000 } },
        modelCaps: { "example.com": { level: 0, at: NOW - 600000 } },
        modelCapTtlMs: 600000,
        now: NOW,
      }),
      null,
      "全期限が過去なら null",
    );
  });

  test("#2: モデルキャップの期限切れ・削除で DNR のブロックが復元される", () => {
    const capped = buildRules(
      makeState({ globalLevel: 3, classifierMode: "model", modelCaps: { "example.com": 0 } }),
      { blockedDomains: ["example.com"] },
    );
    assert.equal(capped.length, 0, "キャップ中は DNR ルールを作らない");

    const restored = buildRules(
      makeState({ globalLevel: 3, classifierMode: "model", modelCaps: {} }),
      { blockedDomains: ["example.com"] },
    );
    assert.ok(
      redirectRuleFor(restored, "||example.com^"),
      "キャップ削除後に ||example.com^ の redirect が復元される",
    );
  });

  test("#3: Prompt 51 形式（期限内）を escapeOverrides の新形式へ移行する", () => {
    const state = migratedState(
      {
        globalLevel: 3,
        siteOverrides: { "example.com": 3 },
        siteCustomModes: { "example.com": true },
        siteCustomSettings: { "example.com": { mono: true, imageRemove: false } },
        siteOverrideExpiry: { "example.com": NOW + 60000 },
        escapeOverrides: { "example.com": { expiresAt: NOW + 60000 } },
      },
      {},
    );

    assert.equal(migrateLegacy(state, NOW), true, "移行が走ること");
    assert.equal(entry(state.siteCustomModes, "example.com"), undefined);
    assert.equal(entry(state.siteCustomSettings, "example.com"), undefined);
    assert.equal(entry(state.siteOverrideExpiry, "example.com"), undefined);
    assert.equal(entry(state.siteOverrides, "example.com"), 3, "siteOverrides は据え置き");
    assert.deepEqual({ ...entry(state.escapeOverrides, "example.com") }, { maxLevel: 2, expiresAt: NOW + 60000, restored: true });

    const during = resolve(state, "example.com", NOW);
    assert.equal(during.escaped, true);
    assert.equal(during.level, 2);

    const after = resolve(state, "example.com", NOW + 60001);
    assert.equal(after.escaped, false, "期限切れで自動復元する");
    assert.equal(after.level, 3);
  });

  test("#3: Prompt 51 形式（期限後）は移行と同時に復元される", () => {
    const state = migratedState(
      {
        globalLevel: 3,
        siteOverrides: { "example.com": 3 },
        siteCustomModes: { "example.com": true },
        siteCustomSettings: { "example.com": { mono: true, imageRemove: false } },
        siteOverrideExpiry: { "example.com": NOW + 60000 },
        escapeOverrides: { "example.com": { expiresAt: NOW + 60000 } },
      },
      {},
    );

    assert.equal(migrateLegacy(state, NOW + 60001), true, "期限切れの旧形式も移行する");
    assert.equal(entry(state.siteCustomModes, "example.com"), undefined);
    assert.equal(entry(state.siteCustomSettings, "example.com"), undefined);
    assert.equal(entry(state.siteOverrideExpiry, "example.com"), undefined);
    assert.equal(entry(state.escapeOverrides, "example.com"), undefined);

    const restored = resolve(state, "example.com", NOW + 60001);
    assert.equal(restored.escaped, false);
    assert.equal(restored.level, 3);
  });

  test("#3: Prompt 54+ の prev バックアップからカスタム設定を復元する", () => {
    const state = migratedState(
      {
        globalLevel: 3,
        siteCustomModes: { "example.com": true },
        siteCustomSettings: { "example.com": { mono: true, imageRemove: false } },
        escapeOverrides: {
          "example.com": {
            expiresAt: NOW + 60000,
            prev: { has: true, mode: true, settings: { mono: true, imageRemove: true } },
          },
        },
      },
      {},
    );

    assert.equal(migrateLegacy(state, NOW), true, "移行が走ること");
    assert.equal(entry(state.siteCustomSettings, "example.com").imageRemove, true, "prev の設定を復元する");
    assert.deepEqual({ ...entry(state.escapeOverrides, "example.com") }, { maxLevel: 2, expiresAt: NOW + 60000, restored: true });

    const during = resolve(state, "example.com", NOW);
    assert.equal(during.escaped, true);
    assert.ok(during.level <= 2, "脱出中はレベルを緩めるだけ");
    assert.equal(during.features.imageRemove, false);

    const after = resolve(state, "example.com", NOW + 60001);
    assert.equal(after.escaped, false);
    assert.equal(after.level, 3);
    assert.equal(after.features.imageRemove, true, "期限切れで復元した設定が効く");
  });

  test("#3: Pre-Prompt 51 形式は siteOverrides と escapeOverrides を破棄する", () => {
    const state = migratedState(
      {
        globalLevel: 3,
        siteOverrides: { "example.com": 2 },
        escapeOverrides: { "example.com": { expiresAt: NOW - 1000 } },
      },
      {},
    );

    assert.equal(migrateLegacy(state, NOW), true);
    assert.equal(entry(state.siteOverrides, "example.com"), undefined);
    assert.equal(entry(state.escapeOverrides, "example.com"), undefined);
  });

  test("#3: 新形式の escapeOverrides は siteCustomModes があっても変更しない", () => {
    const state = migratedState(
      {
        globalLevel: 3,
        siteOverrides: { "example.com": 3 },
        siteCustomModes: { "example.com": true },
        escapeOverrides: { "example.com": { maxLevel: 2, expiresAt: NOW + 60000 } },
      },
      {},
    );

    assert.equal(migrateLegacy(state, NOW), false, "新形式は移行しない");
    assert.deepEqual(state.escapeOverrides, { "example.com": { maxLevel: 2, expiresAt: NOW + 60000 } });
    assert.deepEqual(state.siteCustomModes, { "example.com": true });
    assert.deepEqual(state.siteOverrides, { "example.com": 3 });
  });
}
