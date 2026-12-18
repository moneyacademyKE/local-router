import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AUTO_HEARTBEAT_MS, AUTO_HOUR_MS, QUOTA_PROBE_CAP, getAutoSnapshot, runHeartbeat } from "../src/router/auto.js";
import { AUTO_BUDGET_MODEL, AUTO_MODEL, AUTO_PLUS_MODEL, AUTO_RESERVE_MODEL, MARKET_CHAINS } from "../src/router/chains.js";

const first = Date.UTC(2026, 0, 1, 0, 2);
const chain = MARKET_CHAINS[AUTO_MODEL];
const ids = Array.from({ length: QUOTA_PROBE_CAP + 1 }, (_, i) => `lab/model-${i}`);

function fixture() {
  const rows = new Map();
  return {
    rows,
    env: {
      INFERHUB_API_KEY: "offline-fixture",
      INFERHUB_BASE_URL: "https://market.invalid/v1",
      ROUTING_DB: {
        prepare(sql) {
          const read = /WHERE id = '([^']+)'/.exec(sql)?.[1];
          const write = /VALUES \('([^']+)'/.exec(sql)?.[1];
          return { bind: (hour, payload) => ({
            first: async () => rows.get(read) || null,
            all: async () => ({ results: [] }),
            run: async () => { assert.ok(write, sql); rows.set(write, { hour, payload }); }
          }) };
        }
      }
    },
    seed(now, models) {
      for (const c of Object.values(MARKET_CHAINS)) {
        rows.set(c.rowId, { hour: Math.floor(now / c.ttlMs), payload: JSON.stringify({
          refreshedAt: now, models: models.map(modelId => ({ modelId, score: 50, prompt: 0.1, completion: 0.2 }))
        }) });
      }
    }
  };
}

test("refused members stay out of serving, but re-enter via the capped heartbeat", async (t) => {
  const { env, rows, seed } = fixture();
  const seen = [];
  let unavailable = true;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://market.invalid/v1/chat/completions");
    const { model, max_tokens: tokens } = JSON.parse(options.body);
    assert.equal(tokens, 8);
    assert.ok(Object.values(MARKET_CHAINS).some(c => String(c.bid) === options.headers["x-max-output-price"]));
    seen.push(model);
    return Response.json({}, { status: unavailable && model === ids[0] ? 403 : 200 });
  });
  seed(first, [...ids, "gemini/gemini-4-argon"]);
  await runHeartbeat(env, first);
  assert.equal(seen.length, QUOTA_PROBE_CAP * Object.keys(MARKET_CHAINS).length);
  assert.equal(seen[0], ids[0]);
  assert.ok(!seen.includes(ids.at(-1)) && !seen.includes("gemini/gemini-4-argon"));
  assert.ok(!(await getAutoSnapshot(env, fetch, first, chain)).models.some(m => m.modelId === ids[0]));

  unavailable = false;
  seen.length = 0;
  const second = first + AUTO_HEARTBEAT_MS;
  seed(second, ids.filter(id => id !== ids[1]));
  await runHeartbeat(env, second);
  assert.equal(seen.length, QUOTA_PROBE_CAP * Object.keys(MARKET_CHAINS).length);
  for (let i = 0; i < seen.length; i += QUOTA_PROBE_CAP) {
    assert.equal(seen[i + 1], ids.at(-1), "an unmeasured model gets the first rotation slot, after the fallback");
  }
  for (const c of Object.values(MARKET_CHAINS)) {
    const book = JSON.parse(rows.get(c.quotaRowId).payload).results;
    assert.equal(book[ids[0]]?.status, "ok", `${c.model} must actually re-probe the recovered model`);
    assert.equal(book[ids[1]], undefined, "members outside the market book are pruned");
    assert.equal((await getAutoSnapshot(env, fetch, second, c)).models.find(m => m.modelId === ids[0])?.quota.status, "ok");
  }
});

