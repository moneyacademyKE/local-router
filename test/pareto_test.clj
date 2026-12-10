(ns pareto-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

(deftest test-pareto-ranking-and-policies
  (testing "Ranks candidates correctly under different routing weights"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore, recordSample } from './src/router/metrics.js';

                const priceCache = createPriceCache([]);
                const metricsStore = createMetricsStore();

                updateSpotPrices(priceCache, [
                  { providerId: 'node-cheap', modelId: 'ali/glm-5.3', prompt: 0.0001, completion: 0.0004 },
                  { providerId: 'node-fast', modelId: 'ali/glm-5.3', prompt: 0.04, completion: 0.20 },
                  { providerId: 'node-broken', modelId: 'ali/glm-5.3', prompt: 0.01, completion: 0.03 }
                ]);

                recordSample(metricsStore, 'node-cheap', 'ali/glm-5.3', { latencyMs: 800, ttftMs: 400, success: true });
                recordSample(metricsStore, 'node-fast', 'ali/glm-5.3', { latencyMs: 120, ttftMs: 50, success: true });
                for (let i = 0; i < 5; i++) {
                  recordSample(metricsStore, 'node-broken', 'ali/glm-5.3', { latencyMs: 5000, ttftMs: 5000, success: false });
                }

                const cheapRanked = rankCandidates({
                  model: 'ali/glm-5.3',
                  priceCache,
                  metricsStore,
                  weights: { price: 0.8, speed: 0.1, quality: 0.1 }
                });

                const fastRanked = rankCandidates({
                  model: 'ali/glm-5.3',
                  priceCache,
                  metricsStore,
                  weights: { price: 0.1, speed: 0.8, quality: 0.1 }
                });

                console.log(JSON.stringify({
                  cheapWinner: cheapRanked[0].providerId,
                  fastWinner: fastRanked[0].providerId,
                  brokenExcludedOrLast: cheapRanked[cheapRanked.length - 1].providerId,
                  cheapWinnerSavings: cheapRanked[0].savingsPct
                }));")]
      (is (= "node-cheap" (:cheapWinner res)))
      (is (= "node-fast" (:fastWinner res)))
      (is (= "node-broken" (:brokenExcludedOrLast res)))
      (is (> (:cheapWinnerSavings res) 50)))))

(deftest test-sol-budget-cascade-policy
  (testing "Sol removed 2026-09-05: sol-budget chain never routes sol, even when cheap sol asks sit in the order book"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const priceCacheCheapSol = createPriceCache([]);
                const metricsStore = createMetricsStore();

                // Sol is cheap: $0.08 <= $0.10 — yet must be invisible to the chain
                updateSpotPrices(priceCacheCheapSol, [
                  { providerId: 'sol-node-1', modelId: 'cx/gpt-5.6-sol', prompt: 0.02, completion: 0.08 },
                  { providerId: 'zai-node-1', modelId: 'ali/glm-5.3', prompt: 0.01, completion: 0.04 }
                ]);
                const candidatesSolCheap = rankCandidates({
                  model: 'infered/sol-budget',
                  priceCache: priceCacheCheapSol,
                  metricsStore,
                  maxFallbackPrice: 0.10
                });

                // Expensive sol likewise: chain candidates never include it
                const priceCacheExpensiveSol = createPriceCache([]);
                updateSpotPrices(priceCacheExpensiveSol, [
                  { providerId: 'sol-node-2', modelId: 'cx/gpt-5.6-sol', prompt: 2.25, completion: 13.50 },
                  { providerId: 'zai-node-2', modelId: 'ali/glm-5.3', prompt: 0.02, completion: 0.08 },
                  { providerId: 'kimi-node-2', modelId: 'ali/kimi-k3.1-pro', prompt: 0.20, completion: 0.40 },
                  { providerId: 'terra-node-2', modelId: 'cx/gpt-6.1-terra', prompt: 0.01, completion: 0.05 },
                  { providerId: 'market-node-2', modelId: 'grok/grok-4.7', prompt: 0.01, completion: 0.03 }
                ]);
                const candidatesSolExpensive = rankCandidates({
                  model: 'infered/sol-budget',
                  priceCache: priceCacheExpensiveSol,
                  metricsStore,
                  maxFallbackPrice: 0.10
                });

                console.log(JSON.stringify({
                  firstChoiceWhenSolCheap: candidatesSolCheap[0]?.modelId,
                  firstChoiceWhenSolExpensive: candidatesSolExpensive[0]?.modelId,
                  secondChoiceWhenSolExpensive: candidatesSolExpensive[1]?.modelId,
                  thirdChoiceWhenSolExpensive: candidatesSolExpensive[2]?.modelId,
                  isSolExcludedWhenCheap: !candidatesSolCheap.some(c => c.modelId === 'cx/gpt-5.6-sol'),
                  isSolExcludedWhenExpensive: !candidatesSolExpensive.some(c => c.modelId === 'cx/gpt-5.6-sol'),
                  isKimiExcludedDueToPrice: !candidatesSolExpensive.some(c => c.modelId === 'ali/kimi-k3')
                }));")]
      (is (= "ali/glm-5.3" (:firstChoiceWhenSolCheap res)))
      (is (= "ali/glm-5.3" (:firstChoiceWhenSolExpensive res)))
      (is (= "grok/grok-4.7" (:secondChoiceWhenSolExpensive res)))
      (is (= "cx/gpt-6.1-terra" (:thirdChoiceWhenSolExpensive res)))
      (is (:isSolExcludedWhenCheap res) "cheap sol asks must not resurrect sol")
      (is (:isSolExcludedWhenExpensive res))
      (is (:isKimiExcludedDueToPrice res)))))

