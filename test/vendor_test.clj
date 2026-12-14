(ns vendor-test
  (:require [clojure.test :refer [deftest is testing]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

(defn run-node-eval [js]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js)]
    (if (zero? exit) (json/parse-string out true)
        (throw (ex-info (str "Node eval error: " err) {:out out})))))

;; The relay behind a model can refuse everything it carries, and the
;; per-model ledger cannot see that — each of its models looks merely
;; untested, so the chain keeps buying from it (owner directive 2026-12-04:
;; "demote providers that are unreliable"). These tests pin the rule AND the
;; two ways it must not fire: without evidence, and against a member whose
;; own evidence is strong.

(deftest the-vendor-of-a-model-is-its-first-path-segment
  (let [res (run-node-eval
             "import { vendorOf } from './src/router/vendor.js';
              console.log(JSON.stringify({
                scoped: vendorOf('cb/deepseek-v4.1-flash'),
                nested: vendorOf('cp/cline-pass/deepseek-v4.1-flash'),
                alias: vendorOf('anime-xl'),
                empty: vendorOf(''),
                missing: vendorOf(undefined)
              }));")]
    (is (= "cb" (:scoped res)) "a scoped id names its vendor")
    (is (= "cp" (:nested res)) "a nested id names the same vendor as its sibling")
    (is (nil? (:alias res)) "an alias id names no vendor, so it can never be demoted")
    (is (nil? (:empty res)))
    (is (nil? (:missing res)))))

(deftest a-verdict-needs-evidence-not-just-a-bad-vendor-name
  (let [res (run-node-eval
             "import { vendorTier, VENDOR_MIN_ATTEMPTS, VENDOR_MIN_FAILED_MODELS } from './src/router/vendor.js';
              const rows = [
                {ok: 0, attempts: 274, failedModels: 28},
                {ok: 0, attempts: 4, failedModels: 4},
                {ok: 0, attempts: 20, failedModels: 1},
                {ok: 3, attempts: 20, failedModels: 17},
                {ok: 12, attempts: 20, failedModels: 8},
                {ok: 0, attempts: 0, failedModels: 0}
              ];
              console.log(JSON.stringify({
                verdicts: rows.map(r => vendorTier(r)),
                minAttempts: VENDOR_MIN_ATTEMPTS,
                minModels: VENDOR_MIN_FAILED_MODELS
              }));")]
    (is (= ["unreliable" nil nil "unreliable" nil nil] (:verdicts res))
        "a dead relay is convicted on enough attempts, failures spread over more than one model, and a dead success rate")
    (is (= 8 (:minAttempts res)))
    (is (= 2 (:minModels res)) "one broken model is not a broken relay")))

(deftest a-dead-vendor-demotes-its-members
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cb/deepseek-v4.1-flash', score: 40, effectiveBlended: 0.04, inCapDepth: 3},
                {modelId: 'cmc/Qwen/Qwen3.7-Max', score: 90, effectiveBlended: 0.9, inCapDepth: 3}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                vendors: {
                  'cmc': {ok: 0, attempts: 274, failedModels: 28, rate: 0, tier: 'unreliable'}
                },
                models: {
                  'cb/deepseek-v4.1-flash': {ok: 90, fail: 10, avgMs: 2000, lastOkAt: 1700000500000, lastFailAt: null}
                }};
              const ranked = applyValueRanking(snapshot, health);
              const pick = id => ranked.models.filter(m => m.modelId === id)[0];
              console.log(JSON.stringify({
                order: ranked.models.map(m => m.modelId),
                tiers: ranked.models.map(m => m.valueTier),
                dead: pick('cmc/Qwen/Qwen3.7-Max')
              }));")]
    (is (= ["cb/deepseek-v4.1-flash" "cmc/Qwen/Qwen3.7-Max"] (:order res))
        "an untried member of a relay that has never answered ranks behind a member whose relay answers")
    (is (= ["proven" "unreliable"] (:tiers res)))
    (is (= "cmc" (get-in res [:dead :vendor])) "the member says which relay demoted it")
    (is (= 274 (get-in res [:dead :vendorAttempts])) "and how much evidence convicted that relay")))

(deftest a-healthy-vendor-is-left-alone
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cb/deepseek-v4.1-flash', score: 40, effectiveBlended: 0.04, inCapDepth: 3}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                vendors: {
                  'cb': {ok: 1969, attempts: 2505, failedModels: 12, rate: 0.786, tier: null}
                },
                models: {
                  'cb/deepseek-v4.1-flash': {ok: 90, fail: 10, avgMs: 2000, lastOkAt: 1700000500000, lastFailAt: null}
                }};
              const ranked = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                tiers: ranked.models.map(m => m.valueTier),
                vendorTier: ranked.models[0].vendorTier,
                rate: ranked.models[0].vendorRate
              }));")]
    (is (= ["proven"] (:tiers res)) "a relay that answers keeps its place")
    (is (nil? (:vendorTier res)) "no verdict on the relay means no demotion")
    (is (= 0.786 (:rate res)) "the relay's measured rate rides along for the record")))

