(ns refusal-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

(deftest test-streaming-403-refusal-cascades-to-next-model
  (testing "a 403-disabled model fails its OWN candidates, not the request — the next chain member must serve"
    (let [res (run-node-eval
               "import { executeWithFallback } from './src/router/client.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();
                const enc = new TextEncoder();
                const sse = (delta) => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\\n\\n';

                const fetchFn = async (url, opts) => {
                  const prov = opts.headers['X-InferHub-Provider'];
                  if (prov === 'refusing-node-a' || prov === 'refusing-node-b') {
                    // Exact live shape 2026-11-09: account-preference 403 model_disabled.
                    return new Response(JSON.stringify({
                      error: { message: 'model disabled in your preferences', type: 'model_disabled', source: 'inferhub' }
                    }), { status: 403, headers: { 'Content-Type': 'application/json' } });
                  }
                  return new Response(new ReadableStream({
                    async start(c) {
                      c.enqueue(enc.encode(sse({ role: 'assistant', content: '' })));
                      await new Promise(r => setTimeout(r, 10));
                      c.enqueue(enc.encode(sse({ content: 'cascade survivor' })));
                      c.enqueue(enc.encode('data: [DONE]\\n\\n'));
                      c.close();
                    }
                  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
                };

                const result = await executeWithFallback({
                  candidates: [
                    { providerId: 'refusing-node-a', modelId: 'dead/terra', savingsPct: 95, blendedPrice: 0.01 },
                    { providerId: 'refusing-node-b', modelId: 'dead/terra', savingsPct: 94, blendedPrice: 0.02 },
                    { providerId: 'live-node', modelId: 'live/glm', savingsPct: 90, blendedPrice: 0.04 }
                  ],
                  requestBody: { stream: true, messages: [{ role: 'user', content: 'hi' }] },
                  apiKey: 'test-key',
                  metricsStore,
                  fetchFn,
                  firstByteTimeoutMs: 5000
                });

                const reader = result.success ? result.stream.getReader() : null;
                const dec = new TextDecoder();
                let received = '';
                try { if (reader) { for (;;) { const { done, value } = await reader.read(); if (done) break; received += dec.decode(value, { stream: true }); } } } catch (e) {}
                await new Promise(r => setTimeout(r, 30));

                console.log(JSON.stringify({
                  success: result.success,
                  status: result.status || 200,
                  error: result.error || null,
                  servedBy: result.selectedCandidate?.modelId,
                  hasSurvivor: received.includes('cascade survivor'),
                  hasDone: received.includes('[DONE]')
                }));")]
      (is (:success res) "the live chain member must serve when the head model 403s")
      (is (= "live/glm" (:servedBy res)) "served by the third candidate, not the refusing head")
      (is (:hasSurvivor res) "client receives the completed answer")
      (is (:hasDone res)))))

(deftest test-nonstreaming-403-refusal-skips-same-model
  (testing "non-streaming: a 4xx-refusing model is poisoned once — its remaining nodes are not retried"
    (let [res (run-node-eval
               "import { executeWithFallback } from './src/router/client.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();
                let fetches = 0;

                const fetchFn = async (url, opts) => {
                  fetches++;
                  const prov = opts.headers['X-InferHub-Provider'];
                  if (prov === 'ns-a1' || prov === 'ns-a2') {
                    return new Response(JSON.stringify({
                      error: { message: 'model disabled in your preferences', type: 'model_disabled' }
                    }), { status: 403, headers: { 'Content-Type': 'application/json' } });
                  }
                  return new Response(JSON.stringify({
                    choices: [{ message: { role: 'assistant', content: 'OK' } }],
                    usage: { prompt_tokens: 5, completion_tokens: 2 }
                  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                };

                const result = await executeWithFallback({
                  candidates: [
                    { providerId: 'ns-a1', modelId: 'dead/flash', savingsPct: 95, blendedPrice: 0.01 },
                    { providerId: 'ns-a2', modelId: 'dead/flash', savingsPct: 94, blendedPrice: 0.02 },
                    { providerId: 'ns-live', modelId: 'live/glm', savingsPct: 90, blendedPrice: 0.04 }
                  ],
                  requestBody: { stream: false, messages: [{ role: 'user', content: 'Say OK' }] },
                  apiKey: 'test-key',
                  metricsStore,
                  fetchFn
                });

                console.log(JSON.stringify({
                  success: result.success,
                  servedBy: result.selectedCandidate?.modelId,
                  attempts: result.attempts,
                  fetches
                }));")]
      (is (:success res) "the live model serves")
      (is (= "live/glm" (:servedBy res)))
      (is (= 2 (:fetches res)) "node ns-a2 must be SKIPPED: one 403 poisons the whole model — 3 fetches means it wasn't")
      (is (= 2 (:attempts res)) "1 refused attempt + 1 successful serve"))))

;; The account refuses a model when the gateway answers 403 "model disabled
;; in your preferences". That is a decision about the ACCOUNT, not about the
;; model or the relay behind it — and it is a decision about NOW. A verdict
;; spread over the whole window reads yesterday's successes, keeps the model
;; at the head of the chain, and burns an attempt per request relearning the
;; same thing. These tests pin the verdict, its expiry, and the message the
;; owner sees when a whole chain is refused.

(deftest test-trailing-refusal-run-is-measured-from-the-newest-attempt
  (testing "the refusal run ends where the account answered again"
    (let [res (run-node-eval
               "import { trailingRefusalStreak } from './src/router/refusal.js';
                const rows = [{status: 403}, {status: 403}, {status: 200}, {status: 403}, {status: 403}];
                console.log(JSON.stringify({
                  two: trailingRefusalStreak(rows),
                  one: trailingRefusalStreak([{status: 403}, {status: 200}]),
                  none: trailingRefusalStreak([{status: 200}]),
                  empty: trailingRefusalStreak([])
                }));")]
      (is (= 2 (:two res)))
      (is (= 1 (:one res)))
      (is (= 0 (:none res)))
      (is (= 0 (:empty res))))))

(deftest test-refusal-is-a-verdict-about-now-not-about-the-window
  (testing "yesterday's successes do not buy a model a free pass"
    (let [res (run-node-eval
               "import { refusalVerdict, REFUSAL_TTL_MS } from './src/router/refusal.js';
                console.log(JSON.stringify({
                  fresh: refusalVerdict({refusedCount: 40, ok: 2736, refusalStreak: 4, refusalAgeMs: 60000}),
                  stale: refusalVerdict({refusedCount: 40, ok: 2736, refusalStreak: 4, refusalAgeMs: 14400000}),
                  oneOnly: refusalVerdict({refusedCount: 1, ok: 10, refusalStreak: 1, refusalAgeMs: 1000}),
                  neverFresh: refusalVerdict({refusedCount: 2, ok: 0, refusalStreak: 2, refusalAgeMs: 60000}),
                  neverStale: refusalVerdict({refusedCount: 2, ok: 0, refusalStreak: 2, refusalAgeMs: 14400000}),
                  ttl: REFUSAL_TTL_MS
                }));")]
      (is (true? (get-in res [:fresh :refused]))
          "a model that answered 2736 times and refuses four times running IS refused now")
      (is (false? (get-in res [:fresh :agedOut])))
      (is (false? (get-in res [:stale :refused]))
          "a stale refusal lets the member back in — a skipped member is never tried, so its evidence stops moving")
      (is (true? (get-in res [:stale :agedOut])))
      (is (false? (get-in res [:oneOnly :refused])) "one refusal is an anecdote")
      (is (true? (get-in res [:neverFresh :refused]))
          "a never-answered model remains refused while its 403 evidence is fresh")
      (is (false? (get-in res [:neverStale :refused]))
          "a never-answered refusal must expire too, so a re-enabled model can be probed")
      (is (true? (get-in res [:neverStale :agedOut])))
      (is (= 1800000 (:ttl res))))))

(deftest test-stale-never-answered-model-returns-after-live-alternatives
  (let [res (run-node-eval
             "import { buildAutoSnapshot, orderAutoCandidates } from './src/router/auto.js';
              import { applyValueRanking } from './src/router/health.js';
              import { intelligenceFromBoard } from './src/router/intelligence.js';
              import { MARKET_CHAINS } from './src/router/chains.js';
              const now = Date.now(), lane = MARKET_CHAINS['infered/auto'];
              const helium = 'ag/gemini-helium', live = 'fixture/live';
              const board = intelligenceFromBoard({ranking:[
                {model:'gemini-helium', score:55}, {model:'live', score:35}
              ]});
              const book = buildAutoSnapshot({data:[
                {id:helium, output_modality:'text', pricing:{asks_in:[0.0435], asks_out:[0.2175,0.3,0.5,0.825]}},
                {id:live, output_modality:'text', pricing:{asks_in:[0.01], asks_out:[0.1,0.2]}}
              ]}, now, lane, board);
              const health = {computedAt:now, fleet:{rate:1, fastestMs:1000}, models:{
                [helium]:{ok:0,fail:4,refused:4,refusalStreak:4,refusalAgeMs:14400000,
                  streak:4,lastStatus:403,lastFailAt:now-14400000},
                [live]:{ok:10,fail:0,avgMs:1000,lastStatus:200,lastOkAt:now,streak:0}
              }};
              const ranked = applyValueRanking(book, health, {now});
              const model = ranked.models.find(m=>m.modelId===helium);
              const ordered = orderAutoCandidates(ranked.models, lane);
              console.log(JSON.stringify({score:model?.score,scoreSource:model?.scoreSource,
                accountRefused:model?.accountRefused,refusalAgedOut:model?.refusalAgedOut,
                order:ordered.map(m=>m.modelId)}));")]
    (is (= 55 (:score res)) "Helium uses its exact Artificial Analysis board score")
    (is (= "board" (:scoreSource res)) "no synthetic version prior or hand-set score")
    (is (false? (:accountRefused res)))
    (is (true? (:refusalAgedOut res)))
    (is (= ["fixture/live" "ag/gemini-helium"] (:order res))
        "the expired refusal remains a last-resort probe behind a healthy seller")))

(deftest test-chain-refused-by-the-account-says-so
  (testing "the owner-facing failure names the CAUSE and the remedy"
    (let [res (run-node-eval
               "import { classifyExhaustion } from './src/router/exhaustion.js';
                const errors = [
                  {status: 403, modelId: 'cb/deepseek-v4.1-flash'},
                  {status: 403, modelId: 'cb/deepseek-v4.1-flash'},
                  {status: 403, modelId: 'cp/cline-pass/glm-5.4'}
                ];
                console.log(JSON.stringify(classifyExhaustion({errors, attempts: 3, elapsedMs: 900, maxAttempts: 10})));")]
      (is (= 503 (:status res)))
      (is (= "account_refused" (:reason res)))
      (is (re-find #"403" (:message res)))
      (is (re-find #"Models & pricing" (:message res))
          "the message carries the remedy, not just the verdict")
      (is (re-find #"cb/deepseek-v4.1-flash" (:message res)) "and names the models it refused"))))

(deftest test-mixed-failure-is-not-called-an-account-refusal
  (testing "one 403 among timeouts is a chain that ran out of time, not a refused account"
    (let [res (run-node-eval
               "import { classifyExhaustion } from './src/router/exhaustion.js';
                console.log(JSON.stringify({
                  mixed: classifyExhaustion({errors: [{status: 403}, {status: 504}], attempts: 2, elapsedMs: 900}),
                  timeouts: classifyExhaustion({errors: [{status: 504}, {status: 504}], attempts: 2, elapsedMs: 900})
                }));")]
      (is (not= "account_refused" (get-in res [:mixed :reason])))
      (is (= 504 (get-in res [:timeouts :status]))))))
