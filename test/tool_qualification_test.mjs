import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AUTO_HOUR_MS, orderAutoCandidates, probeQuotaHealth } from "../src/router/auto.js";
import { AUTO_RESERVE_MODEL, MARKET_CHAINS } from "../src/router/chains.js";
import { createMetricsStore } from "../src/router/metrics.js";
import { rankCandidates } from "../src/router/pareto.js";
import { applyToolQualification, QUALIFICATION_FRESH_MS, QUALIFICATION_PERIOD_MS as period,
  readQualification, runToolQualification, selectQualificationCandidates } from "../src/router/qualification.js";
import { CANARY_MAX_TOKENS, probeTool } from "../src/router/tool-canary.js";

const now = Math.floor(Date.now() / period) * period + 120_000;
const chains = Object.values(MARKET_CHAINS);
const [auto, budget, plus] = chains;
const quote = (id, score = 57, prompt = 0.4, completion = 0.2) => ({ modelId: id, score,
  prompt, completion, effectiveBlended: (prompt + completion) / 2 });
const sol = quote("oai/gpt-6.2-sol");
const astra = quote("az/gpt-6.2-astra", 59.9, 0.2, 0.12);
const luna = quote(AUTO_RESERVE_MODEL, 28, 0.02, 0.01);
const enabled = (chain, at) => ({ status: "ok", bid: chain.bid, probedAt: at });
const book = (chain, models, at) => ({ chain, snapshot: { models },
  quota: { results: Object.fromEntries(models.map(m => [m.modelId, enabled(chain, at)])) } });
const books = (models, at = now) => chains.map(chain => book(chain, models, at));

function fixture(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const migrations = new URL("../migrations/", import.meta.url);
  for (const migration of readdirSync(migrations).filter(file => file.endsWith(".sql")).sort()) {
    sql.exec(readFileSync(new URL(migration, migrations), "utf8"));
  }
  const prepare = query => {
    // D1 binds ?NNN positionally; Node's adapter uses named keys for those bindings.
    const statement = sql.prepare(query.replace(/\?(\d+)/g, (_, n) => `:v${n}`));
    return {
      bind: (...values) => {
        const named = Object.fromEntries(values.map((v, i) => [`v${i + 1}`, v]));
        return { first: async () => statement.get(named) ?? null,
          all: async () => ({ results: statement.all(named) }), run: async () => statement.run(named) };
      }
    };
  };
  const env = { ROUTING_DB: { prepare }, INFERHUB_API_KEY: "fixture-only", AUTO_TOOL_QUALIFICATION: "1" };
  const record = (at, status, provider = "inferhub-auto", id = sol.modelId) => {
    sql.prepare("INSERT INTO routing_attempts (ts, requested_model, model, ok, status, provider) " +
      "VALUES (datetime(?, 'unixepoch'), 'infered/auto', ?, 0, ?, ?)").run(at / 1000, id, status, provider);
  };
  return { env, record };
}

function reply(request, { label = request.model, bad = false, terminal = true, header, truncated = false } = {}) {
  const [_, ticket, revision] = request.messages.at(-1).content.match(/ticket (AUTO-[\da-f]+), revision (\d+)/);
  const args = JSON.stringify({ ticket, revision: Number(revision), dry_run: !bad });
  const name = "record_fixture";
  if (!request.stream) return Response.json({ model: label,
    choices: [{ message: { tool_calls: [{ function: { name, arguments: args } }] }, finish_reason: truncated ? "length" : "tool_calls" }] },
    { headers: header });
  const events = [
    { model: label, choices: [{ delta: { tool_calls: [{ index: 0, type: "function", function: { name: name.slice(0, 6), arguments: args.slice(0, 13) } }] } }] },
    { model: label, choices: [{ delta: { tool_calls: [{ index: 0, function: { name: name.slice(6), arguments: args.slice(13) } }] }, finish_reason: terminal ? "tool_calls" : null }] },
    ...(terminal ? [{ model: label, choices: [], usage: { completion_tokens: 24 } }, "[DONE]"] : [])
  ];
  return new Response(events.map(x => `data: ${typeof x === "string" ? x : JSON.stringify(x)}\r\n\r\n`).join("") + ": keepalive\r\n\r\n",
    { headers: { "content-type": "text/event-stream", ...header } });
}

const rank = async (env, models, at, chain = auto, bid, open, stale = false) => {
  const evidence = await readQualification(env.ROUTING_DB, at);
  const prepared = applyToolQualification({ models, stale }, evidence, at);
  return orderAutoCandidates(prepared.models, chain, bid, open, true).map(m => m.modelId);
};

