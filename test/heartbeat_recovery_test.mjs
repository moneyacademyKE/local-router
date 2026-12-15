import assert from "node:assert/strict";
import test from "node:test";
import { AUTO_HEARTBEAT_MS, AUTO_HOUR_MS, QUOTA_PROBE_CAP, getAutoSnapshot, runHeartbeat } from "../src/router/auto.js";
import { AUTO_MODEL, MARKET_CHAINS } from "../src/router/chains.js";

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
  assert.equal(seen[0], ids.at(-1), "an unmeasured model gets the first slot");
  for (const c of Object.values(MARKET_CHAINS)) {
    const book = JSON.parse(rows.get(c.quotaRowId).payload).results;
    assert.equal(book[ids[0]]?.status, "ok", `${c.model} must actually re-probe the recovered model`);
    assert.equal(book[ids[1]], undefined, "members outside the market book are pruned");
    assert.equal((await getAutoSnapshot(env, fetch, second, c)).models.find(m => m.modelId === ids[0])?.quota.status, "ok");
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
