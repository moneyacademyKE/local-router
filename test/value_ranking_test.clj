(ns value-ranking-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js)]
    (if (zero? exit) (json/parse-string out true)
        (throw (ex-info (str "Node eval error: " err) {:out out})))))

(deftest account-refused-models-are-skipped-and-named
  ;; Two 403s and zero successes means this door's account refuses the model.
  ;; It must leave the served chain (every node answers the same 403) and be
  ;; named in diagnostics. One success clears the mark immediately.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cb/refused-here', score: 60, effectiveBlended: 0.2},
                {modelId: 'cb/works', score: 40, effectiveBlended: 0.3},
                {modelId: 'cb/once', score: 30, effectiveBlended: 0.4}
              ]};
              const health = {windowHours: 24, computedAt: 1,
                fleet: {ok: 10, fail: 5, rate: 0.667, fastestMs: 4000},
                models: {
                  'cb/refused-here': {ok: 0, fail: 5, rate: 0, refused: 5, avgMs: null},
                  'cb/works': {ok: 9, fail: 1, rate: 0.9, refused: 0, avgMs: 4000},
                  'cb/once': {ok: 1, fail: 4, rate: 0.2, refused: 3, avgMs: 5000}
                }};
              const out = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                order: out.models.map(m => m.modelId),
                refused: out.health.refused,
                tiers: out.models.map(m => [m.modelId, m.valueTier])
              }));")]
    (is (= ["cb/works" "cb/once"] (:order res)) "the refused model leaves the served chain")
    (is (= "cb/refused-here" (:modelId (first (:refused res)))))
    (is (= 5 (:refusals (first (:refused res)))))
    (is (some #(= ["cb/once" "proven"] %) (:tiers res)) "one success clears the refusal")))

(deftest a-fully-refused-chain-is-not-emptied
  ;; Skipping must never produce a chain with no members: if everything is
  ;; refused, the members stay and the request fails with the real reason.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [{modelId: 'cb/only', score: 50, effectiveBlended: 0.2}]};
              const health = {windowHours: 24, computedAt: 1,
                fleet: {ok: 0, fail: 6, rate: 0, fastestMs: null},
                models: {'cb/only': {ok: 0, fail: 6, rate: 0, refused: 6, avgMs: null}}};
              const out = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({served: out.models.map(m => m.modelId), tier: out.models[0].valueTier}));")]
    (is (= ["cb/only"] (:served res)) "a fully refused chain is served anyway")
    (is (= "refused" (:tier res)))))
(deftest value-orders-by-intelligence-reliability-speed-and-cost
  ;; Fleet: 180 ok / 40 fail (rate 0.818), fastest measured member 3000ms.
  ;; X: score 60, $0.60/M, 90 ok / 10 fail, 10s  -> reliability 0.893, speed 0.3
  ;; Y: score 40, $0.40/M, 90 ok / 10 fail,  3s  -> reliability 0.893, speed 1.0
  ;; Z: score 50, $0.50/M,  0 ok / 20 fail,  --  -> reliability 0.273, speed 0
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'x/smart-slow', score: 60, effectiveBlended: 0.6},
                {modelId: 'y/cheap-fast', score: 40, effectiveBlended: 0.4},
                {modelId: 'z/dead', score: 50, effectiveBlended: 0.5}
              ]};
              const health = {windowHours: 24, computedAt: 1,
                fleet: {ok: 180, fail: 40, rate: 0.818, fastestMs: 3000},
                models: {
                  'x/smart-slow': {ok: 90, fail: 10, avgMs: 10000},
                  'y/cheap-fast': {ok: 90, fail: 10, avgMs: 3000},
                  'z/dead': {ok: 0, fail: 20, avgMs: null}
                }};
              const ranked = applyValueRanking(snapshot, health);
              const pick = id => ranked.models.filter(m => m.modelId === id)[0];
              console.log(JSON.stringify({
                order: ranked.models.map(m => m.modelId),
                fleetRate: ranked.health.fleetRate,
                fastestMs: ranked.health.fastestMs,
                x: pick('x/smart-slow'), y: pick('y/cheap-fast'), z: pick('z/dead')
              }));")]
    (is (= ["y/cheap-fast" "x/smart-slow" "z/dead"] (:order res))
        "a cheap, fast, reliable member outranks a smarter but 3.3x slower and 1.5x dearer one")
    (is (= 0.818 (:fleetRate res)))
    (is (= 3000 (:fastestMs res)))
    (is (= {:reliability 0.893 :speed 0.3 :valueScore 26.776 :valueTier "proven"}
           (select-keys (:x res) [:reliability :speed :valueScore :valueTier]))
        "value = score x reliability x speed / effectiveBlended = 60 x 0.893 x 0.3 / 0.6")
    (is (= {:reliability 0.893 :speed 1 :valueScore 89.255 :valueTier "proven"}
           (select-keys (:y res) [:reliability :speed :valueScore :valueTier]))
        "the fastest measured member carries no speed penalty: 40 x 0.893 x 1 / 0.4")
    (is (= {:reliability 0.273 :speed 0 :valueScore 0 :valueTier "disproven"}
           (select-keys (:z res) [:reliability :speed :valueScore :valueTier]))
        "a member that was tried and never once answered has zero value — it cannot serve")))