test("the capped heartbeat reserves the actual serving model and one fallback for each lane", async t => {
  const { env, rows, seed } = fixture();
  env.AUTO_TOOL_QUALIFICATION = "1";
  seed(first, [...ids, AUTO_RESERVE_MODEL]);
  const ledger = new DatabaseSync(":memory:");
  t.after(() => ledger.close());
  ledger.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  const insert = ledger.prepare(`INSERT INTO routing_decisions
    (ts, requested_model, selected_model, ok, attempts) VALUES (datetime(?, 'unixepoch'), ?, ?, ?, ?)`);
  const add = (lane, model, count, { minutesAgo = 1, ok = 1, attempts = 1 } = {}) => {
    for (let i = 0; i < count; i++) insert.run(first / 1000 - minutesAgo * 60, lane, model, ok, attempts);
  };
  const sol = ids.at(-1), other = ids[10], backup = ids[8];
  add(AUTO_MODEL, sol, 3);
  add(AUTO_MODEL, other, 2, { attempts: 3 }); // One success per request, not per attempt.
  add(AUTO_MODEL, "lab/delisted", 9);
  add(AUTO_MODEL, ids[1], 9, { attempts: 0 }); // Cache hits aren't upstream traffic.
  add(AUTO_MODEL, ids[2], 9, { ok: 0 });
  add(AUTO_MODEL, ids[3], 9, { minutesAgo: 121 });
  add(AUTO_MODEL, ids[4], 9, { minutesAgo: -1 });
  add(AUTO_PLUS_MODEL, other, 1);
  add("infered/not-auto", ids[5], 9);
  const prepare = env.ROUTING_DB.prepare;
  env.ROUTING_DB.prepare = sql => /SELECT requested_model, selected_model FROM routing_decisions/.test(sql)
    ? { bind: (...args) => ({ all: async () => ({ results: ledger.prepare(sql).all(...args) }) }) }
    : prepare(sql);

  for (const c of Object.values(MARKET_CHAINS)) {
    const verdict = (status, bid = c.bid) => ({ status, bid, probedAt: first - AUTO_HEARTBEAT_MS });
    const results = { [backup]: verdict("ok"), [ids[0]]: verdict("refused"),
      [AUTO_RESERVE_MODEL]: c.model === AUTO_MODEL ? verdict("ok", 1.5) :
        verdict(c.model === AUTO_PLUS_MODEL ? "ok" : "refused") };
    rows.set(c.quotaRowId, { hour: Math.floor((first - AUTO_HEARTBEAT_MS) / AUTO_HOUR_MS),
      payload: JSON.stringify({ probedAt: first - AUTO_HEARTBEAT_MS, results }) });
  }
  const expected = {
    [AUTO_MODEL]: { serving: sol, fallback: backup },
    [AUTO_PLUS_MODEL]: { serving: other, fallback: AUTO_RESERVE_MODEL },
    [AUTO_BUDGET_MODEL]: { serving: null, fallback: backup }
  };
  const byBid = new Map();
  const calls = [];
  await runHeartbeat(env, first, async (_url, { body, headers }) => {
    const { model, tools, max_tokens } = JSON.parse(body);
    calls.push({ tools, max_tokens });
    const bid = Number(headers["x-max-output-price"]);
    if (!byBid.has(bid)) byBid.set(bid, []);
    byBid.get(bid).push(model);
    return Response.json({}, { status: 403 });
  });
  assert.ok(calls.every(({ tools, max_tokens }) => tools === undefined && max_tokens === 8),
    "a reserved slot must not bypass the fresh-200 tool gate");
  assert.equal(byBid.size, 3);
  for (const c of Object.values(MARKET_CHAINS)) {
    const { serving, fallback } = expected[c.model];
    const seen = byBid.get(c.bid);
    const priority = [serving, fallback].filter(Boolean);
    assert.equal(seen.length, QUOTA_PROBE_CAP);
    assert.equal(new Set(seen).size, QUOTA_PROBE_CAP);
    assert.deepEqual(seen.slice(0, priority.length), priority);
    assert.equal(seen[priority.length], ids[1], "rotation still starts with untested models");
    const saved = JSON.parse(rows.get(c.quotaRowId).payload);
    assert.deepEqual(saved.priority, expected[c.model]);
    for (const model of priority) assert.equal(saved.results[model].status, "refused");
  }
});

