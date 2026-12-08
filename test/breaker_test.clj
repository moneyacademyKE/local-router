(ns breaker-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js-code]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js-code)]
    (if (zero? exit)
      (json/parse-string out true)
      (throw (ex-info (str "Node eval error: " err) {:err err :out out})))))

(deftest test-threshold-and-verdict
  (testing "the verdict is pure: null state is closed, a future trip is open, an expired trip admits a probe"
    (let [res (run-node-eval
               "import { evaluateBreaker, cooldownFor, FAILURE_THRESHOLD } from './src/router/breaker.js';
                const now = 1_000_000;
                console.log(JSON.stringify({
                  threshold: FAILURE_THRESHOLD,
                  cold: evaluateBreaker(null, now),
                  tripped: evaluateBreaker({ consecutiveFailures: 3, trips: 1, trippedUntil: now + 45_000 }, now),
                  expired: evaluateBreaker({ consecutiveFailures: 3, trips: 1, trippedUntil: now - 1 }, now),
                  curve: [1,2,3,4,5,6,9].map(cooldownFor),
                  zero: cooldownFor(0)
                }));")]
      (is (= 3 (:threshold res)) "trips after three consecutive unserved requests")
      (is (false? (get-in res [:cold :open])) "a session that never failed is never delayed")
      (is (true? (get-in res [:tripped :open])) "a live trip is open")
      (is (= 45 (get-in res [:tripped :retryAfterSec])) "Retry-After is the real remaining seconds")
      (is (false? (get-in res [:expired :open])) "an expired trip admits the probe")
      (is (= [60000 120000 240000 480000 900000 900000 900000] (:curve res))
          "cooldown doubles per trip and caps at 15 minutes")
      (is (= 0 (:zero res)) "no trips, no cooldown"))))

(deftest test-failure-counting-trips-and-success-resets
  (testing "three failures trip; the count is sticky across cooldowns; one success erases the row"
    (let [res (run-node-eval
               "import { noteBreakerFailure, noteBreakerSuccess, evaluateBreaker, cooldownFor } from './src/router/breaker.js';
                import { createCacheStore, getBreakerEntry } from './src/router/cache.js';

                const store = createCacheStore();
                const env = {};           // no D1: L1-only, and it must still work
                const ctx = { waitUntil: () => {} };
                const sid = 'fp-storm';
                const t0 = 5_000_000;

                const s1 = noteBreakerFailure(store, env, ctx, sid, null, t0);
                const s2 = noteBreakerFailure(store, env, ctx, sid, s1, t0 + 1000);
                const v2 = evaluateBreaker(s2, t0 + 1000);
                const s3 = noteBreakerFailure(store, env, ctx, sid, s2, t0 + 2000);
                const v3 = evaluateBreaker(s3, t0 + 2000);

                // Cooldown expires; the very next failure re-trips immediately
                // (count is sticky) with a LONGER cooldown, not a fresh ladder.
                const afterExpiry = evaluateBreaker(s3, s3.trippedUntil + 1);
                const s4 = noteBreakerFailure(store, env, ctx, sid, s3, s3.trippedUntil + 2);

                // One success erases everything.
                noteBreakerSuccess(store, env, ctx, sid);
                const cleared = getBreakerEntry(store, sid);

                console.log(JSON.stringify({
                  afterOne: v2.open,
                  afterThree: { open: v3.open, retryAfterSec: v3.retryAfterSec, trips: v3.trips },
                  probeAdmitted: afterExpiry.open,
                  retrip: { failures: s4.consecutiveFailures, trips: s4.trips,
                            cooldown: s4.trippedUntil - (s3.trippedUntil + 2) },
                  firstCooldown: cooldownFor(1),
                  cleared
                }));")]
      (is (false? (:afterOne res)) "two failures are not enough to trip")
      (is (true? (get-in res [:afterThree :open])) "the third consecutive failure trips")
      (is (= 60 (get-in res [:afterThree :retryAfterSec])) "first trip is a 60s cooldown")
      (is (= 1 (get-in res [:afterThree :trips])) "trip count is recorded")
      (is (false? (:probeAdmitted res)) "after the cooldown a request is admitted again")
      (is (= 2 (get-in res [:retrip :trips])) "a failed probe is a new trip, not a fresh ladder")
      (is (= 120000 (get-in res [:retrip :cooldown])) "and its cooldown doubles")
      (is (nil? (:cleared res)) "one served request erases the breaker"))))

(deftest test-d1-persistence-and-degradation
  (testing "the trip is written to D1; a throwing D1 degrades to memory instead of breaking routing"
    (let [res (run-node-eval
               "import { noteBreakerFailure, noteBreakerSuccess, getBreakerState } from './src/router/breaker.js';
                import { createCacheStore } from './src/router/cache.js';

                const writes = [];
                const fakeDb = {
                  prepare(sql) {
                    return { bind: (...args) => ({
                      run: async () => { writes.push({ sql, args }); return { success: true }; },
                      first: async () => null
                    }) };
                  }
                };
                const store = createCacheStore();
                const ctx = { waitUntil: (p) => p };

                const s = noteBreakerFailure(store, { ROUTING_DB: fakeDb }, ctx, 'fp-d1', null, 9_000_000);
                noteBreakerSuccess(store, { ROUTING_DB: fakeDb }, ctx, 'fp-d1');

                // A D1 that throws on everything must never throw out of the
                // breaker: observability degrades, routing continues.
                const brokenDb = { prepare() { throw new Error('D1 down'); } };
                const store2 = createCacheStore();
                const degraded = noteBreakerFailure(store2, { ROUTING_DB: brokenDb }, ctx, 'fp-broken', null, 9_000_000);
                const read = await getBreakerState(store2, 'fp-broken', { ROUTING_DB: brokenDb });

                console.log(JSON.stringify({
                  state: s,
                  writeSqls: writes.map(w => w.sql.slice(0, 40)),
                  insertArgs: writes[0] ? writes[0].args : null,
                  deleted: writes.some(w => w.sql.startsWith('DELETE FROM session_breakers')),
                  degradedFailures: degraded.consecutiveFailures,
                  degradedRead: read
                }));")]
      (is (= 1 (:degradedFailures res)) "a throwing D1 still counts the failure in memory")
      (is (= 1 (get-in res [:degradedRead :consecutiveFailures])) "and still reads it back")
      (is (some #(clojure.string/starts-with? % "INSERT INTO session_breakers") (:writeSqls res))
          "the trip is persisted as an upsert")
      (is (= "fp-d1" (first (:insertArgs res))) "the row is keyed by session id")
      (is (true? (:deleted res)) "a success deletes the row"))))

(deftest test-worker-gate-returns-429
  (testing "a tripped session is refused before any upstream attempt, with Retry-After"
    (let [res (run-node-eval
               "import worker from './src/worker.js';

                const trippedRow = { consecutive_failures: 3, trips: 1, tripped_until: Date.now() + 30_000 };
                const env = {
                  ROUTING_DB: {
                    prepare(sql) {
                      return { bind: () => ({
                        first: async () => sql.includes('session_breakers') ? trippedRow : null,
                        run: async () => ({ success: true })
                      }) };
                    }
                  }
                };
                const ctx = { waitUntil: () => {} };

                const req = new Request('https://edge.infered.ai/v1/chat/completions', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Session-ID': 'fp-tripped' },
                  body: JSON.stringify({ model: 'infered/glm-budget', messages: [{ role: 'user', content: 'hello' }] })
                });
                const res = await worker.fetch(req, env, ctx);
                const body = await res.json();

                console.log(JSON.stringify({
                  status: res.status,
                  retryAfter: res.headers.get('retry-after'),
                  reason: body.error.reason,
                  type: body.error.type,
                  message: body.error.message,
                  hasChoices: !!body.choices
                }));")]
      (is (= 429 (:status res)) "a tripped session is refused, not handed another ladder")
      (is (= "30" (:retryAfter res)) "Retry-After carries the remaining cooldown")
      (is (= "session_breaker_open" (:reason res)) "the reason is distinct in the body")
      (is (= "rate_limit_error" (:type res)) "[OI]-shaped error type")
      (is (false? (:hasChoices res)) "no completion is fabricated")
      (is (clojure.string/includes? (:message res) "consecutive failed routes") "the message says why"))))

(deftest test-counts-against-breaker-rule
  (testing "only an unserved request that burned an upstream attempt counts"
    (let [res (run-node-eval
               "import { countsAgainstBreaker } from './src/router/breaker.js';
                console.log(JSON.stringify({
                  served: countsAgainstBreaker({ success: true, attempts: 1 }),
                  burned: countsAgainstBreaker({ success: false, attempts: 4 }),
                  clientBug: countsAgainstBreaker({ success: false, attempts: 0 }),
                  noAttemptsField: countsAgainstBreaker({ success: false }),
                  nothing: countsAgainstBreaker(null)
                }));")]
      (is (false? (:served res)) "a served request never counts")
      (is (true? (:burned res)) "an unserved request that burned attempts counts")
      (is (false? (:clientBug res)) "a client error (attempts 0) never counts")
      (is (false? (:noAttemptsField res)) "a result with no attempts counts as zero")
      (is (false? (:nothing res)) "null is never a failure"))))