(deftest test-official-fallback-skipped-in-budget-cascade
  (testing "Models with no live spot asks are skipped (with a metric), never silently priced at official list in a budget cascade"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();
                // Only grok has live spot asks. The other chain members are absent from
                // the order book, so they fall back to official list prices which CANNOT
                // prove budget compliance and must be skipped, not silently disqualified.
                const cache = createPriceCache([]);
                updateSpotPrices(cache, [
                  { providerId: 'market-node-1', modelId: 'grok/grok-4.7', prompt: 0.01, completion: 0.03 }
                ]);

                const candidates = rankCandidates({
                  model: 'infered/sol-budget',
                  priceCache: cache,
                  metricsStore,
                  maxFallbackPrice: 0.10
                });

                console.log(JSON.stringify({
                  topPick: candidates[0]?.modelId,
                  noOfficialPricedCandidates: candidates.every(c => c.quote.priceSource !== 'official'),
                  officialFallbackSkips: metricsStore.usage.officialFallbackSkips || 0
                }));")]
      (is (= "grok/grok-4.7" (:topPick res)))
      (is (:noOfficialPricedCandidates res))
      (is (>= (:officialFallbackSkips res) 1)))))

(deftest test-official-last-resort-serves-counted
  (testing "Official list prices are admissible only when the last-resort rung fires (nothing passed the bounded rung), and every such serve is counted"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                // Book where the only ask is ABOVE every bounded rung: the bounded
                // tier yields zero candidates, forcing the Infinity last-resort rung.
                const makeExpensiveCache = () => {
                  const cache = createPriceCache([]);
                  updateSpotPrices(cache, [
                    { providerId: 'pricey-node-1', modelId: 'ali/glm-5.3', prompt: 0.30, completion: 0.80 }
                  ]);
                  return cache;
                };
                const makeCheapCache = () => {
                  const cache = createPriceCache([]);
                  updateSpotPrices(cache, [
                    { providerId: 'market-node-1', modelId: 'grok/grok-4.7', prompt: 0.01, completion: 0.03 }
                  ]);
                  return cache;
                };

                // Uncapped ladder [0.50, Infinity]: 0.50 rung yields nothing (only
                // $0.80 ask, officials skipped) -> Infinity rung admits officials.
                const uncappedStore = createMetricsStore();
                const uncapped = rankCandidates({ model: 'infered/glm-budget', priceCache: makeExpensiveCache(), metricsStore: uncappedStore });

                // Capped ladder [0.10, Infinity] but a $0.04 ask satisfies the
                // bounded rung -> loop stops -> Infinity never runs -> no officials.
                const cappedStore = createMetricsStore();
                const capped = rankCandidates({ model: 'infered/glm-budget', priceCache: makeCheapCache(), metricsStore: cappedStore, maxFallbackPrice: 0.10 });

                console.log(JSON.stringify({
                  uncappedCount: uncapped.length,
                  officialServed: uncapped.filter(c => c.quote.priceSource === 'official').length,
                  uncappedCounter: uncappedStore.usage.officialLastResortServes || 0,
                  cappedOfficialCount: capped.filter(c => c.quote.priceSource === 'official').length,
                  cappedCounter: cappedStore.usage.officialLastResortServes || 0
                }));")]
      (is (>= (:officialServed res) 3) "unquoted chain models admissible at the Infinity rung")
      (is (>= (:uncappedCounter res) 3) "every official serve at the last-resort rung is counted")
      (is (= 0 (:cappedOfficialCount res)) "a satisfied bounded rung admits no official-priced candidates")
      (is (= 0 (:cappedCounter res)) "bounded rungs never count official serves"))))

