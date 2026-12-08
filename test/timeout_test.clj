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

(deftest test-p90-reaches-the-attempt
  (testing "A non-streaming attempt against a measured-fast member is cut at the floor, not 25s"
    (let [res (run-node-eval
               "import { executeWithFallback } from './src/router/client.js';
                import { createMetricsStore } from './src/router/metrics.js';
                const metricsStore = createMetricsStore();
                let seenTimeout = null;
                const fetchFn = async (_url, opts) => {
                  // Honour the abort signal like real fetch: the attempt dies
                  // when the per-model timeout fires, not when this promise does.
                  await new Promise((resolve, reject) => {
                    const t = setTimeout(resolve, 30000);
                    if (opts.signal) opts.signal.addEventListener('abort', () => {
                      clearTimeout(t);
                      reject(new Error('aborted'));
                    }, { once: true });
                  });
                  return new Response('late', { status: 200 });
                };
                const started = Date.now();
                const result = await executeWithFallback({
                  candidates: [{ providerId: 'slow-node', modelId: 'cb/fast-model', savingsPct: 99,
                                 blendedPrice: 0.01, p90Ms: 4000 }],
                  requestBody: { stream: false, messages: [{ role: 'user', content: 'hi' }] },
                  apiKey: 'test-key', metricsStore, fetchFn
                });
                console.log(JSON.stringify({
                  elapsed: Date.now() - started,
                  success: result.success,
                  status: result.status
                }));")]
      (is (< (:elapsed res) 15000) "the attempt was cut well inside the old 25s ceiling")
      (is (false? (:success res))))))
