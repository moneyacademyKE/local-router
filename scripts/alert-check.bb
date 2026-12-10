#!/usr/bin/env bb
;; Router health alert for both doors.
;;
;; Prints NOTHING when the doors are healthy, one line per breach when they
;; are not, and always exits 0. The cron job keys on OUTPUT (trigger_on
;; non_empty), not on exit status — so a healthy tick costs zero tokens and a
;; broken alert can never masquerade as a quiet one.
;;
;; Measured per door over a 30-minute window, straight from the durable
;; ledger:
;;   * unserved rate   — routing_decisions rows with ok=0
;;   * breaker refusals — rows with error='session_breaker_open'
;;
;; Why these two: the retry storm of 2026-12-07 burned 12,904 attempts for
;; seven hours and was invisible to every cost table, because a dead call
;; costs nothing and answers nobody. Those are the two numbers that move when
;; it happens.
;;
;; Sources: the local door's D1 sqlite (copied with its WAL sidecars so the
;; live file is never opened) and the cloud door's D1 over the Cloudflare
;; API. Credentials come from $CF_ENV (default
;; ~/.opencrabs/state/infered-local/cf.env) and are never printed.
;;
;; Fixture mode: ALERT_FIXTURE="local:40:18:2;cloud:0:0:0" evaluates supplied
;; numbers instead of reading a door — decisions, unserved, breaker refusals.
;; That is how the breach path is testable without breaking a real door.

