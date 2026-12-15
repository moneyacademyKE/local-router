import assert from "node:assert/strict";
import test from "node:test";
import { buildAutoSnapshot, getAutoSnapshot } from "../src/router/auto.js";
import { MARKET_CHAINS } from "../src/router/chains.js";
import { applyValueRanking } from "../src/router/health.js";
import { createMetricsStore } from "../src/router/metrics.js";
import { rankCandidates } from "../src/router/pareto.js";

const luna = "oai/gpt-6-luna";
const sol = "oai/gpt-6.2-sol";
const azAstra = "az/gpt-6.2-astra";
const now = Date.now();
const healthy = (ok, fail = 0) => ({ ok, fail, avgMs: 2500, lastStatus: 200, lastOkAt: now, streak: 0 });
const market = [
  { modelId: luna, score: 28, completion: 0.003, prompt: 0.001, effectiveBlended: 0.05, inCapDepth: 14 },
  { modelId: sol, score: 57, completion: 0.17, prompt: 0.04, effectiveBlended: 0.38, inCapDepth: 4 },
  { modelId: azAstra, score: 59.9, completion: 0.72, prompt: 0.14, effectiveBlended: 0.58, inCapDepth: 1 }
];
const health = (extra) => ({ computedAt: now, models: { [luna]: healthy(10), ...extra } });
const ids = (rows) => rows.map(m => m.modelId);

function route(lane, rows, maxFallbackPrice = null) {
  return rankCandidates({ model: lane, metricsStore: createMetricsStore(), autoSnapshot: { models: rows }, maxFallbackPrice });
}

test("eligibility for the first Auto attempt requires five measurements and 90% successes", () => {
  const get = (entry) => applyValueRanking({ models: market }, health({ [sol]: entry })).models.find(m => m.modelId === sol);
  assert.equal(get(healthy(1)).primaryQualified, false);
  assert.equal(get(healthy(4)).primaryQualified, false);
  assert.equal(get(healthy(8, 2)).primaryQualified, false);
  assert.equal(get(healthy(9, 1)).primaryQualified, true);
  assert.equal(get({ ...healthy(10, 1), lastStatus: 503, lastFailAt: now + 1, streak: 1 }).primaryQualified, false);
});

test("all Auto lanes keep Luna second to a qualified in-cap model (or first when no such model remains)", () => {
  const data = applyValueRanking({ models: market }, health({ [sol]: healthy(10), [azAstra]: healthy(10) }));
  for (const lane of Object.values(MARKET_CHAINS)) {
    const ranked = route(lane.model, data.models);
    assert.deepEqual(ids(ranked).slice(0, 2), [sol, luna], lane.model);
    assert.deepEqual(ranked.map(x => x.isPrimary), [true, ...Array(ranked.length - 1).fill(false)]);
    assert.ok(ranked.every(x => x.maxOutputPrice === lane.bid && x.outputTokenPrice <= lane.bid));
  }
  assert.deepEqual(ids(route("infered/auto", data.models, 0.05)), [luna]);
  assert.deepEqual(ids(route("infered/auto", data.models, 0.002)), []);
  const light = applyValueRanking({ models: market }, health({ [sol]: healthy(1), [azAstra]: healthy(2) }));
  assert.equal(route("infered/auto", light.models)[0].modelId, luna);
});

test("a quota-saturated lead cannot displace Luna; a quota-saturated Luna gets no reserve priority", () => {
  const data = applyValueRanking({ models: market }, health({ [sol]: healthy(10), [azAstra]: healthy(10) }));
  const saturatedLead = data.models.map(m => m.modelId === sol ? { ...m, saturated: true } : m);
  assert.deepEqual(ids(route("infered/auto", saturatedLead)).slice(0, 2), [azAstra, luna]);
  const saturatedReserve = data.models.filter(m => m.modelId !== luna).concat({ ...data.models.find(m => m.modelId === luna), saturated: true });
  assert.deepEqual(ids(route("infered/auto", saturatedReserve)), [sol, azAstra, luna]);
  const refused = data.models.filter(m => m.modelId !== luna);
  assert.ok(!ids(route("infered/auto", refused)).includes(luna));
});

test("inspection uses the same ordering as execution, without changing the market book", async () => {
  const lane = MARKET_CHAINS["infered/auto"];
  const book = { model: lane.model, bid: lane.bid, fetchedAt: now, models: market };
  const saved = {
    [lane.rowId]: book,
    [lane.quotaRowId]: { hour: Math.floor(now / 3600000), results: { [azAstra]: { status: "refused" } } },
    "auto-health": health({ [sol]: healthy(10), [azAstra]: healthy(10) })
  };
  const env = { INFERHUB_API_KEY: "fixture", ROUTING_DB: { prepare: (sql) => ({
    bind: (id) => ({ first: async () => {
      const key = id ?? sql.match(/WHERE id = '([^']+)'/)?.[1];
      return saved[key] ? { hour: Math.floor(now / lane.ttlMs), payload: JSON.stringify(saved[key]) } : null;
    } })
  }) } };
  const snapshot = await getAutoSnapshot(env, () => { throw new Error("fresh fixture must not hit the market"); }, now, lane);
  assert.deepEqual(ids(snapshot.models), [sol, luna]);
  assert.deepEqual(ids(route(lane.model, snapshot.models)), [sol, luna]);
  assert.deepEqual(ids(book.models), [luna, sol, azAstra]);
});

test("verified Sol canary evidence expires and never overrides a measured failure", () => {
  const now = Date.parse("2026-12-15T07:00:00+03:00");
  const offered = { modelId: sol, score: 57, prompt: 0.034, completion: 0.17, inCapDepth: 4 };
  const canaries = { [sol]: { completedAt: now - 60_000, attempts: 20, ok: 20, maxOutputPrice: 0.5 } };
  const ranked = (record = {}, at = now, model = offered) => applyValueRanking(
    { models: [model] }, { models: { [sol]: record } }, { now: at, canaries }
  ).models[0];
  assert.equal(ranked().primaryQualified, true);
  assert.equal(ranked().qualificationSource, "live-canary");
  assert.equal(ranked().measuredAttempts, 0, "don't count off-router evidence as routed traffic");
  assert.equal(ranked({ ok: 0, fail: 1, lastStatus: 503, lastFailAt: now, streak: 1 }).primaryQualified, false);
  assert.equal(ranked({}, now + 24 * 3600000).primaryQualified, false);
  assert.equal(ranked({}, now, { ...offered, completion: 0.51 }).primaryQualified, false);
});

test("a cold market keeps the in-cap Luna reserve without the optional score board", () => {
  const offer = (id, out) => ({ id, output_modality: "text", pricing: { min_ask_in: 0.001, min_ask_out: out } });
  for (const lane of Object.values(MARKET_CHAINS)) {
    const book = buildAutoSnapshot({ data: [offer(luna, 0.005), offer("fixture/unknown-family", 0.001)] }, now, lane, null);
    assert.deepEqual(book.models.map(m => [m.modelId, m.score, m.scoreSource]), [[luna, 28, "recorded"]]);
    assert.ok(book.unscored.includes("fixture/unknown-family"));
    assert.deepEqual(buildAutoSnapshot({ data: [offer(luna, lane.bid + 0.01)] }, now, lane, null).models, []);
  }
});