(deftest test-nan-quotes-never-budget-eligible
  (testing "NaN/malformed asks are unpriceable and can never pass the budget ceiling (H3)"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();
                const cache = createPriceCache([]);
                updateSpotPrices(cache, [
                  { providerId: 'nan-node', modelId: 'cx/gpt-5.6-sol', prompt: 'garbage', completion: 'garbage' },
                  { providerId: 'market-node-2', modelId: 'grok/grok-4.7', prompt: 0.01, completion: 0.03 }
                ]);

                const candidates = rankCandidates({
                  model: 'infered/sol-budget',
                  priceCache: cache,
                  metricsStore,
                  maxFallbackPrice: 0.10
                });

                console.log(JSON.stringify({
                  topPick: candidates[0]?.modelId,
                  anyNanCandidate: candidates.some(c => !Number.isFinite(c.outputTokenPrice))
                }));")]
      (is (= "grok/grok-4.7" (:topPick res)))
      (is (not (:anyNanCandidate res))))))

(deftest test-model-affinity-pins-selection
  (testing "Session affinity pins the MODEL (not just provider): last model stays selected while eligible"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();
                const cache = createPriceCache([]);
                // ali/glm-5.3 is the first quoted position (would normally win), terra61 is a later chain position
                updateSpotPrices(cache, [
                  { providerId: 'zai-node-1', modelId: 'ali/glm-5.3', prompt: 0.01, completion: 0.04 },
                  { providerId: 'terra-node-1', modelId: 'cx/gpt-6.1-terra', prompt: 0.01, completion: 0.05 }
                ]);

                const withoutAffinity = rankCandidates({
                  model: 'infered/sol-budget',
                  priceCache: cache,
                  metricsStore,
                  maxFallbackPrice: 0.10
                });

                const withAffinity = rankCandidates({
                  model: 'infered/sol-budget',
                  priceCache: cache,
                  metricsStore,
                  maxFallbackPrice: 0.10,
                  sessionAffinityModel: 'cx/gpt-6.1-terra'
                });

                console.log(JSON.stringify({
                  defaultPick: withoutAffinity[0]?.modelId,
                  pinnedPick: withAffinity[0]?.modelId
                }));")]
      (is (= "ali/glm-5.3" (:defaultPick res)))
      (is (= "cx/gpt-6.1-terra" (:pinnedPick res))))))