(deftest unproven-members-rank-between-proven-and-disproven
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'a/proven', score: 30, effectiveBlended: 0.3},
                {modelId: 'b/untested', score: 90, effectiveBlended: 0.9},
                {modelId: 'c/dead', score: 80, effectiveBlended: 0.8}
              ]};
              const health = {windowHours: 24, computedAt: 1,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                models: {
                  'a/proven': {ok: 90, fail: 10, avgMs: 2000},
                  'c/dead': {ok: 0, fail: 12, avgMs: null}
                }};
              const ranked = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                order: ranked.models.map(m => m.modelId),
                tiers: ranked.models.map(m => m.valueTier),
                untested: ranked.models.filter(m => m.modelId === 'b/untested')[0]
              }));")]
    (is (= ["a/proven" "b/untested" "c/dead"] (:order res))
        "no evidence is not evidence of absence: an untested member sits behind measured winners and ahead of proven failures")
    (is (= ["proven" "unproven" "disproven"] (:tiers res)))
    (is (= {:reliability 0.9 :speed 1 :measuredAttempts 0}
           (select-keys (:untested res) [:reliability :speed :measuredAttempts]))
        "an untested member carries the fleet rate and no speed penalty")))

(deftest attempts-are-recorded-one-row-per-upstream-try
  (let [res (run-node-eval
             "import { recordAttempts } from './src/router/health.js';
              const writes = [];
              const db = {prepare(sql) { return {bind(...args) { return {sql, args, async run() {}}; }}; },
                async batch(stmts) { writes.push(...stmts); }};
              const n = await recordAttempts({ROUTING_DB: db}, {
                requestedModel: 'infered/auto',
                failoverErrors: [
                  {modelId: 'cx/gpt-6.1-terra', providerId: 'inferhub-auto', status: 503, latencyMs: 410, error: 'no available provider'},
                  {modelId: 'ag/gemini-4-carbon', providerId: 'inferhub-auto', status: 403, latencyMs: 385, error: 'model disabled'}
                ],
                served: {modelId: 'grok/grok-4.7', providerId: 'inferhub-auto'},
                servedLatencyMs: 3011.4
              });
              console.log(JSON.stringify({n, rows: writes.map(w => w.args)}));")]
    (is (= 3 (:n res)) "two failed attempts plus the one that answered")
    (is (= [["infered/auto" "cx/gpt-6.1-terra" "inferhub-auto" 0 503 410 "no available provider"]
            ["infered/auto" "ag/gemini-4-carbon" "inferhub-auto" 0 403 385 "model disabled"]
            ["infered/auto" "grok/grok-4.7" "inferhub-auto" 1 200 3011 nil]]
           (mapv vec (:rows res)))
        "every attempt carries its own model, status and latency — the fact the decision row could not hold")))

(deftest one-failure-is-an-anecdote-not-a-verdict
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'a/proven', score: 30, effectiveBlended: 0.3},
                {modelId: 'b/one-bad-try', score: 90, effectiveBlended: 0.9},
                {modelId: 'c/three-bad-tries', score: 80, effectiveBlended: 0.8}
              ]};
              const health = {windowHours: 24, computedAt: 1,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                models: {
                  'a/proven': {ok: 90, fail: 10, avgMs: 2000},
                  'b/one-bad-try': {ok: 0, fail: 1, avgMs: null},
                  'c/three-bad-tries': {ok: 0, fail: 3, avgMs: null}
                }};
              const ranked = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                order: ranked.models.map(m => m.modelId),
                tiers: ranked.models.map(m => m.valueTier)}));")]
    (is (= ["proven" "unproven" "disproven"] (:tiers res))
        "one refused attempt is an anecdote; three with no answer is a verdict")
    (is (= ["a/proven" "b/one-bad-try" "c/three-bad-tries"] (:order res)))))

