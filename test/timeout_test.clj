(ns timeout-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

;; One number per model, derived from its own measured p90 of successful
;; attempts. Unmeasured models keep the request default, so the change is
;; invisible until the ledger has evidence. Timeouts were 105 of ~150 failures
;; in 24h (2026-12-07): a fast model holding the ladder for 25s when it is dead.

(deftest test-timeout-policy
  (testing "p90 drives the ceiling; absence of measurement changes nothing"
    (let [res (run-node-eval
               "import { attemptTimeoutFor, MIN_MODEL_TIMEOUT_MS, P90_PADDING } from './src/router/timeout.js';
                const t = (p90) => attemptTimeoutFor({ p90Ms: p90 }, 25000);
                console.log(JSON.stringify({
                  unmeasured: t(null),
                  zero: t(0),
                  fast: t(4000),
                  slow: t(20000),
                  beyondCeiling: t(30000),
                  min: MIN_MODEL_TIMEOUT_MS,
                  padding: P90_PADDING
                }));")]
      (is (= 25000 (:unmeasured res)) "no measurement keeps the default")
      (is (= 25000 (:zero res)) "a zero reading is not a measurement")
      (is (= 8000 (:fast res)) "a fast model is floored, not cut to its raw p90")
      (is (= 25000 (:slow res)) "the request ceiling is never exceeded")
      (is (= 25000 (:beyondCeiling res)) "a p90 past the ceiling is clamped")
      (is (= 8000 (:min res)))
      (is (= 1.5 (:padding res))))))

;; A non-streaming fetch resolves on the LAST byte, so p90-of-first-byte is the
;; wrong statistic for it: the flat 25s default capped the whole ANSWER at
;; roughly 6k output tokens. Measured 2026-12-10: a max_tokens:4000 request
;; died `504 - pre-commit budget exhausted after 60003ms` after three 25s cuts,
;; while a 6,033-token answer had taken 24.8s on an attempt that did land.

(deftest test-nonstream-policy
  (testing "A non-streaming attempt is sized by the answer, not by first-byte p90"
    (let [res (run-node-eval
               "import { nonStreamingTimeoutFor, nonStreamingBudgetFor,
                         MAX_NONSTREAM_TIMEOUT_MS, MAX_NONSTREAM_BUDGET_MS } from './src/router/timeout.js';
                console.log(JSON.stringify({
                  noDeclared: nonStreamingTimeoutFor({}, 25000, 60000),
                  small: nonStreamingTimeoutFor({ max_tokens: 4000 }, 25000, 60000),
                  large: nonStreamingTimeoutFor({ max_tokens: 20000 }, 25000, 60000),
                  capped: nonStreamingTimeoutFor({ max_tokens: 40000 }, 25000, 60000),
                  alt: nonStreamingTimeoutFor({ max_completion_tokens: 20000 }, 25000, 60000),
                  budget: nonStreamingBudgetFor(60000, 60000),
                  budgetCap: nonStreamingBudgetFor(120000, 60000),
                  cap: MAX_NONSTREAM_TIMEOUT_MS,
                  budgetCapConst: MAX_NONSTREAM_BUDGET_MS
                }));")]
      (is (= 60000 (:noDeclared res)) "no declared output budget falls back to the pre-commit floor, not 25s")
      (is (= 120000 (:small res)) "4k output tokens buys room at the cloud's measured 26.7ms/token")
      (is (= 120000 (:large res)) "20k tokens is capped, not unbounded")
      (is (= 120000 (:capped res)) "the ceiling still bounds one attempt")
      (is (= 120000 (:alt res)) "max_completion_tokens is honoured too")
      (is (= 120000 (:budget res)) "the ladder admits two full attempts")
      (is (= 180000 (:budgetCap res)) "the ladder itself is capped")
      (is (= 120000 (:cap res)))
      (is (= 180000 (:budgetCapConst res))))))

(deftest test-nonstream-outlives-the-first-byte-ceiling
  (testing "A non-streaming attempt is not cut at the first-byte floor"
    (let [res (run-node-eval
               "import { executeWithFallback } from './src/router/client.js';
                import { createMetricsStore } from './src/router/metrics.js';
                const metricsStore = createMetricsStore();
                const fetchFn = async (_url, opts) => {
                  // Honour the abort signal like real fetch does.
                  await new Promise((resolve, reject) => {
                    const t = setTimeout(resolve, 9000);
                    if (opts.signal) opts.signal.addEventListener('abort', () => {
                      clearTimeout(t);
                      reject(new Error('aborted'));
                    }, { once: true });
                  });
                  return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
                                      { status: 200, headers: { 'Content-Type': 'application/json' } });
                };
                const started = Date.now();
                const result = await executeWithFallback({
                  candidates: [{ providerId: 'slow-node', modelId: 'cb/fast-model', savingsPct: 99,
                                 blendedPrice: 0.01, p90Ms: 100 }],
                  requestBody: { stream: false, max_tokens: 2000,
                                 messages: [{ role: 'user', content: 'hi' }] },
                  apiKey: 'test-key', metricsStore, fetchFn,
                  timeoutMs: 5000, preCommitBudgetMs: 10000
                });
                console.log(JSON.stringify({ elapsed: Date.now() - started, success: result.success }));")]
      (is (true? (:success res)) "the answer arrived; the first-byte floor did not cut it")
      (is (> (:elapsed res) 8000) "it outlived the 8s floor the old policy applied"))))