test("idle passes deduplicate all three lanes and concurrent ticks; only three independent pairs promote", async t => {
  const { env } = fixture(t);
  const live = books([sol, luna]);
  const calls = [];
  const upstream = async (_, { body, headers }) => {
    const req = JSON.parse(body);
    calls.push(req.stream);
    assert.equal(req.model, sol.modelId);
    assert.equal(req.max_tokens, CANARY_MAX_TOKENS);
    assert.equal(headers["x-max-output-price"], String(budget.bid));
    return reply(req);
  };
  assert.equal(await runToolQualification({ ...env, AUTO_TOOL_QUALIFICATION: "0" }, live, now, upstream), null);
  const first = await Promise.all([1, 2, 3].map(() => runToolQualification(env, live, now, upstream)));
  assert.equal(first.filter(Boolean).length, 1);
  assert.equal(first.find(Boolean).probes, 2);
  assert.deepEqual(await rank(env, [sol, luna], now), [luna.modelId, sol.modelId]);
  await runToolQualification(env, live, now + period, upstream);
  assert.equal((await rank(env, [sol, luna], now + period))[0], luna.modelId);
  await runToolQualification(env, books([sol, luna], now + 2 * period), now + 2 * period, upstream);
  assert.deepEqual(calls, [true, false, true, false, true, false]);
  const at = now + 2 * period;
  for (const chain of chains) assert.deepEqual(await rank(env, [luna, sol], at, chain), [sol.modelId, luna.modelId]);
  assert.equal((await rank(env, [sol, luna], at, auto, 0.49))[0], luna.modelId);
  assert.equal((await rank(env, [sol, luna], at, auto, 1, m => m.modelId === sol.modelId))[0], luna.modelId);
  assert.equal((await rank(env, [sol, luna], at, auto, 1, undefined, true))[0], luna.modelId);
  assert.equal((await rank(env, [sol, luna], at + QUALIFICATION_FRESH_MS))[0], luna.modelId);
  const qualified = applyToolQualification({ models: [luna, sol] }, await readQualification(env.ROUTING_DB, at), at);
  const candidates = rankCandidates({ model: auto.model, metricsStore: createMetricsStore(),
    autoSnapshot: { ...qualified, toolPolicy: true } });
  assert.equal(candidates[0].modelId, sol.modelId);
  assert.equal(candidates[0].maxOutputPrice, budget.bid);
  assert.equal(candidates[1].maxOutputPrice, auto.bid);
});

test("a real Auto failure revokes earlier pairs; malformed and 429 probes reset; fresh pairs restore", async t => {
  const { env, record } = fixture(t);
  let fault;
  const upstream = async (_, { body }) => typeof fault === "number" ? new Response(null, { status: fault }) :
    reply(JSON.parse(body), { bad: fault === "wrong tool arguments" });
  const qualify = i => runToolQualification(env, books([sol, luna], now + i * period), now + i * period, upstream);
  for (let i = 0; i < 3; i++) await qualify(i);
  const failed = now + 2 * period + 2000;
  record(failed, 400); // Caller payload, not model health.
  record(failed, 503, "official"); // Different provider, not the tested path.
  assert.equal((await rank(env, [sol, luna], failed))[0], sol.modelId);
  record(failed, 503);
  assert.equal((await rank(env, [sol, luna], failed))[0], luna.modelId);
  for (let i = 3; i < 6; i++) {
    await qualify(i);
    assert.equal((await rank(env, [sol, luna], now + i * period))[0], i === 5 ? sol.modelId : luna.modelId);
  }
  fault = 402;
  const paused = await qualify(6);
  assert.equal(paused.paused, "http_402");
  assert.equal(paused.probes, 1);
  assert.equal((await rank(env, [sol, luna], now + 6 * period))[0], sol.modelId);
  fault = "wrong tool arguments";
  const broken = await qualify(7);
  assert.equal(broken.results[0].outcomes[0].verdict, "bad_tool_call");
  assert.equal((await rank(env, [sol, luna], now + 7 * period))[0], luna.modelId);
  fault = 429;
  const limited = await qualify(8);
  assert.equal(limited.results[0].outcomes[0].verdict, "http_429");
  assert.equal(limited.results[0].cleanPairs, 0);
  fault = null;
  for (let i = 9; i < 12; i++) await qualify(i);
  assert.equal((await rank(env, [sol, luna], now + 11 * period))[0], sol.modelId);
});

test("selection explores and maintains inside the cheapest eligible bid; no spend for stale or empty markets", async t => {
  const { env } = fixture(t);
  const expensive = quote("cx/gpt-6.2-sol", 57, 3.01);
  const outside = quote("oai/gpt-6.2-astra", 59.9, 0.1, 0.9);
  const models = [sol, astra, luna, expensive, outside];
  const budgetBook = book(budget, models, now);
  budgetBook.quota.results[sol.modelId].status = "refused";
  const staleBook = book(plus, [quote("cx/gpt-6.1-terra")], now);
  staleBook.snapshot.stale = true;
  const selection = selectQualificationCandidates([budgetBook, book(auto, models, now), staleBook], {}, now);
  assert.deepEqual(selection.map(m => [m.modelId, m.bid]), [[astra.modelId, budget.bid], [sol.modelId, auto.bid]]);
  assert.deepEqual(await runToolQualification(env, [], now, () => assert.fail("idle tick must not spend")),
    { at: now, tick: Math.floor(now / period), probes: 0, paused: null, results: [] });
  const observed = [];
  for (let i = 1; i <= 3; i++) {
    const at = now + i * period;
    const summary = await runToolQualification(env, books([luna, sol, astra], at), at, async (_, { body }) => {
      const req = JSON.parse(body);
      observed.push(req.model);
      return reply(req);
    });
    assert.equal(summary.probes, 4);
  }
  assert.equal(observed.length, 12);
  const at = now + 3 * period;
  // Pin elapsed observations for a deterministic price-vs-speed comparison.
  const evidence = await readQualification(env.ROUTING_DB, at);
  for (const entry of Object.values(evidence.models)) for (const sample of entry.pairs) sample.ms = 500;
  const ranked = applyToolQualification({ models: [sol, astra, luna] }, evidence, at);
  assert.deepEqual(orderAutoCandidates(ranked.models, auto, auto.bid, undefined, true).map(m => m.modelId),
    [astra.modelId, luna.modelId, sol.modelId]);
});

