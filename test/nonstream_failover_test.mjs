import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { executeWithFallback } from "../src/router/client.js";
import { createMetricsStore } from "../src/router/metrics.js";

const lead = { modelId: "cx/gpt-6.2-sol", providerId: "inferhub-auto", maxOutputPrice: 0.50 };
const backup = { ...lead, modelId: "oai/gpt-6.1-sol" };
const answer = () => Response.json({ choices: [{ message: { content: "ok" } }] });
const noResponse = () => new Promise(() => {});

function run(fetchFn, overrides = {}) {
  const startedAt = Date.now();
  const calls = [];
  const finish = executeWithFallback({
    candidates: [lead, backup],
    requestBody: { max_tokens: 4000, messages: [{ role: "user", content: "deadline fixture" }] },
    metricsStore: createMetricsStore(),
    ...overrides,
    fetchFn: (_url, { body, headers, signal }) => {
      assert.equal(headers["x-max-output-price"], "0.5");
      const payload = JSON.parse(body);
      calls.push({ model: payload.model, at: Date.now() - startedAt, signal });
      return fetchFn(payload, calls.length);
    }
  }).then(result => ({ ...result, elapsed: Date.now() - startedAt }));
  return { finish, calls };
}

const schedule = () => new Promise(resolve => setImmediate(resolve));
async function advance(t, ms) {
  t.mock.timers.tick(ms);
  await schedule();
}

for (const stall of ["headers", "body"]) {
  test(`two silent JSON candidates (${stall}) return 504 at 120s, with a 60s handoff`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { calls, finish } = run(stall === "headers" ? noResponse : async () =>
      new Response(new ReadableStream({}), { headers: { "content-type": "application/json" } }));
    await schedule();
    await advance(t, 59999);
    assert.equal(calls.length, 1);
    await advance(t, 1);
    assert.deepEqual(calls.map(({ model, at }) => [model, at]), [[lead.modelId, 0], [backup.modelId, 60000]]);
    assert.equal(calls[0].signal.aborted, true);
    await advance(t, 59999);
    assert.equal(calls[1].signal.aborted, false);
    await advance(t, 1);
    assert.equal(calls[1].signal.aborted, true);
    const result = await finish;
    assert.equal(result.status, 504);
    assert.equal(result.attempts, 2);
    assert.equal(result.elapsed, 120000);
    assert.equal(result.success, false);
  });
}

test("a stalled JSON lead leaves a price-capped backup time to answer on the real clock", async () => {
  const { calls, finish } = run(async (_body, n) => {
    if (n === 1) return noResponse();
    await sleep(15);
    return answer();
  }, { preCommitBudgetMs: 300 });
  const result = await finish;
  assert.deepEqual(calls.map(({ model }) => model), [lead.modelId, backup.modelId]);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(result.status, 200);
  assert.equal(result.attempts, 2);
  assert.equal(result.responseBody.choices[0].message.content, "ok");
});

test("a lead's reasoning-field repair cannot borrow the backup's reservation", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let rejectField;
  const { calls, finish } = run(({ reasoning_effort }, n) => {
    if (n === 1) {
      assert.equal(reasoning_effort, "minimal");
      return new Promise(resolve => { rejectField = () => resolve(new Response("Invalid reasoning effort", { status: 400 })); });
    }
    if (n === 2) {
      assert.equal(reasoning_effort, undefined);
      return noResponse();
    }
    assert.equal(reasoning_effort, "minimal");
    return answer();
  }, { requestBody: { max_tokens: 4000, reasoning_effort: "minimal" } });
  await schedule();
  await advance(t, 50000);
  rejectField();
  await schedule();
  assert.equal(calls.length, 2);
  await advance(t, 10000);
  assert.deepEqual(calls.map(({ model, at }) => [model, at]), [[lead.modelId, 0], [lead.modelId, 50000], [backup.modelId, 60000]]);
  assert.equal(calls[1].signal.aborted, true);
  assert.equal((await finish).status, 200);
});

test("a JSON request with only one candidate still accepts a 90s answer", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let reply;
  const { calls, finish } = run(() => new Promise(resolve => { reply = resolve; }), { candidates: [lead] });
  await schedule();
  await advance(t, 90000);
  assert.equal(calls[0].signal.aborted, false);
  reply(answer());
  const result = await finish;
  assert.equal(result.status, 200);
  assert.equal(result.elapsed, 90000);
});

test("a disconnected JSON caller cancels the lead without a backup request", async () => {
  const client = new AbortController();
  const { calls, finish } = run(noResponse, { requestSignal: client.signal });
  await schedule();
  assert.equal(calls.length, 1);
  client.abort();
  assert.equal((await finish).status, 499);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls.length, 1);
});
