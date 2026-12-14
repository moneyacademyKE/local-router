#!/usr/bin/env bb
;; Probe every member of a live chain straight against the upstream gateway.
;; The chain's own ledger says "403 model_disabled" for the head members; this
;; asks the gateway which members actually answer on THIS account right now,
;; so the fix can be measured instead of assumed.
;;
;; Usage: bb scripts/probe-members.bb [chain] [limit]
;;   chain: auto | auto-budget | auto-plus   (default auto)
;;   limit: how many members to probe         (default 24)
;;
;; Prints one line per member: modelId | status | served|refusal reason.
;; Writes ~/.opencrabs/projects/autochain-check/member-probe-<chain>.json

(require '[babashka.http-client :as http]
         '[cheshire.core :as json]
         '[clojure.string :as str])

(def chain (or (first *command-line-args*) "auto"))
(def limit (if-let [n (second *command-line-args*)] (parse-long n) 24))
(def outdir (str (System/getenv "HOME") "/.opencrabs/projects/autochain-check"))

(def vars
  (into {}
        (map (fn [l]
               (let [p (str/split l #"=" 2)]
                 [(str/trim (first p)) (str/trim (second p))])))
        (remove str/blank? (str/split-lines (slurp ".dev.vars")))))
(def api-key (get vars "INFERHUB_API_KEY"))
(def base (or (get vars "INFERHUB_BASE_URL") "https://api.inferhub.dev/v1"))

(defn clip [s n]
  (let [s (str s)]
    (if (pos? (count s)) (subs s 0 (min n (count s))) "")))

(defn probe [model]
  (let [req {:headers {"Authorization" (str "Bearer " api-key)
                       "Content-Type" "application/json"
                       "x-max-output-price" "1.5"}
             :body (json/generate-string {:model model
                                           :messages [{:role "user" :content "Reply OK"}]
                                           :max_tokens 8
                                           :stream false})
             :timeout 30000}]
    (try
      (let [r (http/post (str base "/chat/completions") req)
            b (try (json/parse-string (:body r) true) (catch Exception _ {}))]
        {:model model :status (:status r)
         :outcome "served"
         :detail (clip (get-in b [:error :message]) 120)})
      (catch Exception e
        (let [body (or (some-> (ex-data e) :body) "")
              b (try (json/parse-string body true) (catch Exception _ {}))]
          {:model model
           :status (or (some-> (ex-data e) :status) 0)
           :outcome (if (= 403 (:status (ex-data e))) "refused" "error")
           :detail (clip (or (get-in b [:error :message]) (get-in b [:error :type])) 120)})))))

(def door (or (System/getenv "ROUTER_DOOR") "http://127.0.0.1:8790"))
(def chain-doc
  (try
    (json/parse-string (slurp (str door "/v1/" chain)) true)
    (catch Exception e
      (println "cannot read chain" chain "from" door "-" (.getMessage e))
      (System/exit 1))))

(def members (->> (:models chain-doc)
                  (map :modelId)
                  (remove str/blank?)
                  distinct
                  (take limit)))

(println "chain" chain "-" (count members) "members probed against" base)
(def results
  (doall
    (for [m members]
      (let [r (probe m)]
        (println (format "%-38s %-4s %-8s %s" (:model r) (str (:status r))
                          (:outcome r) (:detail r)))
        (flush)
        r))))

(.mkdirs (java.io.File. outdir))
(spit (str outdir "/member-probe-" chain ".json")
      (json/generate-string {:chain chain :base base :at (str (java.time.Instant/now))
                              :results results} {:pretty true}))
(let [served (count (filter #(= "served" (:outcome %)) results))
      refused (count (filter #(= "refused" (:outcome %)) results))]
  (println (format "SUMMARY chain=%s served=%d refused=%d other=%d"
                   chain served refused (- (count results) served refused))))
