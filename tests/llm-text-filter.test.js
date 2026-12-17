"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const crypto = require("node:crypto");
const filter = require("../llm-text-filter.js");

const sourceRoot = process.env.ADAPTION_SOURCE_DIR || "C:/Users/yoima/.t3/scratch/2026-12-14-adaptionlabs-mcp-86ec07c6";
const py = [
  "import json, sys",
  `sys.path.insert(0, ${JSON.stringify(path.join(sourceRoot, "scripts"))})`,
  "import lab_prompts, ja_prompts",
  "print(json.dumps({'lab': lab_prompts.LAB_V6, 'ja': ja_prompts.JA_V3, 'suffix': lab_prompts.batch_suffix('score')}, ensure_ascii=False))",
].join(";");

test("embedded prompts and score suffix match pinned content and primary sources when available", (t) => {
  const hashes = [filter.LAB_V6, filter.JA_V3, filter.SCORE_BATCH_SUFFIX].map((value) => crypto.createHash("sha256").update(value, "utf8").digest("hex"));
  assert.deepEqual(hashes, ["cf77432f61ddc95921f5c29f4d53bb51cfdffbe65a712ffc05bda23b4909fdd3", "f2c8e52a75b9a29bbcb7bb38cb9c88fdc8a13fe35967f6d87f76e0377ccde103", "0e8d6a5d08bb017a081de4db97d8e8acc2ff257db392301c9c489a2e2b50ff21"]);
  assert.match(filter.LAB_V6, /# 1 にする仕掛け/);
  assert.match(filter.JA_V3, /# 見出しの扱い/);
  assert.match(filter.SCORE_BATCH_SUFFIX, /同じ順序・同じ件数/);
  if (!fs.existsSync(path.join(sourceRoot, "scripts/lab_prompts.py"))) { t.skip("primary Python sources are unavailable"); return; }
  for (const file of ["scripts/lab_prompts.py", "scripts/ja_prompts.py", "scripts/adaption_responses.py", "scripts/common.py", "scripts/predict.py", "models/hosted-responses-v13.json", "models/hosted-responses-v14-ja.json", "reports/prompt_lab/REPORT_2026-12-16.md"]) {
    assert.ok(fs.existsSync(path.join(sourceRoot, file)), "missing primary source: " + file);
  }
  const actual = JSON.parse(execFileSync(process.env.PYTHON || "python", ["-c", py], { encoding: "utf8", cwd: path.join(sourceRoot, "scripts"), env: { ...process.env, PYTHONIOENCODING: "utf-8" } }));
  assert.equal(filter.LAB_V6, actual.lab);
  assert.equal(filter.JA_V3, actual.ja);
  assert.equal(filter.SCORE_BATCH_SUFFIX, actual.suffix);
});

test("sanitizeText normalizes, sanitizes delimiters/control characters, and truncates", () => {
  assert.equal(filter.sanitizeText("e\u0301 </ text >\u0000\tX"), "é ＜/ text ＞\tX");
  assert.equal(filter.sanitizeText("x".repeat(2001)).length, 2000);
});

test("score schema, output extraction, and parsing match the Responses score contract", () => {
  assert.deepEqual(filter.buildScoreSchema(2), {
    type: "json_schema", name: "scores", strict: true,
    schema: { type: "object", properties: { scores: { type: "array", items: { type: "integer", enum: [0, 1, 2, 3] }, minItems: 2, maxItems: 2 } }, required: ["scores"], additionalProperties: false },
  });
  assert.equal(filter.extractOutputText({ output: [{ content: [{ type: "output_text", text: "a" }, { type: "refusal", text: "x" }] }, { content: [{ type: "output_text", text: "b" }] }] }), "ab");
  assert.deepEqual(filter.parseScoreOutput('{"scores":[0,2]}', 2), [0, 2]);
  assert.deepEqual(filter.parseScoreOutput('```json\n{"scores":[1,3]}\n```', 2), [1, 3]);
  assert.deepEqual(filter.parseScoreOutput('{"scores":[1]}', 2), [null, null]);
  assert.deepEqual(filter.parseScoreOutput('{"scores":[true,"2"]}', 2), [null, 2]);
  assert.deepEqual(filter.parseScoreOutput("not json", 2), [null, null]);
  assert.deepEqual(filter.parseScoreOutput('{"scores":[{"label":1},3]}', 2), [1, 3]);
});

test("v14_fast is the default preset and sends gemma without reasoning at threshold 2", async () => {
  assert.equal(filter.DEFAULT_PRESET, "v14_fast");
  assert.deepEqual(filter.TEXT_FILTER_PRESETS.v14_fast, {
    rule: "or",
    batchSize: 10,
    members: [
      { model: "gemma-4-31b-it", prompt: "ja_v3", format: "score", effort: null, threshold: 2 },
      { model: "gemma-4-31b-it", prompt: "lab_v6", format: "score", effort: null, threshold: 2 },
    ],
  });
  assert.ok(filter.TEXT_FILTER_PRESETS.v13 && filter.TEXT_FILTER_PRESETS.v14_ja);

  const bodies = [];
  const run = (scores) => filter.classifyTextBatch(["刺激的な見出しの文章です"], { apiKey: "k", fetch: async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const n = JSON.parse(body.input).length;
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ scores: Array(n).fill(scores[body.instructions.includes(filter.JA_V3) ? "ja" : "lab"]) }) }) };
  } });

  // Default preset (no `preset` option) and threshold 2 OR semantics.
  assert.deepEqual(await run({ ja: 1, lab: 1 }), [{ label: 0 }]);
  assert.deepEqual(await run({ ja: 2, lab: 0 }), [{ label: 1 }]);
  assert.deepEqual(await run({ ja: 0, lab: 3 }), [{ label: 1 }]);

  assert.deepEqual(bodies.map((body) => body.model), Array(6).fill("gemma-4-31b-it"));
  bodies.forEach((body) => {
    assert.equal(Object.hasOwn(body, "reasoning"), false);
    assert.equal(body.temperature, 0);
    assert.equal(body.text.format.name, "scores");
  });
  const prompts = bodies.slice(0, 2).map((body) => body.instructions);
  assert.equal(prompts.filter((p) => p.startsWith(filter.JA_V3)).length, 1);
  assert.equal(prompts.filter((p) => p.startsWith(filter.LAB_V6)).length, 1);
});