(require '[babashka.fs :as fs]
         '[babashka.process :refer [shell]]
         '[cheshire.core :as json]
         '[clojure.string :as str]
         '[org.httpkit.client :as hc])

(def window-minutes 30)
(def min-decisions 10)
(def max-unserved-rate 0.25)
(def max-breaker-refusals 5)

(def home (System/getProperty "user.home"))

(defn- env-file-values []
  (let [path (or (System/getenv "CF_ENV")
                 (str home "/.opencrabs/state/infered-local/cf.env"))]
    (when (fs/exists? path)
      (->> (str/split-lines (slurp path))
           (keep (fn [line]
                   (let [line (str/trim line)
                         line (str/replace line #"^export\s+" "")]
                     (when-let [[_ k v] (re-matches #"([A-Z_]+)=(.*)" line)]
                       [(keyword k) (str/replace v #"^[\"']|[\"']$" "")]))))
           (into {})))))

(defn- database-id []
  (let [cfg (str (System/getProperty "user.dir") "/wrangler.jsonc")]
    (when (fs/exists? cfg)
      (some-> (re-find #"\"database_id\"\s*:\s*\"([^\"]+)\"" (slurp cfg)) second))))

(def alert-sql
  (str "SELECT COUNT(*) AS decisions, "
       "COALESCE(SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END),0) AS unserved, "
       "COALESCE(SUM(CASE WHEN error='session_breaker_open' THEN 1 ELSE 0 END),0) AS breaker "
       "FROM routing_decisions "
       (format "WHERE ts >= datetime('now','-%d minutes');" window-minutes)))

;; ---------------------------------------------------------------- local door

(defn- local-d1-file []
  (let [dir (fs/path home ".opencrabs/state/infered-local/wrangler-state/v3/d1/miniflare-D1DatabaseObject")]
    (when (fs/exists? dir)
      (->> (fs/list-dir dir)
           (filter #(and (str/ends-with? (str %) ".sqlite")
                         (not= "metadata.sqlite" (str (fs/file-name %)))))
           (sort-by #(fs/last-modified-time %))
           last))))

(defn- snapshot-copy [db]
  (let [dir (fs/create-temp-dir {:prefix "router-alert-"})
        target (fs/path dir (fs/file-name db))]
    (fs/copy db target)
    (doseq [suffix ["-wal" "-shm"]]
      (let [side (str db suffix)]
        (when (fs/exists? side) (fs/copy side (str target suffix)))))
    {:dir dir :db (str target)}))

(defn- parse-counts [text]
  (when-let [[_ d u b] (re-find #"(\d+)\|(\d+)\|(\d+)" (str text))]
    {:decisions (parse-long d) :unserved (parse-long u) :breaker (parse-long b)}))

(defn local-stats []
  (when-let [db (local-d1-file)]
    (let [{:keys [dir db]} (snapshot-copy db)]
      (try
        (let [{:keys [exit out err]} (shell {:out :string :err :string :continue true}
                                            "sqlite3" db alert-sql)]
          (if (zero? exit)
            (or (parse-counts out) {:error "empty ledger response"})
            {:error (str "sqlite: " (first (str/split-lines (str err))))}))
        (finally (fs/delete-tree dir))))))

;; ---------------------------------------------------------------- cloud door

(defn cloud-stats []
  (let [{:keys [CLOUDFLARE_EMAIL CLOUDFLARE_API_KEY CLOUDFLARE_ACCOUNT_ID]} (env-file-values)
        db (database-id)]
    (when (and CLOUDFLARE_EMAIL CLOUDFLARE_API_KEY CLOUDFLARE_ACCOUNT_ID db)
      (let [url (str "https://api.cloudflare.com/client/v4/accounts/"
                     CLOUDFLARE_ACCOUNT_ID "/d1/database/" db "/query")
            {:keys [status body]} @(hc/post url
                                            {:headers {"x-auth-email" CLOUDFLARE_EMAIL
                                                       "x-auth-key" CLOUDFLARE_API_KEY
                                                       "content-type" "application/json"}
                                             :body (json/generate-string {:sql alert-sql})
                                             :as :text
                                             :timeout 15000})]
        (cond
          (= 200 status)
          (let [parsed (try (json/parse-string body true) (catch Exception _ nil))
                row (-> parsed :result first :results first)]
            (if row
              {:decisions (long (or (:decisions row) 0))
               :unserved (long (or (:unserved row) 0))
               :breaker (long (or (:breaker row) 0))}
              {:error "cloud ledger returned no row"}))

          :else
          {:error (str "cloud API status " status)})))))

;; ------------------------------------------------------- degraded-health probe
;; The ledger check above catches a door that cannot be READ. This catches the
;; other half (audit P9): a door that reads fine but whose health aggregation
;; failed, so the chain it serves is in build order while still answering 200.
;; A served chain that cannot rank should say so on the wire, and this asks it.

(def local-base (or (System/getenv "ROUTER_LOCAL_URL") "http://127.0.0.1:8790"))
(def cloud-base (or (System/getenv "ROUTER_CLOUD_URL")
                    "https://infered-virtual-router.moneyacad.workers.dev"))

(defn- health-degraded? [base]
  (let [{:keys [status body]} @(hc/get (str base "/v1/auto")
                                       {:as :text :timeout 12000})]
    (cond
      (not= 200 status) nil
      :else
      (let [parsed (try (json/parse-string body true) (catch Exception _ nil))
            health (-> parsed :diagnostics :health)]
        (when (true? (:degraded health))
          (or (:reason health) "unknown"))))))

(defn health-verdicts []
  (keep (fn [[door base]]
          (when-let [reason (health-degraded? base)]
            (format "ALERT %s: chain health unavailable (%s) — serving BUILD order, not measured order"
                    (name door) reason)))
        {:local local-base :cloud cloud-base}))

;; ------------------------------------------------------------------- verdict

(defn verdicts [door {:keys [decisions unserved breaker]}]
  (let [rate (if (pos? decisions) (/ (double unserved) decisions) 0.0)]
    (cond-> []
      (and (>= decisions min-decisions) (>= rate max-unserved-rate))
      (conj (format "ALERT %s: %d%% unserved (%d of %d routed calls in %dm)"
                    (name door) (Math/round (* 100.0 rate)) unserved decisions window-minutes))

      (>= breaker max-breaker-refusals)
      (conj (format "ALERT %s: %d session-breaker refusals in %dm — a client is retrying into a dry chain"
                    (name door) breaker window-minutes)))))

(defn- fixture-stats []
  (when-let [spec (System/getenv "ALERT_FIXTURE")]
    (->> (str/split spec #";")
         (keep (fn [part]
                 (when-let [[_ door d u b] (re-matches #"([a-z]+):(\d+):(\d+):(\d+)" (str/trim part))]
                   [(keyword door) {:decisions (parse-long d)
                                    :unserved (parse-long u)
                                    :breaker (parse-long b)}])))
         (into {}))))

(defn -main []
  (let [stats (or (fixture-stats)
                  (into {} (remove (comp nil? val)
                                   {:local (local-stats) :cloud (cloud-stats)})))]
    (when (System/getenv "ALERT_DEBUG")
      (binding [*out* *err*] (println "alert-check stats:" (pr-str stats))))
    (doseq [[door s] stats]
      (if-let [why (:error s)]
        (println (format "ALERT %s: ledger unreadable — %s" (name door) why))
        (doseq [line (verdicts door s)] (println line))))
    ;; Only when reading real doors: a fixture run is a ledger test.
    (when-not (fixture-stats)
      (doseq [line (health-verdicts)] (println line)))))
  (System/exit 0))

(-main)