(deftest health-aggregate-splits-failure-classes-and-streaks
  ;; One ratio cannot tell "503 no capacity" from "403 model disabled" from a
  ;; network death, so the aggregate keeps the class, the newest verdict, and
  ;; the tail streak alongside it.
  (let [res (run-node-eval
             "import { aggregateHealth } from './src/router/health.js';
              const rows = {
                agg: [
                  {model:'grok/grok-4.7', ok:3, fail:2, avg_ms:2500, last_ok_s:1700000000, last_fail_s:1700000600},
                  {model:'ag/gemini-4-carbon', ok:0, fail:2, avg_ms:null, last_ok_s:null, last_fail_s:1700000500}
                ],
                classes: [
                  {model:'grok/grok-4.7', status:200, n:3},
                  {model:'grok/grok-4.7', status:503, n:2},
                  {model:'ag/gemini-4-carbon', status:403, n:1},
                  {model:'ag/gemini-4-carbon', status:null, n:1}
                ],
                tail: [
                  {model:'grok/grok-4.7', ok:0, status:503, error:'no available provider', rn:1},
                  {model:'grok/grok-4.7', ok:0, status:503, error:'no available provider', rn:2},
                  {model:'grok/grok-4.7', ok:1, status:200, error:null, rn:3},
                  {model:'ag/gemini-4-carbon', ok:0, status:403, error:'model disabled', rn:1}
                ]
              };
              const db = {prepare(sql) { return {bind() { return {
                async all() {
                  if (sql.includes('ROW_NUMBER')) return {results: rows.tail};
                  if (sql.includes('GROUP BY model, status')) return {results: rows.classes};
                  return {results: rows.agg};
                },
                async first() { return null; }, async run() {}
              }; }}; }};
              const h = await aggregateHealth(db, 1700000700000);
              const g = h.models['grok/grok-4.7'], c = h.models['ag/gemini-4-carbon'];
              console.log(JSON.stringify({
                grok: {ok:g.ok, fail:g.fail, avgMs:g.avgMs, lastOkAt:g.lastOkAt,
                  lastFailAt:g.lastFailAt, lastStatus:g.lastStatus, lastError:g.lastError,
                  streak:g.streak, s503:g.statusCounts['503'], s200:g.statusCounts['200']},
                carbon: {lastStatus:c.lastStatus, lastError:c.lastError, streak:c.streak,
                  network:c.statusCounts.network, avgMs:c.avgMs},
                fleet: h.fleet
              }));")]
    (is (= {:ok 3 :fail 2 :avgMs 2500 :lastOkAt 1700000000000 :lastFailAt 1700000600000
            :lastStatus 503 :lastError "no available provider" :streak 2 :s503 2 :s200 3}
           (:grok res))
        "the newest verdict, its class counts, and the tail streak all survive aggregation")
    (is (= {:lastStatus 403 :lastError "model disabled" :streak 1 :network 1 :avgMs nil}
           (:carbon res))
        "a network death and a 403 are counted separately, and a member that never answered has no speed")
    (is (= {:ok 3 :fail 4 :rate 0.429 :fastestMs 2500
            :failureClasses {:200 3 :503 2 :403 1 :network 1}}
           (:fleet res))
        "fleet totals carry the failure-class split, not just a success rate")))

(deftest a-recent-failure-cools-a-model-without-exiling-it
  ;; computedAt is the reference instant: the cooldown must be reproducible
  ;; from the cached payload, not from wall-clock time at read.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'a/just-broke', score: 60, effectiveBlended: 0.6, inCapDepth: 3},
                {modelId: 'b/steady', score: 60, effectiveBlended: 0.6, inCapDepth: 3},
                {modelId: 'c/untested', score: 90, effectiveBlended: 0.9, inCapDepth: 3}
              ]};
              const base = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                models: {
                  'a/just-broke': {ok: 50, fail: 5, avgMs: 2000,
                    lastOkAt: 1699990000000, lastFailAt: 1700000540000},
                  'b/steady': {ok: 50, fail: 5, avgMs: 2000,
                    lastOkAt: 1700000400000, lastFailAt: 1699990000000}
                }};
              const now = applyValueRanking(snapshot, base);
              const cooled = applyValueRanking(snapshot, {...base, models: {
                ...base.models,
                'a/just-broke': {...base.models['a/just-broke'], lastFailAt: 1700000600000 - 20 * 60 * 1000}
              }});
              const pick = (r, id) => r.models.filter(m => m.modelId === id)[0];
              console.log(JSON.stringify({
                order: now.models.map(m => m.modelId),
                tiers: now.models.map(m => m.valueTier),
                brokeValue: pick(now, 'a/just-broke').valueScore,
                coolingFlag: pick(now, 'a/just-broke').cooling,
                afterCooldownTiers: cooled.models.map(m => m.valueTier),
                afterCooldownOrder: cooled.models.map(m => m.modelId)
              }));")]
    (is (= ["b/steady" "a/just-broke" "c/untested"] (:order res))
        "a 91%-reliable member that failed 60s ago drops behind its steady peer but keeps its place ahead of a never-tried one: its value is measured, the untested member's is not")
    (is (= ["proven" "cooling" "unproven"] (:tiers res)))
    (is (pos? (:brokeValue res))
        "cooling is an ordering decision, not a rewrite of the measured value")
    (is (true? (:coolingFlag res)))
    (is (= ["proven" "proven" "unproven"] (:afterCooldownTiers res))
        "the same failure older than the cooldown is history, not a verdict")
    (is (= ["a/just-broke" "b/steady" "c/untested"] (:afterCooldownOrder res))
        "back in the proven tier it leads again on value")))

