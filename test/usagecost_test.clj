(ns usagecost-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

;; The client prices a served call from the FIRST usage frame it sees, and
;; OpenCrabs latches that frame and ignores later ones. An inline usage frame
;; carries no billed number, so leaving it intact priced every chain call from
;; the client's own table — ~100x over the real spend (live 2026-12-08).

(defn run-stream [frames]
  (run-node-eval
   (str "import { executeWithFallback } from './src/router/client.js';
         const frames = " frames ";
         const metricsStore = { usage: {}, latency: {}, market: { samples: {}, success: {} } };
         const fetchFn = async () => new Response(frames, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
         const result = await executeWithFallback({
           candidates: [{ providerId: 'cost-node', modelId: 'cb/deepseek-v4.1-flash', savingsPct: 99,
                          blendedPrice: 0.01, quote: { prompt: 0.01, completion: 0.01 } }],
           requestBody: { stream: true, messages: [{ role: 'user', content: 'hi' }] },
           apiKey: 'test-key', metricsStore, fetchFn
         });
         const reader = result.stream.getReader();
         const dec = new TextDecoder();
         let received = '';
         try { for (;;) { const { done, value } = await reader.read(); if (done) break; received += dec.decode(value, { stream: true }); } } catch (e) {}
         const usageFrames = received.split(/\\r?\\n/).filter(l => l.startsWith('data:') && l.includes('\\\"usage\\\"'));
         const costs = [];
         for (const l of usageFrames) { try { const j = JSON.parse(l.slice(5).trim()); if (j.usage) costs.push(j.usage.cost === undefined ? null : j.usage.cost); } catch (e) {} }
         const m = result.getMetrics();
         console.log(JSON.stringify({
           success: result.success,
           usageFrameCount: usageFrames.length,
           costs: costs,
           ledgerCost: m.usage ? m.usage.costUsd : null,
           ledgerPrompt: m.usage ? m.usage.promptTokens : null,
           hasDone: received.includes('[DONE]')
         }));")))

(deftest test-inline-usage-is-stripped-and-billed-cost-wins
  (testing "An inline usage frame is forwarded WITHOUT usage, so the client's first (and only) usage frame is the billed one"
    (let [res (run-stream
               "'data: {\\\"choices\\\":[{\\\"delta\\\":{\\\"content\\\":\\\"hi\\\"}}],\\\"usage\\\":{\\\"prompt_tokens\\\":30,\\\"completion_tokens\\\":5}}\\n\\n' +
                'data: {\\\"choices\\\":[],\\\"usage\\\":{\\\"prompt_tokens\\\":30,\\\"completion_tokens\\\":5,\\\"cost\\\":0.00001}}\\n\\n' +
                'data: [DONE]\\n\\n'")]
      (is (:success res))
      (is (= 1 (:usageFrameCount res)) "exactly one usage frame reaches the client")
      (is (= [0.00001] (:costs res)) "and it carries the seller's billed number")
      (is (= 0.00001 (:ledgerCost res)) "the ledger records the billed number, not a table guess")
      (is (:hasDone res)))))

(deftest test-unpriced-usage-is-priced-from-the-serving-quote
  (testing "A usage frame with no billed cost is stamped from the candidate's own quote — never left unpriced"
    (let [res (run-stream
               "'data: {\\\"choices\\\":[{\\\"delta\\\":{\\\"content\\\":\\\"hi\\\"}}]}\\n\\n' +
                'data: {\\\"choices\\\":[],\\\"usage\\\":{\\\"prompt_tokens\\\":1000000,\\\"completion_tokens\\\":0}}\\n\\n' +
                'data: [DONE]\\n\\n'")]
      (is (:success res))
      (is (= 1 (:usageFrameCount res)))
      (is (number? (first (:costs res))) "cost is present")
      (is (pos? (first (:costs res))) "and non-zero")
      (is (= (first (:costs res)) (:ledgerCost res)) "client and ledger agree"))))

(deftest test-inline-only-upstream-gets-a-synthesized-tail
  (testing "An upstream that only ever inlines usage still leaves the client with tokens and a cost"
    (let [res (run-stream
               "'data: {\\\"choices\\\":[{\\\"delta\\\":{\\\"content\\\":\\\"hi\\\"}}],\\\"usage\\\":{\\\"prompt_tokens\\\":500,\\\"completion_tokens\\\":9}}\\n\\n' +
                'data: [DONE]\\n\\n'")]
      (is (:success res))
      (is (= 1 (:usageFrameCount res)) "the stripped inline frame is replaced by exactly one trailing frame")
      (is (= 500 (:ledgerPrompt res)) "with the tokens intact")
      (is (pos? (first (:costs res))) "and a numeric cost"))))