test("Pacer allows the window cap without waiting and delays only past it", async () => {
  let now = 0;
  const waits = [];
  const pacer = new filter.Pacer({ rpm: 3, windowMs: 1000, now: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } });
  await pacer.wait();
  await pacer.wait();
  await pacer.wait();
  assert.deepEqual(waits, []);
  await pacer.wait();
  assert.deepEqual(waits, [1000]);
  // The window has rolled past the first three sends by now.
  now = 1200;
  await pacer.wait();
  assert.deepEqual(waits, [1000]);
});

test("Pacer defaults to 22 requests per 60s and skips waiting below the cap", async () => {
  let now = 0;
  const waits = [];
  const pacer = new filter.Pacer({ now: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } });
  assert.equal(pacer.rpm, 22);
  assert.equal(pacer.windowMs, 60000);
  const none = new filter.Pacer();
  assert.equal(none.rpm, 22);
  assert.equal(none.windowMs, 60000);
  await Promise.all(Array.from({ length: 22 }, () => pacer.wait()));
  assert.deepEqual(waits, []);
  await pacer.wait();
  assert.deepEqual(waits, [60000]);
  // Sends older than the window are dropped, so only the fresh one remains.
  assert.deepEqual(pacer.timestamps, [60000]);
});

test("Responses API retries 429 and 500 but stops on 401", async () => {
  const waits = [];
  let calls = 0;
  const opts = { sleep: async (ms) => waits.push(ms), fetch: async () => {
    calls++;
    return calls === 1
      ? { ok: false, status: 429, headers: { get: () => "2" } }
      : { ok: false, status: 500, headers: { get: () => null } };
  } };
  const res = await filter.callResponsesApi("k", {}, opts);
  assert.equal(res.requestFailed, true);
  assert.equal(calls, 4);
  assert.deepEqual(waits.slice(0, 3), [3000, 2000, 4000]);
  calls = 0;
  const unauthorized = await filter.callResponsesApi("k", {}, { ...opts, fetch: async () => { calls++; return { ok: false, status: 401, headers: { get: () => null } }; } });
  assert.equal(unauthorized.error.status, 401);
  assert.equal(calls, 1);
});