(deftest thin-books-rank-behind-deep-books-once-both-have-proven-themselves
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'a/deep', score: 40, effectiveBlended: 0.8, inCapDepth: 4},
                {modelId: 'b/thin', score: 60, effectiveBlended: 0.2, inCapDepth: 1}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                models: {
                  'a/deep': {ok: 40, fail: 4, avgMs: 2000, lastOkAt: 1700000500000, lastFailAt: null},
                  'b/thin': {ok: 40, fail: 4, avgMs: 2000, lastOkAt: 1700000500000, lastFailAt: null}
                }};
              const ranked = applyValueRanking(snapshot, health);
              const pick = id => ranked.models.filter(m => m.modelId === id)[0];
              console.log(JSON.stringify({
                order: ranked.models.map(m => m.modelId),
                tiers: ranked.models.map(m => m.valueTier),
                thin: pick('b/thin'), deep: pick('a/deep')
              }));")]
    (is (= ["a/deep" "b/thin"] (:order res))
        "both answered; the four-seller book still takes the head slot over the one-seller book")
    (is (= ["proven" "thin"] (:tiers res)))
    (is (true? (get-in res [:thin :thinBook])))
    (is (> (get-in res [:thin :valueScore]) (get-in res [:deep :valueScore]))
        "the thin book's measured value is not falsified to justify the order — the tier carries the supply risk")))

(deftest reorder-false-annotates-the-declared-order-without-sorting-it
  ;; The auto chain's sequence is the owner's (2026-11-21). With reorder:false
  ;; the ranking still measures every member — reliability, speed, tier,
  ;; cooling — but the members come back exactly where they were put.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'declared/slow', score: null, effectiveBlended: 0.9},
                {modelId: 'declared/fast', score: null, effectiveBlended: 0.1},
                {modelId: 'declared/dead', score: null, effectiveBlended: 0.5}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                models: {
                  'declared/slow': {ok: 40, fail: 4, avgMs: 8000, lastOkAt: 1700000500000, lastFailAt: null},
                  'declared/fast': {ok: 40, fail: 4, avgMs: 2000, lastOkAt: 1700000500000, lastFailAt: null},
                  'declared/dead': {ok: 0, fail: 20, avgMs: null, lastOkAt: null, lastFailAt: 1700000550000}
                }};
              const kept = applyValueRanking(snapshot, health, { reorder: false });
              const sorted = applyValueRanking(snapshot, health);
              const pick = (s, id) => s.models.filter(m => m.modelId === id)[0];
              console.log(JSON.stringify({
                keptOrder: kept.models.map(m => m.modelId),
                sortedOrder: sorted.models.map(m => m.modelId),
                slow: pick(kept, 'declared/slow'),
                dead: pick(kept, 'declared/dead')
              }));")]
    (is (= ["declared/slow" "declared/fast" "declared/dead"] (:keptOrder res))
        "reorder:false returns the caller's sequence untouched, even when the last member is the worst measured one")
    (is (= ["declared/fast" "declared/slow" "declared/dead"] (:sortedOrder res))
        "the default still sorts — the cascade products keep their measured order")
    (is (= {:reliability 0.907 :speed 0.25 :valueTier "proven"}
           (select-keys (:slow res) [:reliability :speed :valueTier]))
        "an annotated member still says how slow it is: 2000/8000 = 0.25 speed, reliability (40+10*0.9)/54 = 0.907")
    (is (nil? (get-in res [:slow :valueScore]))
        "a declared member has no intelligence score, so valueScore is null (unknown), never 0 (worthless)")
    (is (= "disproven" (get-in res [:dead :valueTier]))
        "20 attempts with no answer carries the strongest verdict, clock or no clock — and it is annotated where the owner put it")))

