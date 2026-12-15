import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.js";
import { MARKET_CHAINS } from "../src/router/chains.js";

const now = Date.UTC(2026, 0, 1, 0, 2);
const definitions = Object.values(MARKET_CHAINS);
const last = definitions.at(-1);
const key = "offline-test-secret";
const fresh = () => definitions.map(chain => ({
  id: chain.rowId, hour: Math.floor(now / chain.ttlMs),
  payload: JSON.stringify({ refreshedAt: now - 100, models: [{ modelId: "cx/gpt-6-astra", score: 50, completion: chain.bid }] })
}));
const env = all => ({ INFERHUB_API_KEY: key, ROUTING_DB: { prepare(sql) {
  assert.match(sql, /^SELECT\b.*\bFROM auto_chain_snapshot\b/i);
  return { bind(...ids) { assert.deepEqual(ids, definitions.map(c => c.rowId)); return { all }; } };
} } });
const req = path => new Request(`http://router.invalid/v1/${path}`);
const ctx = { waitUntil() { assert.fail("readiness must not schedule work"); } };

test("readiness can degrade without changing process liveness", async () => {
  const ready = await worker.fetch(req("ready"), {}, ctx);
  assert.equal(ready.status, 503);
  assert.equal((await ready.json()).reason, "missing_upstream_key");
  const live = await worker.fetch(req("health"), {}, ctx);
  assert.equal(live.status, 200);
  assert.equal((await live.json()).status, "healthy");
});

test("Worker readiness observes only stored market snapshots and sanitizes errors", async (t) => {
  t.mock.method(Date, "now", () => now);
  const fetchMock = t.mock.method(globalThis, "fetch", () => assert.fail("readiness touched upstream"));
  const rows = fresh();
  let reply = await worker.fetch(req("ready"), env(async () => ({ results: rows })), ctx);
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).status, "ready");
  const expiredAt = now - 60 * 60 * 1000;
  rows.at(-1).hour = Math.floor(expiredAt / last.ttlMs);
  rows.at(-1).payload = JSON.stringify({ refreshedAt: expiredAt,
    models: [{ modelId: "cx/gpt-6-astra", score: 50, completion: last.bid }] });
  reply = await worker.fetch(req("ready"), env(async () => ({ results: rows })), ctx);
  assert.equal(reply.status, 503);
  assert.equal((await reply.json()).chains[last.model].state, "stale");
  reply = await worker.fetch(req("ready"), env(async () => { throw new Error(`DB failure ${key}`); }), ctx);
  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), { status: "degraded", reason: "snapshot_read_failed" });
  assert.equal(fetchMock.mock.callCount(), 0);
});