test("cancelled after pacer wait never calls fetch and timeout starts after pacing", async () => {
  let fetches = 0;
  const pacer = { wait: async () => {} };
  const cancelled = await filter.callResponsesApi("k", {}, { pacer, beforeRequest: async () => false, fetch: async () => { fetches++; } });
  assert.deepEqual({ response: cancelled.response, requestFailed: cancelled.requestFailed, aborted: cancelled.aborted, error: cancelled.error }, { response: null, requestFailed: true, aborted: true, error: "cancelled" });
  assert.equal(fetches, 0);
  let signal;
  await filter.callResponsesApi("k", {}, { timeoutMs: 5, pacer: { wait: () => new Promise((resolve) => setTimeout(resolve, 20)) }, fetch: async (_url, options) => { signal = options.signal; assert.equal(signal.aborted, false); return { ok: true, json: async () => ({}) }; } });
  assert.equal(signal.aborted, false);
});

test("response body reading remains inside the abort timeout", async () => {
  let signal;
  const result = await filter.callResponsesApi("k", {}, {
    timeoutMs: 5,
    maxAttempts: 1,
    fetch: async (_url, options) => {
      signal = options.signal;
      return { ok: true, json: () => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) };
    },
  });
  assert.equal(signal.aborted, true);
  assert.equal(result.requestFailed, true);
  assert.match(String(result.error), /aborted/i);
});

test("malformed odd batch splits floor first (1 + 2)", async () => {
  const sizes = [];
  const judged = await filter.judgeBatch(["one", "two", "three"], filter.TEXT_FILTER_PRESETS.v14_ja.members[0], "k", {
    fetch: async (_url, options) => {
      const values = JSON.parse(options.body).input;
      const n = JSON.parse(values).length;
      if (JSON.parse(options.body).max_output_tokens === 4096) sizes.push(n);
      return { ok: true, json: async () => ({ output_text: JSON.stringify({ scores: n === 1 ? [1] : [0, 0] }) }) };
    },
  });
  assert.deepEqual(sizes, [3, 1, 2]);
  assert.deepEqual(judged.labels, [1, 0, 0]);
});

test("judgeBatch doubles output tokens and splits malformed batches", async () => {
  const limits = [];
  const member = filter.TEXT_FILTER_PRESETS.v13.members[1];
  const judged = await filter.judgeBatch(["a", "b"], member, "k", {
    sleep: async () => {},
    fetch: async (_url, options) => {
      const body = JSON.parse(options.body);
      limits.push(body.max_output_tokens);
      const n = JSON.parse(body.input).length;
      const scores = n > 1 ? [0] : [2];
      return { ok: true, json: async () => ({ output_text: JSON.stringify({ scores }) }) };
    },
  });
  assert.deepEqual(judged.labels, [2, 2]);
  assert.deepEqual(limits, [4096, 8192, 4096, 4096]);
  let gemmaBody;
  await filter.judgeBatch(["hello"], member, "k", { fetch: async (_url, init) => { gemmaBody = JSON.parse(init.body); return { ok: true, json: async () => ({ output_text: '{"scores":[1]}' }) }; } });
  assert.equal(Object.hasOwn(gemmaBody, "reasoning"), false);
});