test("tool selection requires fresh successful enablement at the exact lane bid", () => {
  const ok = enabled(budget, now);
  const cases = {
    missing: undefined,
    unmeasured: { status: "ok", bid: budget.bid },
    legacy: { status: "ok", probedAt: now },
    stale: { ...ok, probedAt: now - AUTO_HOUR_MS - 1 },
    future: { ...ok, probedAt: now + 1 },
    otherBid: { ...ok, bid: auto.bid },
    refused: { ...ok, status: "refused" },
    emptyBook: { ...ok, status: "quota" },
    throttled: { ...ok, status: "capacity" },
    unknown: { ...ok, status: "unknown" },
    superseded: { ...ok, probedAt: now - period, attemptedAt: now }
  };
  const select = proof => selectQualificationCandidates([{ chain: budget, snapshot: { models: [sol] },
    quota: { results: { [sol.modelId]: proof } } }], {}, now).map(m => [m.modelId, m.bid]);
  for (const [label, proof] of Object.entries(cases)) assert.deepEqual(select(proof), [], label);
  assert.deepEqual(select(ok), [[sol.modelId, budget.bid]]);
  assert.deepEqual(select({ ...ok, probedAt: now - period }), [[sol.modelId, budget.bid]], "rotation can carry a fresh 200 forward");
});

test("scheduled tool spending follows the cheap probe through refusal, recovery and transport failure", async t => {
  const { env } = fixture(t);
  const calls = [];
  let cheapStatus;
  const upstream = async (_, { body, headers }) => {
    const request = JSON.parse(body);
    assert.equal(request.model, sol.modelId);
    assert.equal(headers["x-max-output-price"], String(budget.bid));
    if (request.max_tokens === 8) {
      calls.push("cheap");
      if (cheapStatus === null) throw new Error("upstream disconnected");
      return new Response(null, { status: cheapStatus });
    }
    calls.push(request.stream ? "stream" : "json");
    return reply(request);
  };
  for (const [i, [status, expected]] of [[403, 0], [200, 2], [null, 0], [429, 0], [200, 2]].entries()) {
    cheapStatus = status;
    const at = now + i * period;
    const quota = await probeQuotaHealth(env, [sol], upstream, at, budget);
    if (status === null) assert.equal(quota.results[sol.modelId].status, "ok", "serving still retains the prior verdict");
    const summary = await runToolQualification(env, [{ chain: budget, snapshot: { models: [sol] }, quota }], at, upstream);
    assert.equal(summary.probes, expected, `cheap status ${status}`);
    assert.deepEqual(calls.splice(0), expected ? ["cheap", "stream", "json"] : ["cheap"]);
  }
});

test("the canary rejects wrong relays, broken tool arguments, truncation, keepalives and oversized bodies", async t => {
  const { env } = fixture(t);
  const call = (stream, response) => probeTool(env, { modelId: sol.modelId, bid: 0.5, stream },
    async (_, { body }) => response(JSON.parse(body)), { timeoutMs: 30 });
  assert.equal((await call(true, r => reply(r))).verdict, "ok");
  assert.equal((await call(false, r => reply(r))).verdict, "ok");
  assert.equal((await call(true, r => reply(r, { label: "az/gpt-6.2-sol" }))).verdict, "identity_mismatch");
  assert.equal((await call(false, r => reply(r, { label: "gpt-6.2-sol" }))).verdict, "unverified_identity");
  assert.equal((await call(false, r => reply(r, { label: "gpt-6.2-sol", header: { "x-inferhub-model": sol.modelId } }))).verdict, "ok");
  assert.equal((await call(false, r => reply(r, { truncated: true }))).verdict, "protocol_error");
  assert.equal((await call(false, r => reply(r, { bad: true }))).verdict, "bad_tool_call");
  assert.equal((await call(true, r => reply(r, { terminal: false }))).verdict, "protocol_error");
  assert.equal((await call(false, () => new Response("a".repeat(33 * 1024)))).verdict, "protocol_error");
  let cancelled = false;
  const holdOpen = () => new Response(new ReadableStream({ start: c => c.enqueue(new TextEncoder().encode(": pulse\n\n")),
    cancel: () => { cancelled = true; } }), { headers: { "content-type": "text/event-stream" } });
  // The stub ignores fetch's signal; we still cancel a stalled body reader.
  assert.equal((await call(true, holdOpen)).verdict, "timeout");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);
});
