(ns stall-test
  "P1 (2026-12-10 audit): a stream that goes silent must end, not hang.
  The ledger held two requests 72 minutes because nothing bounded the read loop
  after the first byte."
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

(def stalled-node-js
  "A node that relays content, then holds the socket open forever."
  "const enc = new TextEncoder();
   const sse = (delta) => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\\n\\n';
   const hang = () => new Promise(() => {});
   const stalled = () => new Response(new ReadableStream({
     async start(c) {
       c.enqueue(enc.encode(sse({ content: 'partial answer' })));
       await hang();
     }
   }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
   // Heartbeat only, then silence: nothing committed, so it must splice.
   const stalledBare = () => new Response(new ReadableStream({
     async start(c) {
       c.enqueue(enc.encode(': heartbeat\\n\\n'));
       await hang();
     }
   }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
   const healthy = () => new Response(new ReadableStream({
     async start(c) {
       c.enqueue(enc.encode(sse({ content: 'recovered answer' })));
       c.enqueue(enc.encode('data: [DONE]\\n\\n'));
       c.close();
     }
   }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });")

(deftest test-silence-after-content-ends-the-stream
  (testing "Content already relayed, then silence: the client is released with what it got"
    (let [res (run-node-eval
               (str "import { executeWithFallback } from './src/router/client.js';
                     import { createMetricsStore } from './src/router/metrics.js';
                     " stalled-node-js "
                     const fetchFn = async () => stalled();
                     const started = Date.now();
                     const result = await executeWithFallback({
                       candidates: [{ providerId: 'stall-node', modelId: 'zai/glm-5.3', savingsPct: 90, blendedPrice: 0.01 }],
                       requestBody: { stream: true, messages: [{ role: 'user', content: 'hi' }] },
                       apiKey: 'test-key', metricsStore: createMetricsStore(), fetchFn,
                       stallTimeoutMs: 80
                     });
                     const reader = result.stream.getReader();
                     const dec = new TextDecoder();
                     let text = '';
                     for (;;) {
                       const { done, value } = await Promise.race([
                         reader.read(),
                         new Promise(r => setTimeout(() => r({ done: true }), 4000))
                       ]);
                       if (done) break;
                       text += dec.decode(value);
                     }
                     console.log(JSON.stringify({ elapsedMs: Date.now() - started, text }));"))
          text (:text res)]
      (is (< (:elapsedMs res) 4000) "the stream must not hold the client open")
      (is (.contains text "partial answer") "the client keeps the content it already received"))))

(deftest test-silence-before-content-splices
  (testing "Silence before any content: an ordinary miss, so the next candidate serves"
    (let [res (run-node-eval
               (str "import { executeWithFallback } from './src/router/client.js';
                     import { createMetricsStore } from './src/router/metrics.js';
                     " stalled-node-js "
                     const fetchFn = async (url, opts) =>
                       opts.headers['X-InferHub-Provider'] === 'stall-node' ? stalledBare() : healthy();
                     const result = await executeWithFallback({
                       candidates: [
                         { providerId: 'stall-node', modelId: 'zai/glm-5.3', savingsPct: 90, blendedPrice: 0.01 },
                         { providerId: 'healthy-node', modelId: 'ali/glm-5.3', savingsPct: 80, blendedPrice: 0.02 }
                       ],
                       requestBody: { stream: true, messages: [{ role: 'user', content: 'hi' }] },
                       apiKey: 'test-key', metricsStore: createMetricsStore(), fetchFn,
                       stallTimeoutMs: 80
                     });
                     const reader = result.stream.getReader();
                     const dec = new TextDecoder();
                     let text = '';
                     for (;;) {
                       const { done, value } = await Promise.race([
                         reader.read(),
                         new Promise(r => setTimeout(() => r({ done: true }), 4000))
                       ]);
                       if (done) break;
                       text += dec.decode(value);
                     }
                     console.log(JSON.stringify({ text }));"))
          text (:text res)]
      (is (.contains text "recovered answer") "the healthy candidate answered"))))
