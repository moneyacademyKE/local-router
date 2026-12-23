import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getAutoSnapshot, runHeartbeat } from "../src/router/auto.js";
import { MARKET_CHAINS } from "../src/router/chains.js";
import { HEALTH_FRESH_MS, HEALTH_ROW_ID } from "../src/router/health.js";

const lanes = Object.values(MARKET_CHAINS);
const now = Date.now();
const id = "fixture/lead";
const probe = async () => Response.json({});

// Exercise the actual SQL on a migrated database. Only adapt D1's bind/return shapes.
function fixture(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const migrations = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(migrations).filter(f => f.endsWith(".sql")).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), "utf8"));
  }
  const history = [];
  const db = { prepare(query) {
    return { bind(...args) {
      const text = query.replace(/\?(\d+)/g, ":arg$1");
      const values = Object.fromEntries(args.map((v, i) => [`arg${i + 1}`, v]));
      const exec = method => {
        history.push({ query, text, values });
        return sql.prepare(text)[method](values);
      };
      return {
        first: async () => exec("get") ?? null,
        all: async () => ({ results: exec("all") }),
        run: async () => ({ meta: exec("run") })
      };
    } };
  } };
  const save = (key, hour, data) => sql.prepare(
    "INSERT OR REPLACE INTO auto_chain_snapshot (id, hour, payload) VALUES (?, ?, ?)"
  ).run(key, hour, JSON.stringify(data));
  function seedMarkets(at) {
    for (const lane of lanes) save(lane.rowId, Math.floor(at / lane.ttlMs), {
      model: lane.model, refreshedAt: at,
      models: [{ modelId: id, score: 45, prompt: 0.1, completion: 0.2, effectiveBlended: 0.2 }]
    });
  }
  seedMarkets(now);
  const insert = sql.prepare("INSERT INTO routing_attempts (model, ok, status, latency_ms) VALUES (?, 1, 200, ?)");
  for (let i = 1; i <= 10; i++) insert.run(id, i * 100);
  sql.exec("INSERT INTO routing_attempts (ts,model,ok,status) VALUES (datetime('now','-8 days'),'old/expired',0,503)");
  const env = { ROUTING_DB: db, INFERHUB_API_KEY: "offline-fixture", INFERHUB_BASE_URL: "https://market.invalid/v1" };
  const inspect = (lane = lanes[0], at = now) => getAutoSnapshot(env, () => assert.fail("market already fresh"), at, lane);
  const ledger = () => history.filter(s => s.query.includes("routing_attempts"));
  return { env, sql, history, save, seedMarkets, inspect, ledger };
}

for (const state of ["cold", "expired", "malformed"]) {
  test(`foreground Auto reads never rebuild or prune history on ${state} health`, async t => {
    const { history, save, sql, inspect, ledger } = fixture(t);
    if (state === "expired") save(HEALTH_ROW_ID, 0, { computedAt: now - HEALTH_FRESH_MS, models: {} });
    if (state === "malformed") save(HEALTH_ROW_ID, 0, { computedAt: "not a timestamp" });
    const views = await Promise.all(Array.from({ length: 12 }, (_, i) => inspect(lanes[i % lanes.length])));
    const writes = history.filter(s => /^(INSERT|UPDATE|DELETE)/.test(s.query));
    t.diagnostic(`12 ${state} reads: ${history.length} SQL statements; ${ledger().length} touch routing_attempts; ${writes.length} writes`);
    assert.equal(ledger().length, 0);
    assert.equal(writes.length, 0);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM routing_attempts").get().n, 11);
    for (const view of views) {
      assert.equal(view.healthDegraded?.reason, "health_unavailable");
      assert.equal(view.models[0].modelId, id);
      assert.ok(!view.models[0].primaryQualified);
    }
  });
}

test("a failed health read cannot fan out into historical queries", async t => {
  const { env, inspect, ledger } = fixture(t);
  const prepare = env.ROUTING_DB.prepare;
  env.ROUTING_DB.prepare = query => {
    if (query.startsWith("SELECT payload FROM auto_chain_snapshot")) throw new Error("overloaded");
    return prepare(query);
  };
  const view = await inspect();
  assert.equal(ledger().length, 0);
  assert.equal(view.healthDegraded?.reason, "health_unavailable");
  assert.equal(view.models[0].modelId, id);
});

