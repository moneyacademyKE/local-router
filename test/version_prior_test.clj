(ns version-prior-test
  (:require [clojure.test :refer [deftest is]]
            [clojure.java.shell :refer [sh]]
            [cheshire.core :as json]))

;; Version priors for unranked models (owner directive 2026-11-29, 15:04 EAT:
;; "assume that every new model comes out better than its predecessor model
;; thus glm-5.4 should always outrank glm-5.3 and so forth for other unranked
;; models"). A family no board and no recorded score names inherits a score
;; from its nearest scored sibling in the same series — newer versions above
;; their predecessor, older ones below their successor. A real score always
;; wins; a prior is marked and names its anchor.

(defn run-node-eval [js]
  (let [{:keys [exit out err]} (sh "node" "--input-type=module" "-e" js)]
    (if (zero? exit) (json/parse-string out true)
        (throw (ex-info (str "Node eval error: " err) {:out out})))))

(def ^:private board-js
  "import { intelligenceFromBoard } from './src/router/intelligence.js';
   const board = intelligenceFromBoard({ranking: [
     {model: 'zai/glm-5.3', score: 32}, {model: 'fw/glm-5p3-flash', score: 28},
     {model: 'mm/MiniMax-M3', score: 19}, {model: 'ali/kimi-k3.1-pro', score: 46}
   ]});
   const model = (id, asks) => ({id, pricing: {asks_in: asks.map(x => x/5), asks_out: asks}});")

(deftest a-series-and-version-are-parsed-from-a-family-id
  (let [res (run-node-eval
             "import { parseSeries } from './src/router/version-prior.js';
              console.log(JSON.stringify({
                glm54: parseSeries('zai/glm-5.4'), glm53flash: parseSeries('zai/glm-5.3-flash'),
                pnotation: parseSeries('fw/glm-5p3'), preview: parseSeries('cb/kimi-k2.8-preview'),
                mm: parseSeries('mm/MiniMax-M2.7'), vform: parseSeries('cb/deepseek-v4.1-flash'),
                vision: parseSeries('zai/glm-4.6v'), nested: parseSeries('cmc/z-ai/glm-5.4'),
                maker: parseSeries('mv/zai-glm-5-4'), dated: parseSeries('mv/deepseek-v4-1-flash-1017'),
                nodigits: parseSeries('cbcn/space-bunny'), junk: parseSeries('7')}));")]
    (is (= {:series "glm" :version [5 4]} (:glm54 res)))
    (is (= {:series "glmflash" :version [5 3]} (:glm53flash res))
        "a variant suffix is its own series: flash models inherit from flash models")
    (is (= {:series "glm" :version [5 3]} (:pnotation res))
        "glm-5p3 is glm-5.3: however a seller spells the version, one model, one series")
    (is (= {:series "kimikpreview" :version [2 8]} (:preview res)))
    (is (= {:series "minimaxm" :version [2 7]} (:mm res)))
    (is (= {:series "deepseekvflash" :version [4 1]} (:vform res)))
    (is (= {:series "glmv" :version [4 6]} (:vision res)) "the vision line is its own series")
    (is (= {:series "glm" :version [5 4]} (:nested res)) "path segments before the model are dropped")
    (is (= {:series "zaiglm" :version [5 4]} (:maker res))
        "a maker written inside the segment is part of that id's own series name — its prior still reaches it through the family-key lookup, which tries the maker-stripped key second")
    (is (= {:series "deepseekvflash" :version [4 1]} (:dated res)) "a dated build suffix is the same model")
    (is (nil? (:nodigits res)) "no version in the name means no prior")
    (is (nil? (:junk res)) "a bare number is not a series")))

(deftest a-newer-unscored-model-inherits-just-above-its-predecessor
  (let [res (run-node-eval
             (str
              "import { versionPriors } from './src/router/version-prior.js';
               import { intelligenceFor } from './src/router/intelligence.js';
               " board-js "
               const priors = versionPriors(['zai/glm-5.4'], {board});
               const pick = (id) => intelligenceFor(id, {board, priors});
               console.log(JSON.stringify({
                 glm54: pick('zai/glm-5.4'), glm53: pick('zai/glm-5.3'),
                 glued: pick('fw/glm-5p4'), plain: intelligenceFor('zai/glm-5.4', {board}),
                 priorKeys: Object.keys(priors)}));"))]
    (is (= {:score 32.5 :source "version-prior" :anchor "zai/glm-5.3"} (:glm54 res))
        "the owner's rule: glm-5.4 outranks glm-5.3 by a strict step, inheriting its score")
    (is (= {:score 32 :source "board"} (:glm53 res))
        "the predecessor's own score is untouched: a prior fills a gap, it never moves a measurement")
    (is (= (:glm54 res) (:glued res)) "every spelling of glm-5.4 gets the same prior")
    (is (nil? (:plain res))
        "without the priors the lookup stays honest: the plain scorer still knows nothing about glm-5.4")
    (is (= ["glm54"] (:priorKeys res)) "one prior per family, not per vendor id")))

(deftest a-variant-series-inherits-only-within-itself
  (let [res (run-node-eval
             (str
              "import { versionPriors } from './src/router/version-prior.js';
               import { intelligenceFor } from './src/router/intelligence.js';
               " board-js "
               const priors = versionPriors(['zai/glm-5.4', 'zai/glm-5.4-flash', 'cb/kimi-k2.7',
                 'zai/glm-4.6v', 'cbcn/space-bunny', 'grok/grok-4.7-build-fast'], {board});
               const pick = (id) => intelligenceFor(id, {board, priors});
               console.log(JSON.stringify({
                 glm54: pick('zai/glm-5.4'), glm54flash: pick('zai/glm-5.4-flash'),
                 kimi27: pick('cb/kimi-k2.7'), vision: pick('zai/glm-4.6v'),
                 bunny: pick('cbcn/space-bunny'), buildFast: pick('grok/grok-4.7-build-fast')}));"))]
    (is (= 32.5 (:score (:glm54 res))))
    (is (= {:score 28.5 :source "version-prior" :anchor "fw/glm-5p3-flash"} (:glm54flash res))
        "the flash variant inherits from the flash line, not from the full model")
    (is (< (:score (:glm54flash res)) (:score (:glm54 res)))
        "a variant stays below the full model it is derived from")
    (is (nil? (:kimi27 res)) "kimi-k3.1-pro is series kimikpro: a pro score never leaks onto the plain line")
    (is (nil? (:vision res)) "the vision line has no scored sibling")
    (is (nil? (:bunny res)) "no version in the name, no prior")
    (is (nil? (:buildfast res))
        "grok-4.7-build-fast is its own series: the recorded grok-4.7 score does not leak onto it")))

(deftest an-older-unscored-sibling-inherits-just-below-its-successor
  (let [res (run-node-eval
             (str
              "import { versionPriors } from './src/router/version-prior.js';
               import { intelligenceFor } from './src/router/intelligence.js';
               " board-js "
               const priors = versionPriors(['mm/MiniMax-M2.7', 'mm/MiniMax-M2.5'], {board});
               const pick = (id) => intelligenceFor(id, {board, priors});
               console.log(JSON.stringify({
                 m3: pick('mm/MiniMax-M3'), m27: pick('mm/MiniMax-M2.7'), m25: pick('mm/MiniMax-M2.5')}));"))]
    (is (= {:score 19 :source "board"} (:m3 res)))
    (is (= {:score 18.5 :source "version-prior" :anchor "mm/MiniMax-M3"} (:m27 res))
        "an older unscored sibling sits just below its scored successor — newer always outranks older")
    (is (= {:score 18 :source "version-prior" :anchor "mm/MiniMax-M2.7"} (:m25 res))
        "the pass chains monotonically: 19 above 18.5 above 18")))

(deftest a-real-score-always-wins-over-a-prior
  (let [res (run-node-eval
             "import { versionPriors } from './src/router/version-prior.js';
              import { intelligenceFor, intelligenceFromBoard } from './src/router/intelligence.js';
              const board = intelligenceFromBoard({ranking: [
                {model: 'zai/glm-5.4', score: 50}, {model: 'zai/glm-5.3', score: 32}
              ]});
              const priors = versionPriors(['zai/glm-5.4', 'zai/glm-5.5'], {board});
              const pick = (id) => intelligenceFor(id, {board, priors});
              console.log(JSON.stringify({
                glm54: pick('zai/glm-5.4'), glm55: pick('zai/glm-5.5'),
                priorKeys: Object.keys(priors)}));")]
    (is (= {:score 50 :source "board"} (:glm54 res))
        "a board score replaces any prior for the same family — a prior only ever fills a gap")
    (is (= ["glm55"] (:priorKeys res)) "no prior is built for a family the board already scores")
    (is (= {:score 50.5 :source "version-prior" :anchor "zai/glm-5.4"} (:glm55 res))
        "a prior can anchor on a board-scored predecessor too")))

(deftest the-chain-admits-the-new-version-above-its-predecessor
  (let [res (run-node-eval
             (str
              board-js "
              import { buildAutoSnapshot } from './src/router/auto.js';
              const feed = {data: [
                model('zai/glm-5.3', [0.30, 0.32]),
                model('zai/glm-5.4', [0.88])
              ]};
              const snapshot = buildAutoSnapshot(feed, 7200000, undefined, board);
              const glm54 = snapshot.models.find(m => m.modelId === 'zai/glm-5.4');
              console.log(JSON.stringify({
                order: snapshot.models.map(m => m.modelId),
                glm54: {score: glm54.score, scoreSource: glm54.scoreSource, anchor: glm54.anchor},
                glm53: snapshot.models.find(m => m.modelId === 'zai/glm-5.3').score,
                unscored: snapshot.unscored, excluded: snapshot.excluded}));"))]
    (is (= ["zai/glm-5.4" "zai/glm-5.3"] (:order res))
        "end to end: the unscored new version enters the chain ABOVE its scored predecessor")
    (is (= {:score 32.5 :scoreSource "version-prior" :anchor "zai/glm-5.3"} (:glm54 res))
        "a prior-scored member says where its number came from, in the payload")
    (is (= 32 (:glm53 res)))
    (is (empty? (:unscored res)) "glm-5.4 leaves the unscored list the moment it can be ranked")
    (is (empty? (:excluded res))))
  (let [res (run-node-eval
             (str
              board-js "
              import { buildAutoSnapshot } from './src/router/auto.js';
              import { MARKET_CHAINS } from './src/router/chains.js';
              const argonBoard = intelligenceFromBoard({ranking: [
                {model: 'ag/gemini-3.9-argon', score: 30}
              ]});
              const feed = {data: [model('ag/gemini-4-argon', [0.20]), model('zai/glm-5.4', [0.88])]};
              const snapshot = buildAutoSnapshot(feed, 7200000, MARKET_CHAINS['infered/auto'], argonBoard);
              console.log(JSON.stringify({
                order: snapshot.models.map(m => m.modelId),
                unscored: snapshot.unscored,
                argonScored: snapshot.models.some(m => m.modelId === 'ag/gemini-4-argon')}));"))]
    (is (= ["zai/glm-5.4"] (:order res)))
    (is (false? (:argonScored res))
        "a prior exists for gemini-4-argon here (a scored 3.9 in its series) and the owner exclusion still wins: exclusion is final")))