(deftest a-member-with-strong-own-evidence-survives-the-relay-prior
  ;; One good model must not be exiled because its relay's OTHER models are
  ;; dead. The member's own ledger is the stronger evidence.
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cmc/Qwen/Qwen3.7-Max', score: 90, effectiveBlended: 0.9, inCapDepth: 3}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                vendors: {
                  'cmc': {ok: 0, attempts: 274, failedModels: 28, rate: 0, tier: 'unreliable'}
                },
                models: {
                  'cmc/Qwen/Qwen3.7-Max': {ok: 30, fail: 2, avgMs: 2000, lastOkAt: 1700000500000, lastFailAt: null}
                }};
              const ranked = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                tiers: ranked.models.map(m => m.valueTier),
                reliability: ranked.models[0].reliability
              }));")]
    (is (= ["proven"] (:tiers res))
        "30 answers in 32 attempts is a verdict about the model, and it outranks the relay's record")
    (is (= 0.929 (:reliability res)) "reliability (30 + 10 x 0.9) / 42")))

(deftest a-disproven-member-keeps-its-own-stronger-verdict
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'cmc/Qwen/Qwen3.7-Max', score: 90, effectiveBlended: 0.9, inCapDepth: 3}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                vendors: {
                  'cmc': {ok: 0, attempts: 274, failedModels: 28, rate: 0, tier: 'unreliable'}
                },
                models: {
                  'cmc/Qwen/Qwen3.7-Max': {ok: 0, fail: 12, avgMs: null, lastOkAt: null,
                    lastFailAt: 1700000600000 - 20 * 60 * 1000}
                }};
              const ranked = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({tiers: ranked.models.map(m => m.valueTier)}));")]
    (is (= ["disproven"] (:tiers res))
        "a member that never answered is worse than an untried one, and the relay does not soften that")))

(deftest an-alias-id-is-never-demoted
  (let [res (run-node-eval
             "import { applyValueRanking } from './src/router/health.js';
              const snapshot = {models: [
                {modelId: 'anime-xl', score: 90, effectiveBlended: 0.9, inCapDepth: 3}
              ]};
              const health = {windowHours: 24, computedAt: 1700000600000,
                fleet: {ok: 90, fail: 10, rate: 0.9, fastestMs: 2000},
                vendors: {
                  'anime-xl': {ok: 0, attempts: 20, failedModels: 5, rate: 0, tier: 'unreliable'}
                },
                models: {}};
              const ranked = applyValueRanking(snapshot, health);
              console.log(JSON.stringify({
                tiers: ranked.models.map(m => m.valueTier),
                vendor: ranked.models[0].vendor,
                vendorTier: ranked.models[0].vendorTier
              }));")]
    (is (= ["unproven"] (:tiers res)) "an alias names no relay, so there is nothing to convict")
    (is (nil? (:vendor res)) "and it carries no vendor field at all")))

(deftest the-ledger-groups-by-relay-and-skips-alias-rows
  (let [res (run-node-eval
             "import { aggregateVendors } from './src/router/vendor.js';
              const rows = [
                {vendor: 'cmc', ok: 0, attempts: 274, failed_models: 28},
                {vendor: 'cb', ok: 1969, attempts: 2505, failed_models: 12},
                {vendor: null, ok: 3, attempts: 3, failed_models: 1}
              ];
              const db = {prepare(sql) { return {bind() { return {
                async all() { return {results: sql.includes('GROUP BY vendor') ? rows : []}; },
                async first() { return null; }, async run() {}
              }; }}; }};
              const vendors = await aggregateVendors(db);
              console.log(JSON.stringify(vendors));")]
    (is (= [:cb :cmc] (vec (sort (keys res)))) "an alias row (no vendor) is never judged")
    (is (= "unreliable" (get-in res [:cmc :tier])))
    (is (nil? (get-in res [:cb :tier])) "a relay that answers is not convicted")
    (is (= 28 (get-in res [:cmc :failedModels])))
    (is (= 0.786 (get-in res [:cb :rate])))))

(deftest an-account-refusal-does-not-convict-the-relay
  ;; The account switched two of a relay's models off; the relay itself is
  ;; fine. Counting those 403s against the relay convicted it on the
  ;; account's own preferences — and that sank the members that relay
  ;; carried and that still answered, below members nobody had ever tried.
  ;; A relay is convicted by the failures it caused itself.
  (let [res (run-node-eval
             "import { DatabaseSync } from 'node:sqlite';
              import { aggregateVendors } from './src/router/vendor.js';
              const db = new DatabaseSync(':memory:');
              db.exec('CREATE TABLE routing_attempts (id INTEGER PRIMARY KEY, model TEXT, ok INTEGER, status INTEGER, ts TEXT)');
              const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
              const ins = db.prepare('INSERT INTO routing_attempts (model, ok, status, ts) VALUES (?, ?, ?, ?)');
              for (let i = 0; i < 10; i++) ins.run('cb/disabled-a', 0, 403, now);
              for (let i = 0; i < 10; i++) ins.run('cb/disabled-b', 0, 403, now);
              for (let i = 0; i < 2; i++) ins.run('cb/live-model', 1, null, now);
              for (let i = 0; i < 4; i++) ins.run('cmc/dead-a', 0, 500, now);
              for (let i = 0; i < 4; i++) ins.run('cmc/dead-b', 0, 500, now);
              const wrapped = { prepare(sql) { const st = db.prepare(sql); return {
                bind: (...args) => ({ all: async () => ({ results: st.all(...args) }) }) }; } };
              const vendors = await aggregateVendors(wrapped);
              console.log(JSON.stringify(vendors));")]
    (is (= 2 (get-in res [:cb :attempts]))
        "the account's own refusals are not the relay's failures — only its real attempts count")
    (is (nil? (get-in res [:cb :tier]))
        "so the relay is not convicted by the account's preference switch")
    (is (= 2 (get-in res [:cb :ok])))
    (is (= "unreliable" (get-in res [:cmc :tier]))
        "a relay that really is failing is still convicted")))
