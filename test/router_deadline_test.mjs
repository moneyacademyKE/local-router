import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.js";
import { getAutoSnapshot } from "../src/router/auto.js";
import { AUTO_MODEL, MARKET_CHAINS } from "../src/router/chains.js";
import { executeWithFallback } from "../src/router/client.js";
import { createMetricsStore } from "../src/router/metrics.js";

const url = "https://market.invalid/v1";
const c = MARKET_CHAINS[AUTO_MODEL];
const candidate = { modelId: "cx/gpt-6-astra", providerId: "test", quote: { prompt: 0.1, completion: 0.2 } };
const never = () => new Promise(() => {});
const completion = Response.json.bind(Response, { choices: [{ message: { role: "assistant", content: "fallback" }, finish_reason: "stop" }] });
function snapshotFixture(fresh, now) {
  return {
    INFERHUB_BASE_URL: url,
    INFERHUB_API_KEY: "offline-fixture",
    ROUTING_DB: { prepare: sql => ({ bind: () => ({
      first: async () => sql.includes("id = 'auto'") ? {
        hour: Math.floor(now / c.ttlMs) - (fresh ? 0 : 1),
        payload: JSON.stringify({ refreshedAt: now, models: [{ ...candidate, score: 50, completion: 0.2 }] })
      } : null,
      all: async () => ({ results: [] })
    }) }) }
  };
}