(deftest test-elastic-budget-escalation-ladder
  (testing "Two-rung ladder: $0.50 tier-0, then any-verified-ask fallback — escalates when prices rise, never fails"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();

                // Case 1: Models available at <= $0.50 (normal weather)
                const cache1 = createPriceCache([]);
                updateSpotPrices(cache1, [
                  { providerId: 'p1', modelId: 'ali/glm-5.3', prompt: 0.05, completion: 0.08 }
                ]);
                const res1 = rankCandidates({ model: 'infered/glm-budget', priceCache: cache1, metricsStore });

                // Case 2: Output price surges to $0.65 (over tier-0 $0.50 -> unconstrained fallback tier)
                const cache2 = createPriceCache([]);
                updateSpotPrices(cache2, [
                  { providerId: 'p2', modelId: 'ali/glm-5.3', prompt: 0.10, completion: 0.65 }
                ]);
                const res2 = rankCandidates({ model: 'infered/glm-budget', priceCache: cache2, metricsStore });

                console.log(JSON.stringify({
                  tier1: res1[0]?.budgetTier,
                  tier1Escalation: res1[0]?.escalationLevel,
                  tier2Tier: res2[0]?.budgetTier,
                  tier2Escalation: res2[0]?.escalationLevel,
                  tier2Served: res2.length > 0
                }));")]
      (is (== 0.50 (:tier1 res)))
      (is (= 0 (:tier1Escalation res)))
      (is (= "unconstrained-fallback" (:tier2Tier res)))
      (is (= 1 (:tier2Escalation res)))
      (is (:tier2Served res) "over-budget prices escalate a tier instead of failing"))))

(deftest test-glm-budget-cascade-behavior
  (testing "glm-budget routes as a budget cascade over the sol-free chain; sol-budget is the same chain now"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const priceCache = createPriceCache([]);
                const metricsStore = createMetricsStore();

                updateSpotPrices(priceCache, [
                  { providerId: 'market-node', modelId: 'grok/grok-4.7', prompt: 0.03, completion: 0.05 },
                  { providerId: 'n-glm', modelId: 'ali/glm-5.3', prompt: 0.10, completion: 0.08 },
                  { providerId: 'n-kimi', modelId: 'ali/kimi-k3.1-pro', prompt: 0.08, completion: 0.12 },
                  { providerId: 'n-terra', modelId: 'cx/gpt-6.1-terra', prompt: 0.15, completion: 0.20 },
                  { providerId: 'n-sol', modelId: 'cx/gpt-5.6-sol', prompt: 1.00, completion: 0.05 }
                ]);

                const glmRanked = rankCandidates({ model: 'infered/glm-budget', priceCache, metricsStore });
                const solRanked = rankCandidates({ model: 'infered/sol-budget', priceCache, metricsStore, maxFallbackPrice: 0.10 });

                console.log(JSON.stringify({
                  glmWinner: glmRanked[0] && glmRanked[0].modelId,
                  glmChain: glmRanked.map(c => c.modelId),
                  glmEscalation: glmRanked[0] && glmRanked[0].escalationLevel,
                  glmIsCascade: glmRanked[0] && typeof glmRanked[0].budgetTier === 'number',
                  solWinner: solRanked[0] && solRanked[0].modelId
                }));")]
      (is (= "ali/glm-5.3" (:glmWinner res))
          "first chain position under the $0.50 tier-0 ceiling wins")
      (is (not-any? #(= "cx/gpt-5.6-sol" %) (:glmChain res))
          "sol must never appear in glm-budget candidates, even with a cheap spot ask")
      (is (= "ali/glm-5.3" (:solWinner res))
          "sol-budget resolves to the same sol-free chain — cheap sol asks stay invisible")
      (is (= ["ali/glm-5.3" "grok/grok-4.7" "ali/kimi-k3.1-pro" "cx/gpt-6.1-terra"] (:glmChain res))
          "full chain in cascade order — kimi-3.1-pro (0.12) and terra-6.1 (0.20) are tier-0 eligible under $0.50")
      (is (= 0 (:glmEscalation res)))
      (is (:glmIsCascade res) "must take the ordered budget-cascade path"))))