(deftest a-failure-streak-outlives-the-cooldown-clock
  ;; Measured 2026-12-10: cb/glm-5.3-flash (9 ok / 58 fail) and
  ;; zai/glm-5.3-flash (8 ok / 58 fail) sat 3rd and 4th of 158 members,
  ;; ahead of a live leader, because `cooling` expired 15 minutes after their
  ;; last failure. A dead member goes quiet BECAUSE the chain stops reaching
  ;; it, so quiet must not read as healthy. The streak is the measurement that
  ;; survives the clock; the evidence floor (HEALTH_MIN_ATTEMPTS) still gates
  ;; the stronger verdict, so one old failure on a strong record stays history.
  (let [ref 1700000600000
        three-hours-ago (- ref (* 3 60 60 1000))
        four-hours-ago (- ref (* 4 60 60 1000))
        res (run-node-eval
             (str "import { applyValueRanking } from './src/router/health.js';
              const ref = " ref ";
              const old = ref - 3 * 60 * 60 * 1000;
              const older = ref - 4 * 60 * 60 * 1000;
              const snapshot = {models: [
                {modelId: 'a/weak-and-failing', score: 28, effectiveBlended: 0.19},
                {modelId: 'b/strong-one-old-failure', score: 40, effectiveBlended: 0.4},
                {modelId: 'c/strong-but-streaking', score: 40, effectiveBlended: 0.4},
                {modelId: 'd/cleared-by-a-success', score: 40, effectiveBlended: 0.4}
              ]};
              const health = {windowHours: 24, computedAt: ref,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 6000},
                models: {
                  'a/weak-and-failing': {ok: 9, fail: 58, avgMs: 14000, lastOkAt: older, lastFailAt: old, streak: 1},
                  'b/strong-one-old-failure': {ok: 50, fail: 5, avgMs: 6000, lastOkAt: older, lastFailAt: old, streak: 1},
                  'c/strong-but-streaking': {ok: 50, fail: 5, avgMs: 6000, lastOkAt: older, lastFailAt: old, streak: 3},
                  'd/cleared-by-a-success': {ok: 50, fail: 5, avgMs: 6000, lastOkAt: old, lastFailAt: older, streak: 0}
                }};
              const ranked = applyValueRanking(snapshot, health);
              const pick = id => ranked.models.filter(m => m.modelId === id)[0];
              console.log(JSON.stringify({
                order: ranked.models.map(m => m.modelId),
                tiers: ranked.models.map(m => [m.modelId, m.valueTier]),
                weak: pick('a/weak-and-failing'),
                oneOld: pick('b/strong-one-old-failure'),
                streaking: pick('c/strong-but-streaking'),
                cleared: pick('d/cleared-by-a-success')
              }));"))
        tier (fn [id] (second (first (filter #(= id (first %)) (:tiers res)))))]
    (is (= "stalled" (tier "a/weak-and-failing"))
        "a 23%-reliable member whose newest attempt failed is stalled (weak-record band) even though the failure is 3h old")
    (is (= "proven" (tier "b/strong-one-old-failure"))
        "one old failure on a 91%-reliable record is history, not a verdict")
    (is (= "cooling" (tier "c/strong-but-streaking"))
        "three consecutive failures demote even a strong average — the evidence floor, not the ratio")
    (is (= "proven" (tier "d/cleared-by-a-success"))
        "a newer success clears the streak immediately")
    (is (= true (:stalled (:weak res)))
        "the demotion is driven by the measured streak, not the 15-minute clock")
    (is (= false (:cooling (:weak res)))
        "the clock had expired — this member was demoted on evidence alone")
    (is (= 1 (:streak (:weak res))))
    (is (pos? (:valueScore (:weak res)))
        "cooling reorders; it does not rewrite the measured value")
    (is (= ["b/strong-one-old-failure" "d/cleared-by-a-success"]
           (take 2 (:order res)))
        "the two healthy members hold the head; neither failing one may outrank them")))

(deftest a-current-refusal-overs-yesterdays-successes
  ;; The account switched a model off after it had answered two thousand
  ;; times. A verdict spread over the whole window cannot see that: it reads
  ;; yesterday's successes, keeps the model at the head of the chain, and
  ;; every request spends an attempt to relearn the same thing. The newest
  ;; attempts are the verdict.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cb/answered-then-refused', score: 60, effectiveBlended: 0.2},
                {modelId: 'cb/still-serving', score: 40, effectiveBlended: 0.3}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 200, fail: 4, rate: 0.98, fastestMs: 2000},
                models: {
                  'cb/answered-then-refused': {ok: 200, fail: 4, rate: 0.98, refused: 4, avgMs: 2000,
                    refusalStreak: 4, refusalAgeMs: 60000},
                  'cb/still-serving': {ok: 200, fail: 0, rate: 1, refused: 0, avgMs: 2000,
                    refusalStreak: 0, refusalAgeMs: null}
                }};
              const out = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                order: out.models.map(m => m.modelId),
                refused: out.health.refused,
                ttl: out.health.refusalTtlMs
              }));")]
    (is (= ["cb/still-serving"] (:order res))
        "the member that now refuses leaves the served chain even though it answered 200 times in the window")
    (is (= "cb/answered-then-refused" (:modelId (first (:refused res)))))
    (is (= 4 (:streak (first (:refused res)))))
    (is (= false (:agedOut (first (:refused res)))))
    (is (= 1800000 (:ttl res)))))