test("the heartbeat keeps probing when the traffic ledger cannot be read", async t => {
  const { env, rows, seed } = fixture();
  seed(first, ids);
  const prepare = env.ROUTING_DB.prepare;
  env.ROUTING_DB.prepare = sql => sql.includes("FROM routing_decisions")
    ? { bind: () => ({ all: async () => { throw new Error("ledger unavailable"); } }) }
    : prepare(sql);
  const error = t.mock.method(console, "error", () => {});
  const fetcher = t.mock.fn(async () => Response.json({}, { status: 403 }));
  await runHeartbeat(env, first, fetcher);
  assert.equal(error.mock.callCount(), 1);
  assert.equal(fetcher.mock.callCount(), QUOTA_PROBE_CAP * Object.keys(MARKET_CHAINS).length);
  for (const c of Object.values(MARKET_CHAINS)) {
    const { priority } = JSON.parse(rows.get(c.quotaRowId).payload);
    assert.equal(priority.serving, null);
    assert.ok(priority.fallback);
  }
});

test("a newer quota row does not extend a different model's old refusal", async () => {
  const { env, rows, seed } = fixture();
  const now = first + AUTO_HOUR_MS + 1;
  seed(now, ids.slice(0, 3));
  const results = {
    [ids[0]]: { status: "refused", probedAt: first },
    [ids[1]]: { status: "refused", probedAt: now - 1 },
    [ids[2]]: { status: "ok", probedAt: now }
  };
  rows.set(chain.quotaRowId, { hour: Math.floor(now / AUTO_HOUR_MS), payload: JSON.stringify({ probedAt: now, results }) });
  const snapshot = await getAutoSnapshot(env, () => assert.fail("unexpected fetch"), now, chain);
  assert.deepEqual(snapshot.models.map(m => m.modelId).sort(), [ids[0], ids[2]]);
  assert.equal(snapshot.models.find(m => m.modelId === ids[0]).quota, undefined);
});

test("a heartbeat cannot overwrite a quota book it failed to read", async (t) => {
  const { env, rows, seed } = fixture();
  seed(first, ids);
  const saved = { hour: Math.floor(first / AUTO_HOUR_MS), payload: JSON.stringify({
    probedAt: first, results: { [ids.at(-1)]: { status: "refused", probedAt: first } }
  }) };
  rows.set(chain.quotaRowId, saved);
  const prepare = env.ROUTING_DB.prepare;
  env.ROUTING_DB.prepare = sql => sql.startsWith("SELECT hour, payload") && sql.includes(`'${chain.quotaRowId}'`)
    ? { bind: () => ({ first: async () => { throw new Error("DB read unavailable"); } }) }
    : prepare(sql);
  const fetched = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  t.mock.method(console, "error", () => {});
  await runHeartbeat(env, first);
  assert.deepEqual(rows.get(chain.quotaRowId), saved);
  assert.equal(fetched.mock.callCount(), QUOTA_PROBE_CAP * (Object.keys(MARKET_CHAINS).length - 1));
});

test("a 403 without a response body cannot stall the heartbeat", async () => {
  const { env, rows, seed } = fixture();
  seed(first, ids.slice(0, 1));
  const { probeQuotaHealth } = await import("../src/router/auto.js");
  const book = await probeQuotaHealth(env, [{ modelId: ids[0] }], async () => ({
    status: 403, json: () => { throw new Error("no error detail is needed"); }
  }), first, chain);
  assert.equal(book.results[ids[0]].status, "refused");
  assert.ok(rows.has(chain.quotaRowId));
});

test("a stalled quota write does not prevent the next Auto chain from healing", { timeout: 2400 }, async (t) => {
  const { env, rows, seed } = fixture();
  seed(first, [ids[0]]);
  const prepare = env.ROUTING_DB.prepare;
  env.ROUTING_DB.prepare = sql => sql.startsWith("INSERT") && sql.includes(`'${chain.quotaRowId}'`)
    ? { bind: () => ({ run: () => new Promise(() => {}) }) }
    : prepare(sql);
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  t.mock.method(console, "error", () => {});
  const watchdog = new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("heartbeat write blocked later chains")), 2000); timer.unref(); });
  await Promise.race([runHeartbeat(env, first), watchdog]);
  for (const c of Object.values(MARKET_CHAINS).slice(1)) assert.ok(rows.has(c.quotaRowId));
});
