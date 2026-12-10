(ns usage-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

(deftest test-usage-frame-captured
  (testing "usage frames (trailing or embedded) are captured for the ledger, never hardcoded 20/30"
    (let [res (run-node-eval
               "import { executeWithFallback } from './src/router/client.js';

                const frames = [
                  'data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"Hi\"}}]}\\n\\n',
                  'data: {\"id\":\"x\",\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":7,\"total_tokens\":18,\"prompt_tokens_details\":{\"cached_tokens\":4}}}\\n\\n',
                  'data: [DONE]\\n\\n'
                ].join('');
                const metricsStore = { usage: {}, latency: {}, market: { samples: {}, success: {} } };
                const fetchFn = async () => new Response(frames, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

                const result = await executeWithFallback({
                  candidates: [{ providerId: 'u-node', modelId: 'test/retired-glm-model', savingsPct: 95, blendedPrice: 0.06, quote: { prompt: 0.1, completion: 0.05 } }],
                  requestBody: { stream: true, messages: [{ role: 'user', content: 'hi' }] },
                  apiKey: 'test-key',
                  metricsStore,
                  fetchFn
                });
                const reader = result.stream.getReader();
                const dec = new TextDecoder();
                let received = '';
                try { for (;;) { const { done, value } = await reader.read(); if (done) break; received += dec.decode(value, { stream: true }); } } catch (e) {}
                const m = result.getMetrics();
                console.log(JSON.stringify({
                  success: result.success,
                  hasDone: received.includes('[DONE]'),
                  usageRelayed: received.includes('\\\"prompt_tokens\\\":11'),
                  promptTokens: m.usage ? m.usage.promptTokens : 'absent',
                  completionTokens: m.usage ? m.usage.completionTokens : 'absent',
                  cachedTokens: m.usage ? m.usage.cachedTokens : 'absent',
                  costUsd: m.usage ? m.usage.costUsd : 'absent'
                }));")]
      (is (:success res) "stream completes")
      (is (:hasDone res))
      (is (:usageRelayed res) "the usage frame relays to the client untouched")
      (is (= 11 (:promptTokens res)) "prompt tokens captured from the usage frame")
      (is (= 7 (:completionTokens res)) "completion tokens captured from the usage frame")
      (is (= 4 (:cachedTokens res)) "cached tokens captured from prompt_tokens_details")
      (is (number? (:costUsd res)) "cost computed from the spot quote when upstream reports none"))))

(deftest no-fabricated-usage-when-the-provider-reports-none
  ;; Audit P8 (2026-12-10): two different invented defaults for the same missing
  ;; fact — {15,25,40} at the attempt boundary and {20,30} in the loop. A
  ;; provider that reports nothing must leave the ledger empty, the same way
  ;; the streaming path already does, never bill an estimate nobody measured.
  (let [res (run-node-eval
             "import { executeWithFallback } from './src/router/client.js';
              import { createMetricsStore } from './src/router/metrics.js';

              const metricsStore = createMetricsStore();
              const fetchFn = async () => new Response(JSON.stringify({
                choices: [{ index: 0, message: { role: 'assistant', content: 'no usage here' } }]
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });

              const result = await executeWithFallback({
                candidates: [{ providerId: 'quiet-node', modelId: 'ali/glm-5.3',
                               blendedPrice: 0.01, quote: { prompt: 0.01, completion: 0.02 }, savingsPct: 90 }],
                requestBody: { messages: [{ role: 'user', content: 'hi' }] },
                apiKey: 'test-key', metricsStore, fetchFn
              });

              console.log(JSON.stringify({
                success: result.success,
                usage: result.usage,
                promptTokens: metricsStore.usage.promptTokens,
                completionTokens: metricsStore.usage.completionTokens,
                totalCostUsd: metricsStore.usage.totalCostUsd
              }));")]
    (is (:success res) "the call still succeeds")
    (is (nil? (:usage res)) "absent usage stays absent, not a fabricated object")
    (is (= 0 (:promptTokens res)) "no invented prompt tokens")
    (is (= 0 (:completionTokens res)) "no invented completion tokens")
    (is (= 0 (:totalCostUsd res)) "no invented spend")))