test("one scheduled refresh per half-hour supplies every lane, even with duplicate triggers", async t => {
  const { env, sql, inspect, ledger, seedMarkets, history } = fixture(t);
  await Promise.all([runHeartbeat(env, now, probe), runHeartbeat(env, now, probe)]);
  const rebuilds = () => ledger().filter(s => s.query.includes("SUM(1 - ok)")).length;
  const cleanups = () => ledger().filter(s => s.query.startsWith("DELETE")).length;
  assert.equal(rebuilds(), 1);
  assert.equal(cleanups(), 1);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM routing_attempts").get().n, 10);
  history.length = 0;
  for (const lane of lanes) {
    const view = await inspect(lane);
    assert.equal(view.healthDegraded, undefined);
    assert.equal(view.health.computedAt, now);
    assert.equal(view.models[0].measuredAttempts, 10);
    assert.equal(view.models[0].p90Ms, 900);
    assert.equal(view.models[0].primaryQualified, true);
    assert.equal(view.models[0].quota.status, "ok");
  }
  t.diagnostic(`3 warm reads: ${history.length} SQL statements; ${ledger().length} touch routing_attempts`);
  assert.equal(ledger().length, 0);
  const later = now + HEALTH_FRESH_MS;
  seedMarkets(later);
  await runHeartbeat(env, later, probe);
  assert.equal(rebuilds(), 1);
  assert.equal(cleanups(), 1);
  assert.equal((await inspect(lanes[1], later)).health.computedAt, later);
});

test("a failed rebuild preserves the prior payload, continues probing and recovers next tick", async t => {
  const { env, save, inspect, sql, seedMarkets } = fixture(t);
  const prior = { computedAt: now - 1000, models: {} };
  save(HEALTH_ROW_ID, Math.floor(now / 3600000), prior);
  const prepare = env.ROUTING_DB.prepare;
  env.ROUTING_DB.prepare = query => {
    if (query.includes("SUM(1 - ok)")) throw new Error("overloaded");
    return prepare(query);
  };
  const errors = t.mock.method(console, "error", () => {});
  await runHeartbeat(env, now, probe);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal((await inspect()).health.computedAt, prior.computedAt);
  assert.equal((await inspect(lanes[2])).models[0].quota.status, "ok");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM routing_attempts").get().n, 11);
  env.ROUTING_DB.prepare = prepare;
  const later = now + HEALTH_FRESH_MS;
  seedMarkets(later);
  await runHeartbeat(env, later, probe);
  assert.equal((await inspect(lanes[2], later)).health.computedAt, later);
});

test("daily model metrics use time-bounded searches, preserving older vendor evidence", async t => {
  const { sql, env, ledger } = fixture(t);
  sql.exec("INSERT INTO routing_attempts (ts,model,ok,status) VALUES (datetime('now','-3 days'),'quiet/old',0,503)");
  await runHeartbeat(env, now, probe);
  const daily = ledger().filter(s => s.values.arg1 === "-24 hours");
  assert.equal(daily.length, 4);
  for (const { text, values } of daily) {
    const plan = sql.prepare(`EXPLAIN QUERY PLAN ${text}`).all(values);
    assert.ok(plan.some(r => /SEARCH routing_attempts .*idx_routing_attempts_ts \(ts>/.test(r.detail)), text);
  }
  const row = sql.prepare("SELECT payload FROM auto_chain_snapshot WHERE id=?").get(HEALTH_ROW_ID);
  const { models, vendors } = JSON.parse(row.payload);
  assert.equal(models["quiet/old"], undefined);
  assert.equal(vendors.quiet.attempts, 1);
});

test("the deployment cache bust leaves the scheduled health row intact", () => {
  const script = readFileSync(new URL("../scripts/deploy.sh", import.meta.url), "utf8");
  const commands = script.split("\n").filter(line => !line.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(commands, /['"]auto-health['"]|HEALTH_ROW_ID/, "health has no request-time rebuild");
});
