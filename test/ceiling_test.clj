(ns ceiling-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

(deftest caller-max-price-is-a-ceiling-not-a-preference
  ;; Audit P7 (2026-12-10): the cascade ladder was [cap, Infinity], so a caller
  ;; who said max_price 0.10 could be served by a model far above it while the
  ;; decision row recorded 0.10 as if it had been honoured. A cap is now the
  ;; whole ladder: nothing above it is ever a candidate.
  (let [res (run-node-eval
             "import { rankCandidates } from './src/router/pareto.js';
              import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
              import { createMetricsStore } from './src/router/metrics.js';

              const priceCache = createPriceCache([]);
              const metricsStore = createMetricsStore();
              // Every member of the glm-budget cascade priced well ABOVE the cap.
              updateSpotPrices(priceCache, [
                { providerId: 'dear-node', modelId: 'zai/glm-5.4', prompt: 2, completion: 4 },
                { providerId: 'dear-node', modelId: 'ali/glm-5.3', prompt: 2, completion: 4 },
                { providerId: 'dear-node', modelId: 'grok/grok-4.7', prompt: 2, completion: 4 }
              ]);

              const capped = rankCandidates({
                model: 'infered/glm-budget', priceCache, metricsStore, maxFallbackPrice: 0.10
              });
              const uncapped = rankCandidates({
                model: 'infered/glm-budget', priceCache, metricsStore, maxFallbackPrice: null
              });

              console.log(JSON.stringify({
                cappedCount: capped.length,
                cappedMaxOutput: capped.length ? Math.max(...capped.map(c => c.outputTokenPrice ?? 0)) : null,
                uncappedCount: uncapped.length,
                uncappedMaxOutput: uncapped.length ? Math.max(...uncapped.map(c => c.outputTokenPrice ?? 0)) : null
              }));")]
    (is (= 0 (:cappedCount res))
        "P7: nothing above the caller's cap may be a candidate")
    (is (> (:uncappedCount res) 0)
        "without a cap the same chain still serves, so the cap is what excluded it")
    (is (> (:uncappedMaxOutput res) 0.10)
        "the uncapped pool really does sit above 0.10 — the cap is doing work")))
