import assert from "node:assert/strict";
import test from "node:test";
import { buildAutoSnapshot, getAutoSnapshot, orderAutoCandidates } from "../src/router/auto.js";
import { MARKET_CHAINS } from "../src/router/chains.js";
import { accountEnabledFromCatalog } from "../src/router/market-feed.js";
import { applyValueRanking } from "../src/router/health.js";
import { intelligenceFromBoard } from "../src/router/intelligence.js";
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

test("inspection keeps available candidates first and retains a saturated member for recovery", async () => {
  const lane = MARKET_CHAINS["infered/auto"];
  const book = { model: lane.model, bid: lane.bid, fetchedAt: now, models: market };
  const saved = {
    [lane.rowId]: book,
    [lane.quotaRowId]: { hour: Math.floor(now / 3600000), results: {
      [azAstra]: { status: "refused" }, [sol]: { status: "quota" }
    } },
    "auto-health": health({ [sol]: healthy(10), [azAstra]: healthy(10) })
  };
  const env = { INFERHUB_API_KEY: "fixture", ROUTING_DB: { prepare: (sql) => ({
    bind: (id) => ({ first: async () => {
      const key = id ?? sql.match(/WHERE id = '([^']+)'/)?.[1];
      return saved[key] ? { hour: Math.floor(now / lane.ttlMs), payload: JSON.stringify(saved[key]) } : null;
    } })
  }) } };
  const snapshot = await getAutoSnapshot(env, () => { throw new Error("fresh fixture must not hit the market"); }, now, lane);
  assert.deepEqual(ids(snapshot.models), [luna, sol]);
  assert.deepEqual(snapshot.models.filter(m => m.saturated).map(m => m.modelId), [sol]);
  assert.deepEqual(ids(route(lane.model, snapshot.models)), [luna, sol]);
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

test("discovered chains skip account refusals but demote quota and other unavailable members", () => {
  const lane = MARKET_CHAINS["infered/auto"];
  const unavailable = [
    { modelId: "fixture/account-refused", accountRefused: true },
    { modelId: "fixture/refusal-aged-out", refusalAgedOut: true },
    { modelId: "fixture/saturated", saturated: true },
    { modelId: "fixture/cooling", cooling: true },
    { modelId: "fixture/stalled", stalled: true },
    { modelId: "fixture/quota-refused", quota: { status: "refused" } },
    { modelId: "fixture/quota-exhausted", quota: { status: "quota" } },
    { modelId: "fixture/circuit-open" }
  ].map((m, i) => ({ score: 40 + i, completion: 0.1, prompt: 0.02, ...m }));
  const live = { modelId: "fixture/live", score: 35, completion: 0.1, prompt: 0.02 };
  const circuitOpen = m => m.modelId === "fixture/circuit-open";

  assert.deepEqual(ids(orderAutoCandidates([...unavailable, live], lane, null, circuitOpen)), [
    "fixture/live", "fixture/refusal-aged-out", "fixture/saturated", "fixture/cooling",
    "fixture/stalled", "fixture/quota-exhausted", "fixture/circuit-open"
  ]);
});

test("discovered chains keep recovery order when every member is unavailable", () => {
  const lane = MARKET_CHAINS["infered/auto"];
  const unavailable = [
    { modelId: "fixture/account-refused", accountRefused: true },
    { modelId: "fixture/quota-exhausted", quota: { status: "quota" } }
  ].map((m, i) => ({ score: 40 + i, completion: 0.1, prompt: 0.02, ...m }));

  assert.deepEqual(ids(orderAutoCandidates(unavailable, lane)), unavailable.map(m => m.modelId));
});

test("InferHub catalog state joins upstream and model switches without inventing unknowns", () => {
  const enabled = accountEnabledFromCatalog([
    { prefix: "ag", enabled: true, upstreamDisabled: false, models: [
      { upstreamModelId: "gemini-helium", enabled: true, modelDisabled: false },
      { upstreamModelId: "gemini-4-carbon", enabled: false, modelDisabled: true },
      { upstreamModelId: "gemini-partial", enabled: true }
    ] },
    { prefix: "partial", enabled: true, models: [
      { upstreamModelId: "model", enabled: true, modelDisabled: false }
    ] },
    { prefix: "partial-model", enabled: true, upstreamDisabled: false, models: [
      { upstreamModelId: "model", enabled: true }
    ] },
    { prefix: "partial-upstream", enabled: true, models: [
      { upstreamModelId: "model", enabled: true, modelDisabled: false }
    ] },
    { prefix: "upstream-off", enabled: false, models: [
      { upstreamModelId: "model", enabled: true }
    ] },
    { prefix: "model-off", enabled: true, upstreamDisabled: false, models: [
      { upstreamModelId: "model", enabled: true, modelDisabled: true }
    ] },
    { prefix: "upstream-enabled-model-off", enabled: true, upstreamDisabled: true, models: [
      { upstreamModelId: "model", enabled: true, modelDisabled: false }
    ] },
    { prefix: "off", enabled: false, upstreamDisabled: true, models: [
      { upstreamModelId: "model", enabled: true, modelDisabled: false }
    ] }
  ]);

  assert.deepEqual(enabled, {
    "ag/gemini-helium": true,
    "ag/gemini-4-carbon": false,
    "off/model": false,
    "upstream-off/model": false,
    "model-off/model": false,
    "upstream-enabled-model-off/model": false
  });
  for (const id of ["ag/gemini-partial", "partial/model", "partial-model/model", "partial-upstream/model", "unmapped/model"])
    assert.equal(enabled[id], undefined, `${id} remains unknown without complete positive evidence`);
  assert.deepEqual(accountEnabledFromCatalog(null), {});
});

test("InferHub account-disabled models rank after enabled models, preserving each group's rank", () => {
  const lane = MARKET_CHAINS["infered/auto"];
  const state = accountEnabledFromCatalog([{ prefix: "fixture", enabled: true, upstreamDisabled: false, models: [
    { upstreamModelId: "disabled-high", enabled: false, modelDisabled: true },
    { upstreamModelId: "enabled-high", enabled: true, modelDisabled: false },
    { upstreamModelId: "enabled-low", enabled: true, modelDisabled: false }
  ] }]);
  const rows = [
    { modelId: "fixture/disabled-high", score: 90, completion: 0.1, prompt: 0.02 },
    { modelId: "fixture/enabled-high", score: 80, completion: 0.1, prompt: 0.02 },
    { modelId: "fixture/enabled-low", score: 30, completion: 0.1, prompt: 0.02 },
    { modelId: "fixture/unknown", score: 70, completion: 0.1, prompt: 0.02 }
  ].map(model => ({ ...model, ...(state[model.modelId] === undefined ? {} : { accountEnabled: state[model.modelId] }) }));
  const ranked = [...rows].sort((a, b) => b.score - a.score);

  assert.deepEqual(ids(orderAutoCandidates(ranked, lane)), [
    "fixture/enabled-high", "fixture/enabled-low", "fixture/unknown", "fixture/disabled-high"
  ]);
});

test("reserve and tool promotions cannot jump ahead of a known enabled-state group", () => {
  const lane = MARKET_CHAINS["infered/auto"];
  const rows = [
    { modelId: "oai/gpt-6-luna", score: 28, completion: 0.1, accountEnabled: false },
    { modelId: "fixture/enabled", score: 30, completion: 0.1, accountEnabled: true }
  ];
  assert.deepEqual(ids(orderAutoCandidates(rows, lane)), ["fixture/enabled", "oai/gpt-6-luna"]);
});

test("a disabled tool leader cannot take the enabled group's promotion", () => {
  const lane = MARKET_CHAINS["infered/auto"];
  const qualified = (value) => ({ value, maxOutputPrice: 0.5 });
  const rows = [
    { ...market[0], accountEnabled: true },
    { ...market[1], accountEnabled: true, toolQualification: qualified(1) },
    { ...market[2], accountEnabled: false, toolQualification: qualified(100) }
  ];
  const served = rankCandidates({ model: lane.model, metricsStore: createMetricsStore(),
    autoSnapshot: { models: rows, toolPolicy: true } });
  assert.deepEqual(ids(served), [sol, luna, azAstra]);
});

test("Gemini Helium is only assigned an evidence-backed live board score", () => {
  const offer = { id: "ag/gemini-helium", output_modality: "text",
    pricing: { asks_in: [0.0435], asks_out: [0.2175, 0.3, 0.5, 0.825] } };
  const lane = MARKET_CHAINS["infered/auto"];
  const board = intelligenceFromBoard({ ranking: [{ model: "gemini-helium", name: "Gemini Helium", score: 55 }] });
  const scored = buildAutoSnapshot({ data: [offer] }, now, lane, board);
  const unscored = buildAutoSnapshot({ data: [offer] }, now, lane, null);
  const enabled = buildAutoSnapshot({ data: [offer] }, now, lane, board, { "ag/gemini-helium": true });

  assert.equal(enabled.models[0].accountEnabled, true);
  assert.equal(scored.models[0].accountEnabled, undefined);
  assert.equal(scored.models[0].score, 55);
  assert.equal(scored.models[0].scoreSource, "board");
  assert.deepEqual(unscored.models, []);
  assert.deepEqual(unscored.unscored, ["ag/gemini-helium"]);
});