async function within(promise, ms = 500) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`router did not settle in ${ms}ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

for (const stall of ["headers", "body"]) {
  test(`Auto uses the last safe book when the catalog stalls in ${stall}`, async () => {
    const now = Date.now();
    let signal;
    const fetchFn = (requestUrl, options) => {
      assert.equal(requestUrl, `${url}/models`);
      signal = options.signal;
      return stall === "headers" ? never() : { ok: true, json: never };
    };
    const snapshot = await within(getAutoSnapshot(snapshotFixture(false, now), fetchFn, now, c, { timeoutMs: 15 }));
    assert.equal(signal.aborted, true);
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.models[0]?.modelId, candidate.modelId);
  });
}

test("a stuck optional health query keeps a fresh eligible market book usable", async () => {
  const now = Date.now();
  const env = snapshotFixture(true, now);
  const prepare = env.ROUTING_DB.prepare;
  env.ROUTING_DB.prepare = sql => sql.includes("id = 'auto'") ? prepare(sql)
    : { bind: () => ({ first: never, all: never }) };
  const snapshot = await within(getAutoSnapshot(env, () => assert.fail("unexpected upstream call"), now, c), 2000);
  assert.equal(snapshot.stale, false);
  assert.equal(snapshot.healthDegraded?.reason, "health_unavailable");
  assert.equal(snapshot.models[0]?.modelId, candidate.modelId);
});

test("aborting an Auto chat during a stalled DB read does not start a provider call", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected upstream call"));
  const abort = new AbortController();
  let read;
  const reading = new Promise(resolve => { read = resolve; });
  const response = worker.fetch(new Request("http://router.invalid/v1/chat/completions", {
    method: "POST", signal: abort.signal,
    body: JSON.stringify({ model: AUTO_MODEL, messages: [{ role: "user", content: "offline" }] })
  }), {
    INFERHUB_API_KEY: "offline-fixture", INFERHUB_BASE_URL: url,
    ROUTING_DB: { prepare: () => ({ bind: () => ({ first: () => { read(); return never(); } }) }) }
  }, { waitUntil() {} });
  await within(reading);
  abort.abort();
  assert.equal((await within(response)).status, 499);
  assert.equal(fetchMock.mock.callCount(), 0);
});

for (const stream of [false, true]) {
  test(`${stream ? "SSE" : "JSON"} charges elapsed routing time to the pre-commit budget`, async () => {
    let attempts = 0;
    const result = await within(executeWithFallback({
      candidates: [candidate], requestBody: { stream }, metricsStore: createMetricsStore(),
      preCommitBudgetMs: 30, startedAt: Date.now() - 60,
      fetchFn: async () => { attempts++; return completion(); }
    }));
    assert.equal(attempts, 0);
    assert.equal(result.status, 504);
  });
}

for (const responseStatus of [400, 200]) {
  test(`a stream with stalled ${responseStatus} non-SSE body falls back before commit`, async () => {
    let attempts = 0;
    const result = await within(executeWithFallback({
      candidates: [candidate, { ...candidate, modelId: "lab/fallback" }],
      requestBody: { stream: true }, metricsStore: createMetricsStore(), timeoutMs: 15, preCommitBudgetMs: 120,
      fetchFn: async () => {
        if (++attempts > 1) return completion();
        return new Response(new ReadableStream({}), { status: responseStatus, headers: { "Content-Type": "application/json" } });
      }
    }));
    assert.equal(attempts, 2);
    const body = await within(new Response(result.stream).text());
    assert.match(body, /fallback/);
    assert.equal(body.match(/\[DONE\]/g)?.length, 1);
  });
}

const encoder = new TextEncoder();
function heartbeatOnly() {
  let pulse;
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": pulse\n\n"));
      pulse = setInterval(() => controller.enqueue(encoder.encode(": pulse\n\n")), 5);
    },
    cancel() { clearInterval(pulse); }
  }), { headers: { "Content-Type": "text/event-stream" } });
}

test("SSE heartbeats do not consume the fallback's time to produce content", async () => {
  let attempts = 0;
  let firstBody;
  const result = await within(executeWithFallback({
    candidates: [candidate, { ...candidate, modelId: "lab/fallback" }],
    requestBody: { stream: true }, metricsStore: createMetricsStore(),
    timeoutMs: 50, preCommitBudgetMs: 250, stallTimeoutMs: 100,
    fetchFn: async () => ++attempts > 1 ? completion() : (firstBody = heartbeatOnly())
  }));
  const reader = result.stream.getReader();
  try {
    const text = await within((async () => {
      let text = "";
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        text += new TextDecoder().decode(next.value);
      }
      return text;
    })());
    assert.equal(attempts, 2);
    assert.match(text, /: pulse/);
    assert.match(text, /fallback/);
    assert.equal(text.match(/\[DONE\]/g)?.length, 1);
  } finally {
    await reader.cancel();
    if (!firstBody.body.locked) await firstBody.body.cancel();
  }
});

for (const stream of [false, true]) {
  test(`${stream ? "SSE" : "JSON"} preserves a received 403 even if its body stalls`, async () => {
    let attempts = 0;
    const result = await within(executeWithFallback({
      candidates: [candidate, { ...candidate, providerId: "second-node" }],
      requestBody: { stream }, metricsStore: createMetricsStore(),
      timeoutMs: 15, preCommitBudgetMs: 100,
      fetchFn: async () => {
        attempts++;
        return new Response(new ReadableStream({}), { status: 403 });
      }
    }));
    assert.equal(attempts, 1);
    assert.equal(result.status, 503);
    assert.match(result.error, /account refuses/);
  });
}

test("aborting a client releases a silent committed SSE read without waiting for idle timeout", async () => {
  const client = new AbortController();
  const result = await within(executeWithFallback({
    candidates: [candidate], requestBody: { stream: true }, metricsStore: createMetricsStore(),
    stallTimeoutMs: 800, requestSignal: client.signal,
    fetchFn: async () => new Response(new ReadableStream({
      start(c) { c.enqueue(encoder.encode(": pulse\n\n")); },
      cancel: never
    }), { headers: { "Content-Type": "text/event-stream" } })
  }));
  const reader = result.stream.getReader();
  assert.match(new TextDecoder().decode((await within(reader.read())).value), /pulse/);
  const end = reader.read().catch(error => error);
  client.abort();
  assert.match(String(await within(end, 400)), /disconnected/);
});

for (const catalogStalls of [false, true]) {
  const optional = catalogStalls ? "board and account catalog" : "board";
  test(`a stalled ${optional} cannot hold the market out of a cold snapshot`, async () => {
    const now = Date.now();
    let row, catalogSignal;
    const env = snapshotFixture(true, now);
    if (catalogStalls) env.INFERHUB_CATALOG_URL = "https://market.invalid/api/catalog";
    env.ROUTING_DB.prepare = sql => ({ bind: (hour, payload) => ({
      first: async () => sql.includes("id = 'auto'") ? row : null,
      all: async () => ({ results: [] }),
      run: async () => { if (sql.includes("VALUES ('auto',")) row = { hour, payload }; }
    }) });
    const scoredModel = "cx/gpt-6.1-terra"; // Recorded intelligence is available offline.
    const fetchFn = async (requestUrl, options) => {
      if (catalogStalls && requestUrl === env.INFERHUB_CATALOG_URL) catalogSignal = options.signal;
      if (requestUrl !== `${url}/models`) return never();
      await new Promise(resolve => setTimeout(resolve, 80));
      return Response.json({ data: [{ id: scoredModel, pricing: { asks_in: [0.1], asks_out: [0.2] } }] });
    };
    const snapshot = await within(getAutoSnapshot(env, fetchFn, now, c, { timeoutMs: 250, intelligenceTimeoutMs: 120 }));
    assert.equal(snapshot.stale, false);
    assert.ok(row);
    assert.equal(snapshot.models[0]?.modelId, scoredModel);
    assert.equal(snapshot.models[0]?.accountEnabled, undefined);
    if (catalogStalls) assert.equal(catalogSignal?.aborted, true);
  });
}