(deftest test-astra-budget-cascade-behavior
  (testing "astra-budget defers an unquoted head and promotes it once the market lists it"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();

                // Scenario 1 — today's live market: no astra quotes anywhere
                const noAstra = createPriceCache([]);
                updateSpotPrices(noAstra, [
                  { providerId: 'n-kimi', modelId: 'ali/kimi-k3.1-pro', prompt: 0.08, completion: 0.12 },
                  { providerId: 'market-node', modelId: 'grok/grok-4.7', prompt: 0.10, completion: 0.08 }
                ]);
                const deferred = rankCandidates({ model: 'infered/astra-budget', priceCache: noAstra, metricsStore });

                // Scenario 2 — astra lists a spot ask 2.5x OVER the $0.10 ceiling:
                // it must STILL become the head (price-exempt, owner directive)
                const withAstra = createPriceCache([]);
                updateSpotPrices(withAstra, [
                  { providerId: 'n-astra', modelId: 'cx/gpt-6-astra', prompt: 0.50, completion: 0.25 },
                  { providerId: 'n-kimi', modelId: 'ali/kimi-k3.1-pro', prompt: 0.08, completion: 0.12 },
                  { providerId: 'market-node', modelId: 'grok/grok-4.7', prompt: 0.10, completion: 0.08 }
                ]);
                const promoted = rankCandidates({ model: 'infered/astra-budget', priceCache: withAstra, metricsStore });

                console.log(JSON.stringify({
                  deferredWinner: deferred[0] && deferred[0].modelId,
                  deferredChain: deferred.map(c => c.modelId),
                  deferredIsCascade: deferred[0] && typeof deferred[0].budgetTier === 'number',
                  promotedWinner: promoted[0] && promoted[0].modelId
                }));")]
      (is (= "ali/kimi-k3.1-pro" (:deferredWinner res))
          "unquoted head is skipped; next chain position carries traffic")
      (is (not-any? #(= "cx/gpt-6-astra" %) (:deferredChain res))
          "astra must not appear as a candidate without verified spot asks")
      (is (= ["ali/kimi-k3.1-pro"] (:deferredChain res))
          "kimi-3.1-pro (0.12) and grok (0.08) are tier-0 eligible under the $0.50 ceiling; only the unquoted astra is deferred")
      (is (:deferredIsCascade res) "must take the ordered budget-cascade path")
      (is (= "cx/gpt-6-astra" (:promotedWinner res))
          "once the market lists astra, it becomes the head even OVER the ceiling (price-exempt)"))))

(deftest test-start-at-model-slices-chain
  (testing "startAtModel drops weaker head links (tier: strong); unknown start models leave the chain intact"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();
                const cache = createPriceCache([]);
                updateSpotPrices(cache, [
                  { providerId: 'n-zai', modelId: 'ali/glm-5.3', prompt: 0.02, completion: 0.04 },
                  { providerId: 'n-kimi', modelId: 'ali/kimi-k3.1-pro', prompt: 0.06, completion: 0.08 },
                  { providerId: 'n-terra', modelId: 'cx/gpt-6.1-terra', prompt: 0.07, completion: 0.09 },
                  { providerId: 'market-node', modelId: 'grok/grok-4.7', prompt: 0.01, completion: 0.03 }
                ]);

                const full = rankCandidates({ model: 'infered/glm-budget', priceCache: cache, metricsStore });
                const sliced = rankCandidates({ model: 'infered/glm-budget', priceCache: cache, metricsStore, startAtModel: 'ali/kimi-k3.1-pro' });
                const bogus = rankCandidates({ model: 'infered/glm-budget', priceCache: cache, metricsStore, startAtModel: 'cx/gpt-9-bogus' });
                const headStart = rankCandidates({ model: 'infered/glm-budget', priceCache: cache, metricsStore, startAtModel: 'ali/glm-5.3' });

                console.log(JSON.stringify({
                  fullChain: full.map(c => c.modelId),
                  slicedChain: sliced.map(c => c.modelId),
                  bogusChain: bogus.map(c => c.modelId),
                  headChain: headStart.map(c => c.modelId)
                }));")]
      (is (= ["ali/glm-5.3" "grok/grok-4.7" "ali/kimi-k3.1-pro" "cx/gpt-6.1-terra"]
             (:fullChain res)) "baseline: whole chain under the ceiling")
      (is (= ["ali/kimi-k3.1-pro" "cx/gpt-6.1-terra"] (:slicedChain res))
          "starting at kimi-k3.1-pro drops zai and the head — the strong tail only")
      (is (= (:fullChain res) (:bogusChain res)) "a start model outside the chain is ignored, never an error")
      (is (= (:fullChain res) (:headChain res)) "starting at the head is a graceful no-op"))))