(deftest a-stale-refusal-returns-the-member-as-a-last-resort
  ;; A skipped member is never tried, so its evidence stops moving — without
  ;; an expiry the chain could not notice the account switching it back on.
  ;; The member returns demoted: last in the order, never leading.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cb/aged', score: 60, effectiveBlended: 0.2},
                {modelId: 'cb/live', score: 40, effectiveBlended: 0.3}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 50, fail: 2, rate: 0.96, fastestMs: 2000},
                models: {
                  'cb/aged': {ok: 50, fail: 2, rate: 0.96, refused: 2, avgMs: 2000,
                    refusalStreak: 2, refusalAgeMs: 4 * 60 * 60 * 1000},
                  'cb/live': {ok: 50, fail: 0, rate: 1, refused: 0, avgMs: 2000,
                    refusalStreak: 0, refusalAgeMs: null}
                }};
              const out = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                order: out.models.map(m => m.modelId),
                tiers: out.models.map(m => [m.modelId, m.valueTier]),
                refused: out.health.refused
              }));")]
    (is (= ["cb/live" "cb/aged"] (:order res))
        "the aged-out member comes back, but LAST — it may never lead the chain")
    (is (= "refused" (second (first (filter #(= "cb/aged" (first %)) (:tiers res))))))
    (is (= true (:agedOut (first (:refused res)))))))

(deftest a-vendors-verdict-does-not-overrule-a-members-own-answer
  ;; 2026-12-13: the vendor tier is a PRIOR; a member that answered is its own
  ;; EVIDENCE. With only the prior gating, one success on a member whose relay
  ;; was measured unreliable still tiered "unreliable" — below members nobody
  ;; had ever tried — and the chain then led with its unknowns instead of the
  ;; model that had actually served.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cb/answered', score: 60, effectiveBlended: 0.2},
                {modelId: 'cb/untried', score: 60, effectiveBlended: 0.2},
                {modelId: 'cb/dead', score: 60, effectiveBlended: 0.2}
              ]};
              const health = {windowHours: 24, computedAt: 1,
                fleet: {ok: 10, fail: 5, rate: 0.667, fastestMs: 4000},
                vendors: {cb: {tier: 'unreliable', attempts: 10, rate: 0.1}},
                models: {
                  'cb/answered': {ok: 1, fail: 0, rate: 1, refused: 0, avgMs: 4000},
                  'cb/dead': {ok: 0, fail: 4, rate: 0, refused: 0, avgMs: null}
                }};
              const out = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                order: out.models.map(m => m.modelId),
                tiers: out.models.map(m => [m.modelId, m.valueTier])
              }));")]
    (is (= "proven" (second (first (filter #(= "cb/answered" (first %)) (:tiers res)))))
        "a member that answered keeps its own verdict; the prior speaks only for the untried")
    (is (= "unreliable" (second (first (filter #(= "cb/untried" (first %)) (:tiers res)))))
        "a never-tried member under an unreliable relay is still demoted by the prior")
    (is (= ["cb/answered" "cb/untried" "cb/dead"] (:order res))
        "the member with its own answer leads; the disproven member stays last")))