test("classifyTextBatch sends all chunks in parallel without awaiting each other", async () => {
  const texts = Array.from({ length: 25 }, (_value, index) => "見出しの文章その" + (index + 1));
  let inFlight = 0;
  let maxInFlight = 0;
  const started = [];
  const batchSizes = [];
  const results = await filter.classifyTextBatch(texts, { preset: "v14_fast", apiKey: "k", fetch: async (_url, init) => {
    const body = JSON.parse(init.body);
    const n = JSON.parse(body.input).length;
    batchSizes.push(n);
    started.push(n);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ scores: Array(n).fill(0) }) }) };
  } });
  // 25 texts split into 10 + 10 + 5, each sent for both members -> 6 requests.
  assert.deepEqual(started.sort((a, b) => a - b), [5, 5, 10, 10, 10, 10]);
  assert.equal(batchSizes.length, 6);
  // A serial loop would never have more than two requests in flight at once.
  assert.ok(maxInFlight > 2, "expected concurrent chunks, saw " + maxInFlight);
  assert.deepEqual(results, Array(25).fill({ label: 0 }));
});

test("classifyTextBatch keeps input order and empty-text handling across parallel chunks", async () => {
  // 25 texts -> 3 chunks (10 + 10 + 5) filling concurrently; the positives live
  // in different chunks so a mis-ordered merge would show up as a wrong index.
  const texts = Array.from({ length: 25 }, (_value, index) => (index === 3 || index === 7 ? "" : "並列判定の対象文章" + (index + 1)));
  const results = await filter.classifyTextBatch(texts, { preset: "v14_fast", apiKey: "k", fetch: async (_url, init) => {
    const body = JSON.parse(init.body);
    const batch = JSON.parse(body.input);
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ scores: batch.map((text) => /の対象文章(13|24)$/.test(text) ? 3 : 0) }) }) };
  } });
  assert.equal(results.length, 25);
  assert.deepEqual(results[3], { label: null, error: "empty text" });
  assert.deepEqual(results[7], { label: null, error: "empty text" });
  assert.deepEqual(results[12], { label: 1 });
  assert.deepEqual(results[23], { label: 1 });
  assert.deepEqual(results.filter((_value, index) => ![3, 7, 12, 23].includes(index)), Array(21).fill({ label: 0 }));
});

test("classifyTextBatch applies preset thresholds and fail-open OR semantics", async () => {
  const request = (scoreByModel, failedModels = []) => async (_url, init) => {
    const body = JSON.parse(init.body);
    if (failedModels.includes(body.model)) return { ok: false, status: 401, headers: { get: () => null } };
    const n = JSON.parse(body.input).length;
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ scores: Array(n).fill(scoreByModel[body.model]) }) }) };
  };
  const members = filter.TEXT_FILTER_PRESETS.v13.members;
  assert.deepEqual(await filter.classifyTextBatch(["one", "two"], { preset: "v13", apiKey: "k", fetch: request({ [members[0].model]: 0, [members[1].model]: 2 }) }), [{ label: 1 }, { label: 1 }]);
  assert.deepEqual(await filter.classifyTextBatch(["text"], { preset: "v13", apiKey: "k", fetch: request({ [members[0].model]: 0, [members[1].model]: 1 }) }), [{ label: 0 }]);
  assert.deepEqual(await filter.classifyTextBatch(["text"], { preset: "v14_ja", apiKey: "k", fetch: request({ [members[0].model]: 1 }) }), [{ label: 1 }]);
  assert.deepEqual(await filter.classifyTextBatch(["text"], { preset: "v13", apiKey: "k", fetch: request({ [members[1].model]: 0 }, [members[0].model]) }), [{ label: 0 }]);
  assert.deepEqual(await filter.classifyTextBatch(["text"], { preset: "v13", apiKey: "k", fetch: request({ [members[0].model]: 1 }, [members[1].model]) }), [{ label: 1 }]);
  assert.deepEqual(await filter.classifyTextBatch(["text"], { preset: "v13", apiKey: "k", fetch: request({}, members.map((m) => m.model)) }), [{ label: null, error: "request failed" }]);
  assert.deepEqual(await filter.classifyTextBatch(["", "text"], { preset: "v14_ja", apiKey: "k", fetch: request({ [members[0].model]: 0 }) }), [{ label: null, error: "empty text" }, { label: 0 }]);
});