(deftest test-monotonic-budget-ladder-custom-price
  (testing "Custom maxFallbackPrice produces a strictly ascending monotonic ladder"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';

                const metricsStore = createMetricsStore();
                const cache = createPriceCache([]);
                // A quote at 0.22 - above standard 0.20, but below user ceiling 0.25
                updateSpotPrices(cache, [
                  { providerId: 'p-mid', modelId: 'ali/glm-5.3', prompt: 0.05, completion: 0.22 }
                ]);

                // With maxFallbackPrice = 0.25, tier 0 should immediately accept 0.22 with budgetTier 0.25
                const ranked = rankCandidates({
                  model: 'infered/glm-budget',
                  priceCache: cache,
                  metricsStore,
                  maxFallbackPrice: 0.25
                });

                console.log(JSON.stringify({
                  winner: ranked[0]?.modelId,
                  budgetTier: ranked[0]?.budgetTier,
                  escalationLevel: ranked[0]?.escalationLevel
                }));")]
      (is (= "ali/glm-5.3" (:winner res)))
      (is (== 0.25 (:budgetTier res)))
      (is (= 0 (:escalationLevel res))))))

(deftest test-cascade-straggler-latency-penalty
  (testing "Straggler nodes with high EMA latency are penalized in cascade candidate ranking"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache, updateSpotPrices } from './src/router/pricing.js';
                import { createMetricsStore, recordSample } from './src/router/metrics.js';

                const priceCache = createPriceCache([]);
                const metricsStore = createMetricsStore();

                // Two providers for ali/glm-5.3
                // p-slow is slightly cheaper (0.030) but suffered 25s latency
                // p-fast is slightly higher (0.038) but fast (1.2s latency)
                updateSpotPrices(priceCache, [
                  { providerId: 'p-slow', modelId: 'ali/glm-5.3', prompt: 0.01, completion: 0.030 },
                  { providerId: 'p-fast', modelId: 'ali/glm-5.3', prompt: 0.01, completion: 0.038 }
                ]);

                recordSample(metricsStore, 'p-slow', 'ali/glm-5.3', { latencyMs: 25000, ttftMs: 24000, success: true });
                recordSample(metricsStore, 'p-fast', 'ali/glm-5.3', { latencyMs: 1200, ttftMs: 600, success: true });

                const ranked = rankCandidates({
                  model: 'infered/glm-budget',
                  priceCache,
                  metricsStore
                });

                console.log(JSON.stringify({
                  firstProvider: ranked[0]?.providerId,
                  secondProvider: ranked[1]?.providerId,
                  firstUtility: ranked[0]?.utility,
                  secondUtility: ranked[1]?.utility
                }));")]
      (is (= "p-fast" (:firstProvider res))
          "Fast healthy provider should beat 25s straggler despite microscopic price delta")
      (is (= "p-slow" (:secondProvider res))))))

;; rankCandidates rebuilds each member from a field whitelist, so anything the
;; ranking attached must be carried explicitly. p90Ms was not: attemptTimeoutFor
;; read null on EVERY served request and fell back to the flat 25s default,
;; while the diagnostics payload (built from the snapshot) showed it as live.
(deftest test-p90-survives-candidate-ranking
  (testing "A measured p90 reaches the served candidate instead of dying in the whitelist"
    (let [res (run-node-eval
               "import { rankCandidates } from './src/router/pareto.js';
                import { createPriceCache } from './src/router/pricing.js';
                import { createMetricsStore } from './src/router/metrics.js';
                const priceCache = createPriceCache([]);
                const metricsStore = createMetricsStore();
                const autoSnapshot = { models: [
                  { modelId: 'cb/deepseek-v4.1-flash', score: 32, prompt: 0.002, completion: 0.01, p90Ms: 12522 },
                  { modelId: 'grok/grok-4.7', score: 40, prompt: 0.003, completion: 0.02, p90Ms: null }
                ] };
                const cands = rankCandidates({ model: 'infered/auto-plus', priceCache, metricsStore, autoSnapshot });
                console.log(JSON.stringify(cands.map(c => ({ p90: c.p90Ms === undefined ? 'MISSING' : c.p90Ms }))));")]
      (is (= 12522 (:p90 (first res))) "a measured member carries its p90 to the attempt")
      (is (nil? (:p90 (second res))) "an unmeasured member stays null, not undefined"))))

