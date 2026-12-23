/** Measured model health and the value ranking it feeds (owner directive
 * 2026-11-18: "rank the most intelligent but reliable and cost-effective
 * models higher — value for money without degraded performance").
 *
 * Three inputs, all auditable, none hand-set per model:
 *   intelligence  score            — the Artificial Analysis index (capability)
 *   reliability   success rate     — measured attempts, Laplace-smoothed
 *   speed         relative latency — measured, against the fastest member
 *   cost          effectiveBlended — cache-aware blended $/M from the book
 *
 * valueScore = score × reliability × speed ÷ effectiveBlended
 *
 * The alternative we rejected: another hand-maintained ordering. A priority
 * list encodes yesterday's capacity and has to be re-edited every time
 * upstream moves — that is a policy that cannot be measured, only believed.
 * Attempts are facts; the ranking is derived from them.
 */

import { aggregateVendors, vendorOf } from "./vendor.js";
import { trailingRefusalStreak, refusalAgeMs, refusalVerdict, REFUSAL_TTL_MS } from "./refusal.js";

export const HEALTH_WINDOW_HOURS = 24;
// Laplace pseudo-observations: an unproven model is pulled toward the fleet's
// own success rate instead of being judged on one lucky or one unlucky attempt.
export const HEALTH_PRIOR_WEIGHT = 10;
export const HEALTH_FRESH_MS = 30 * 60 * 1000;
// One attempt is an anecdote, not a verdict: a member is only branded
// "disproven" after this many tries, so a single transient 503 cannot exile
// a model that has never actually been given a fair run.
export const HEALTH_MIN_ATTEMPTS = 3;
// Recency beats the average: a member that answered all day but failed its
// last attempt two minutes ago is not the head of the chain. Inside this
// cooldown it is "cooling" — ranked after everything else that might answer,
// ahead of the members already proven dead. Derived from measurement (the
// attempt ledger's tail), never from a hand-set flag.
export const HEALTH_COOLDOWN_MS = 15 * 60 * 1000;
export const ATTEMPT_RETENTION_DAYS = 7;
export const HEALTH_ROW_ID = "auto-health";

const round = (v, d = 3) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const clip = (s, n = 200) => (s === null || s === undefined ? null : String(s).slice(0, n));

/** One row per upstream attempt — the failed ones from failoverErrors, plus
 * the attempt that actually served. Best-effort like every ledger write:
 * observability never breaks routing, but it is never silent either. */
export async function recordAttempts(env, { requestedModel, failoverErrors, served, servedLatencyMs }) {
  try {
    const db = env?.ROUTING_DB;
    if (!db) return 0;
    const rows = [];
    for (const e of failoverErrors || []) {
      if (!e?.modelId) continue;
      rows.push([clip(requestedModel), e.modelId, e.providerId ?? null, 0,
        Number.isFinite(e.status) ? e.status : null,
        Number.isFinite(e.latencyMs) ? Math.round(e.latencyMs) : null, clip(e.error)]);
    }
    if (served?.modelId) {
      rows.push([clip(requestedModel), served.modelId, served.providerId ?? null, 1, 200,
        Number.isFinite(servedLatencyMs) ? Math.round(servedLatencyMs) : null, null]);
    }
    if (!rows.length) return 0;
    await db.batch(rows.map(r => db.prepare(
      "INSERT INTO routing_attempts (requested_model, model, provider, ok, status, latency_ms, error) " +
      "VALUES (?1,?2,?3,?4,?5,?6,?7)"
    ).bind(...r)));
    return rows.length;
  } catch (e) {
    console.error("routing-attempts: D1 write failed:", e?.message || e);
    return 0;
  }
}

/** Aggregates the attempt ledger into per-model health plus fleet totals.
 * ok/fail are counts; avgMs is the mean latency of the attempts that WORKED
 * (a timeout's latency measures the timeout, not the model).
 *
 * Beyond the ratio it keeps the three facts a ratio erases:
 *   statusCounts — 503 no_capacity, 403 model_disabled, 429 quota and network
 *                  timeouts are four different diseases that all read "fail";
 *   lastStatus/lastError — the newest attempt's verdict, so the diagnosis is
 *                  current rather than averaged into invisibility;
 *   streak — consecutive failures at the tail, which is what makes the
 *                  cooldown tier possible at all. */
export async function aggregateHealth(db, now = Date.now(), signal) {
  const window = `-${HEALTH_WINDOW_HOURS} hours`;
  // Prefer the window's time range to scanning the retained week in model order.
  const recent = "FROM routing_attempts INDEXED BY idx_routing_attempts_ts WHERE ts >= datetime('now', ?1)";
  signal?.throwIfAborted();
  const res = await db.prepare(
    "SELECT model, SUM(ok) AS ok, SUM(1 - ok) AS fail, " +
    "CAST(AVG(CASE WHEN ok = 1 THEN latency_ms END) AS INTEGER) AS avg_ms, " +
    "CAST(strftime('%s', MAX(CASE WHEN ok = 1 THEN ts END)) AS INTEGER) AS last_ok_s, " +
    "CAST(strftime('%s', MAX(CASE WHEN ok = 0 THEN ts END)) AS INTEGER) AS last_fail_s " +
    recent + " GROUP BY model"
  ).bind(window).all();
  const rows = res?.results || [];
  const models = {};
  let ok = 0, fail = 0;
  for (const r of rows) {
    const mOk = Number(r.ok) || 0;
    const mFail = Number(r.fail) || 0;
    ok += mOk; fail += mFail;
    const lastOkS = Number(r.last_ok_s);
    const lastFailS = Number(r.last_fail_s);
    models[r.model] = {
      ok: mOk, fail: mFail,
      rate: round(mOk / Math.max(1, mOk + mFail)),
      avgMs: Number.isFinite(r.avg_ms) && r.avg_ms > 0 ? r.avg_ms : null,
      lastOkAt: lastOkS > 0 ? lastOkS * 1000 : null,
      lastFailAt: lastFailS > 0 ? lastFailS * 1000 : null,
      statusCounts: {}, lastStatus: null, lastError: null, streak: 0
    };
  }
  // p90 of SUCCESSFUL attempts per model: the input to per-attempt timeouts
  // (timeout.js). A timeout's latency measures the timeout, not the model, so
  // failed attempts are excluded. SQLite has no percentile function, so the
  // rank of the 90th-percentile sample is selected directly.
  //
  // The sample COUNT travels with the figure (P3, 2026-12-10 audit): with four
  // successes the "p90" is the third of four, so a new model gets a tight
  // timeout, its slow-but-working calls get cut, and the failures brand it
  // unreliable — the measurement meant to protect it is what punishes it.
  // timeout.js refuses to act on a figure below its confidence floor.
  signal?.throwIfAborted();
  const p90 = await db.prepare(
    "SELECT model, latency_ms, cnt FROM (" +
    "  SELECT model, latency_ms, " +
    "    ROW_NUMBER() OVER (PARTITION BY model ORDER BY latency_ms) AS rn, " +
    "    COUNT(*) OVER (PARTITION BY model) AS cnt " +
    recent + " AND ok = 1 AND latency_ms IS NOT NULL" +
    ") WHERE rn = max(1, CAST(cnt * 0.9 AS INTEGER))"
  ).bind(window).all().catch(() => ({ results: [] }));
  for (const r of p90?.results || []) {
    const m = models[r.model];
    if (m && Number.isFinite(r.latency_ms) && r.latency_ms > 0) {
      m.p90Ms = r.latency_ms;
      m.p90Samples = Number.isFinite(r.cnt) ? r.cnt : null;
    }
  }

  // Failure classes per model: the same "fail" split by what actually happened.
  signal?.throwIfAborted();
  const classes = await db.prepare(
    "SELECT model, status, COUNT(*) AS n " + recent + " GROUP BY model, status"
  ).bind(window).all().catch(() => ({ results: [] }));
  const fleetClasses = {};
  for (const c of classes?.results || []) {
    const label = c.status === null || c.status === undefined ? "network" : String(c.status);
    fleetClasses[label] = (fleetClasses[label] || 0) + (Number(c.n) || 0);
    const m = models[c.model];
    if (m) {
      m.statusCounts[label] = Number(c.n) || 0;
      // 403 is this gateway's account/model refusal (the code treats it as a
      // model-scoped, non-retryable open): every node of that model answers it
      // identically, so retrying burns an attempt per request for nothing.
      // Counted per door, because each door has its own ledger and its own
      // dashboard — cb is 78.6% locally and 1.4% on the cloud account.
      if (label === "403") m.refused = Number(c.n) || 0;
    }
  }
  // Newest attempts per model (id order — ts is second-granular, id is not).
  // ts rides along because a refusal verdict is about NOW: how long ago the
  // account last refused this model is what tells a live refusal from a
  // stale one.
  signal?.throwIfAborted();
  const tail = await db.prepare(
    "SELECT model, ok, status, error, ts, rn FROM (SELECT model, ok, status, error, ts, " +
    "ROW_NUMBER() OVER (PARTITION BY model ORDER BY id DESC) AS rn " +
    recent + ") WHERE rn <= 6"
  ).bind(window).all().catch(() => ({ results: [] }));
  const tails = new Map();
  for (const t of tail?.results || []) {
    const rn = Number(t.rn);
    if (!tails.has(t.model)) tails.set(t.model, []);
    const list = tails.get(t.model);
    list.push({ rn, ok: Number(t.ok), status: t.status, error: t.error, ts: t.ts });
  }
  for (const [model, list] of tails) {
    const m = models[model];
    if (!m) continue;
    list.sort((a, b) => a.rn - b.rn);
    const newest = list[0];
    m.lastStatus = newest.status === null || newest.status === undefined
      ? null : Number(newest.status);
    m.lastError = clip(newest.error, 120);
    let streak = 0;
    while (streak < list.length && list[streak].ok === 0) streak += 1;
    m.streak = streak;
    // The account's refusal, as current state: how many of the newest
    // attempts are the same 403, and how long ago the last one was.
    m.refusalStreak = trailingRefusalStreak(list);
    m.refusalAgeMs = refusalAgeMs(list, now);
  }
  const fastest = Object.values(models)
    .map(m => m.avgMs).filter(v => Number.isFinite(v) && v > 0);
  // Vendor health comes from the same rows the model health above reads, but
  // over the ledger's full retention: a dead relay goes quiet, and a quiet
  // relay must not read as untried (see vendor.js).
  signal?.throwIfAborted();
  const vendors = await aggregateVendors(db);
  return {
    windowHours: HEALTH_WINDOW_HOURS,
    computedAt: now,
    vendors,
    fleet: {
      ok, fail,
      rate: ok + fail > 0 ? round(ok / (ok + fail)) : null,
      fastestMs: fastest.length ? Math.min(...fastest) : null,
      failureClasses: fleetClasses
    },
    models
  };
}

/** A cache miss or a failed read must never turn a request into a history scan. */
export async function loadHealth(db, now = Date.now()) {
  try {
    const row = await db.prepare(
      "SELECT payload FROM auto_chain_snapshot WHERE id = ?1"
    ).bind(HEALTH_ROW_ID).first();
    const health = row && JSON.parse(row.payload);
    const age = now - health?.computedAt;
    return Number.isFinite(health?.computedAt) && age >= 0 && age < HEALTH_FRESH_MS &&
      health.models && typeof health.models === "object" && !Array.isArray(health.models) ? health : null;
  } catch { return null; }
}

/** Scheduled only. Claim the half-hour in D1, retaining the last good payload
 * until the new measurements are ready. A late writer cannot replace a newer tick. */
export async function refreshHealth(db, now, signal) {
  const tick = Math.floor(now / HEALTH_FRESH_MS);
  const claim = await db.prepare(
    "INSERT INTO auto_chain_snapshot (id, hour, payload) VALUES (?1, ?2, '{}') " +
    "ON CONFLICT(id) DO UPDATE SET hour=excluded.hour " +
    "WHERE excluded.hour > auto_chain_snapshot.hour RETURNING hour"
  ).bind(HEALTH_ROW_ID, tick).first();
  signal.throwIfAborted();
  if (!claim) return loadHealth(db, now);
  const health = await aggregateHealth(db, now, signal);
  signal.throwIfAborted();
  const published = await db.prepare(
    "UPDATE auto_chain_snapshot SET payload=?3 WHERE id=?1 AND hour=?2 RETURNING hour"
  ).bind(HEALTH_ROW_ID, tick, JSON.stringify(health)).first();
  signal.throwIfAborted();
  if (!published) return null;
  await db.prepare(
    "DELETE FROM routing_attempts WHERE ts < datetime('now', ?1)"
  ).bind(`-${ATTEMPT_RETENTION_DAYS} days`).run().catch(() => {
    console.error("heartbeat: attempt retention failed");
  });
  return health;
}

/** Attaches reliability/speed/value to each snapshot member and orders by
 * value in six tiers, by expected value of the NEXT attempt:
 *   0 proven     — tried, answered, and its newest attempt answered
 *   1 thin       — same, but only ONE seller sits inside the bid. It answered,
 *                  so it is real; its supply is one seller deep, so it is not
 *                  the head. (It used to be excluded outright: a ban on a
 *                  belief the ledger can measure. A thin book that cannot
 *                  answer now demotes itself after three attempts.)
 *   2 cooling    — a member with a RECORD that answered half its attempts or
 *                  more, whose newest attempt failed. Its value is measured
 *                  and positive; it is off right now. It keeps its place
 *                  ahead of never-tried members, whose value is not measured
 *                  at all — the alternative is a chain that walks a crowd of
 *                  unknowns while a 70%-reliable model waits behind them.
 *   3 unproven   — never tried, or tried too few times to judge: neutral
 *                  weights, ranked after everything that has proven it works
 *   4 stalled    — a member with a WEAK record (under half its attempts
 *                  answered) whose newest attempt failed. Bad and getting
 *                  worse: it drops behind the unknowns, because "might answer"
 *                  beats "mostly does not, and just did not".
 *   5 unreliable — its vendor refuses everything it carries (vendor.js)
 *   6 disproven  — tried HEALTH_MIN_ATTEMPTS+ times and never once answered
 *                  (speed 0, value 0). The strongest verdict, and it wins
 *                  over every clock: a member that has never answered does
 *                  not become "cooling" because its last attempt was recent.
 *   7 refused    — this door's account answers 403 for it (skipped entirely)
 * The tiers exist so a new model still gets a chance once the proven members
 * are exhausted, without letting an untested model jump a measured workhorse.
 * A single failure never lands a model in "disproven" — evidence floor first.
 *
 * Tiers 2 and 4 both mean "failed recently". They are split by the RECORD,
 * not by the clock, because the two have opposite expected value: one is a
 * good model having a bad minute, the other is a bad model having a bad day.
 * The clock (HEALTH_COOLDOWN_MS) still labels the transient case; the streak
 * outlives it, because a dead member goes quiet precisely BECAUSE the chain
 * stops reaching it, and quiet must never read as healthy (measured
 * 2026-12-10: two 22%-reliable members ranked 3rd and 4th of 158, burning the
 * pre-commit budget ahead of a live leader).
 *
 * `reorder` (owner directive 2026-11-21): the auto chain's membership AND
 * sequence are declared, so health annotates its members without re-sorting
 * them. The tiers still describe each member honestly (a cooling model still
 * says so); they just no longer decide who is first. Callers that own a
 * measured ordering — the cascade products — keep the default `reorder: true`.
 */
export function applyValueRanking(snapshot, health, { reorder = true, now = Date.now(), canaries = null, includeRefused = false } = {}) {
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  if (!models.length) return snapshot;
  const fleetRate = Number.isFinite(health?.fleet?.rate) ? health.fleet.rate : null;
  const vendorStats = health?.vendors && typeof health.vendors === "object" ? health.vendors : {};
  // Cooldown is judged against the aggregation instant, not wall-clock now:
  // the payload is cached for up to HEALTH_FRESH_MS, and a cached verdict must
  // stay reproducible for whoever reads it.
  const ref = Number.isFinite(health?.computedAt) ? health.computedAt : Date.now();
  const ranked = models.map(m => {
    const h = health?.models?.[m.modelId] || null;
    const ok = h?.ok || 0;
    const attempts = ok + (h?.fail || 0);
    const cost = Number.isFinite(m.effectiveBlended) && m.effectiveBlended > 0
      ? m.effectiveBlended : 1e-6;
    let reliability, speed;
    if (attempts === 0) {
      reliability = fleetRate === null ? 1 : fleetRate;
      speed = 1;
    } else {
      const p0 = fleetRate === null ? 0.5 : fleetRate;
      reliability = (ok + HEALTH_PRIOR_WEIGHT * p0) / (attempts + HEALTH_PRIOR_WEIGHT);
      const fastest = health?.fleet?.fastestMs;
      speed = ok > 0 && Number.isFinite(fastest) && Number.isFinite(h.avgMs) && h.avgMs > 0
        ? Math.min(1, fastest / h.avgMs) : 0;
    }
    // A declared member carries no intelligence score: valueScore is then
    // UNKNOWN (null), not zero. Zero is a measurement ("worth nothing per
    // dollar"); null is the absence of one, and the two must not read alike.
    const score = Number.isFinite(m.score) ? m.score : null;
    const thin = Number(m.inCapDepth) === 1;
    const cooling = Boolean(h) && Number.isFinite(h.lastFailAt) &&
      !(Number.isFinite(h.lastOkAt) && h.lastOkAt > h.lastFailAt) &&
      ref - h.lastFailAt < HEALTH_COOLDOWN_MS;
    // A member that answered at least half of its own attempts, on enough
    // attempts to be a verdict, has a record worth trusting.
    const strongRecord = attempts >= HEALTH_MIN_ATTEMPTS && reliability >= 0.5;
    // The cooldown is a clock; a streak is a measurement, and the measurement
    // outlives the clock. A member whose newest attempts failed does not
    // become the head of the chain again just because it has not been tried
    // for fifteen minutes: a dead member goes quiet precisely BECAUSE the
    // chain stops reaching it, and quiet must not read as healthy (measured
    // 2026-12-10: two 22%-reliable members sat 3rd and 4th of 158, burning
    // the pre-commit budget ahead of a live leader). Three consecutive
    // failures is a verdict on the same evidence floor that makes "disproven"
    // mean something; a weak record needs only its newest observation. One
    // old failure on a strong record is history, and stays history.
    const streak = Number(h?.streak) || 0;
    const stalled = streak > 0 && (streak >= HEALTH_MIN_ATTEMPTS || !strongRecord);
    // Vendor health (owner directive 2026-12-04): the relay behind a model
    // can refuse everything it carries, and the model's own ledger cannot
    // see that — each of its models looks merely untested. A member whose
    // vendor is measured unreliable is demoted, unless the member itself is
    // disproven: that is the stronger verdict and it stands.
    //
    // A vendor tier is a PRIOR and a member's own answer is EVIDENCE, so the
    // prior only speaks for a member that has never answered (2026-12-13).
    // Without the `ok === 0` floor, one success on a member whose vendor
    // happened to be measured unreliable still left it tiered "unreliable" —
    // below members that had never been tried at all — which is how an auto
    // chain ends up leading with its unknowns (owner: the chain must rank the
    // models that actually serve). A member with a strong record already
    // escaped this; a member with one or two answers did not, and one answer
    // is still the member's own evidence about itself.
    const vendor = vendorOf(m.modelId);
    const vs = vendor ? vendorStats[vendor] : null;
    const vTier = vs?.tier || null;
    const ownTier = attempts === 0 ? "unproven"
      : attempts >= HEALTH_MIN_ATTEMPTS && ok === 0 ? "disproven"
        : cooling || stalled ? (strongRecord ? "cooling" : "stalled")
          : ok > 0 ? (thin ? "thin" : "proven") : "unproven";
    // Account-refused, as CURRENT STATE: the account's own 403 on the
    // member's newest attempts, not a verdict spread over the whole window.
    // The window rule stays as the floor (two 403s and this door never got a
    // single answer — there is no older success to lean on), and because the
    // evidence is that door's own ledger, a refusal on the cloud account
    // never demotes a model locally.
    const verdict = refusalVerdict({
      refusedCount: Number(h?.refused) || 0,
      ok,
      refusalStreak: Number(h?.refusalStreak) || 0,
      refusalAgeMs: h?.refusalAgeMs ?? null,
      ttlMs: REFUSAL_TTL_MS
    });
    const accountRefused = verdict.refused;
    // A refusal whose evidence has gone stale keeps the refused tier (last in
    // the order) but stays in the chain as a last resort: a skipped member is
    // never tried, so without this the chain could not notice an account
    // switching a model back on.
    const refusalAgedOut = verdict.agedOut;
    const valueTier = accountRefused || refusalAgedOut ? "refused"
      : ownTier === "disproven" ? "disproven"
        : vTier === "unreliable" && !strongRecord && ok === 0 ? "unreliable" : ownTier;
    const routedQualified = (valueTier === "proven" || valueTier === "thin") &&
      attempts >= 5 && 10 * ok >= 9 * attempts && streak === 0;
    const canary = canaries?.[m.modelId];
    const age = now - canary?.completedAt;
    // Exact-model tool canaries can start a trial, but are not routed traffic.
    // Fresh routed failures always take precedence over this bootstrap.
    const canaryQualified = Number.isFinite(canary?.completedAt) && age >= 0 && age < 24 * 60 * 60 * 1000 &&
      Number.isInteger(canary?.attempts) && canary.attempts >= 20 && canary.ok === canary.attempts &&
      Number.isFinite(canary.maxOutputPrice) && Number.isFinite(m.completion) &&
      m.completion >= 0 && m.completion <= canary.maxOutputPrice &&
      !(h?.fail > 0) && streak === 0 && !cooling && !accountRefused && !refusalAgedOut;
    const primaryQualified = routedQualified || canaryQualified;
    const qualificationSource = routedQualified ? "routed" : canaryQualified ? "live-canary" : null;
    return { ...m, lastHealthFailureAt: h?.lastFailAt ?? null,
      thinBook: thin, reliability: round(reliability), speed: round(speed), primaryQualified, qualificationSource,
      valueScore: score === null ? null : round((score * reliability * speed) / cost),
      measuredAttempts: attempts, cooling, stalled, streak, valueTier,
      accountRefused, refusalAgedOut, refusedCount: Number(h?.refused) || 0,
      refusalStreak: Number(h?.refusalStreak) || 0,
      p90Ms: Number.isFinite(h?.p90Ms) ? h.p90Ms : null,
      p90Samples: Number.isFinite(h?.p90Samples) ? h.p90Samples : null,
      ...(vendor ? { vendor, vendorTier: vTier,
        vendorAttempts: vs?.attempts ?? null, vendorRate: vs?.rate ?? null } : {}) };
  });
  const tierRank = { proven: 0, thin: 1, cooling: 2, unproven: 3, stalled: 4, unreliable: 5, disproven: 6, refused: 7 };
  if (reorder) {
    ranked.sort((a, b) => tierRank[a.valueTier] - tierRank[b.valueTier] ||
      (b.valueScore ?? -1) - (a.valueScore ?? -1) ||
      (b.score ?? 0) - (a.score ?? 0) ||
      (a.effectiveBlended ?? 0) - (b.effectiveBlended ?? 0) ||
      String(a.modelId).localeCompare(String(b.modelId)));
  }
  // A refused member is SKIPPED, not merely demoted: its whole node list
  // answers the same 403, so attempting it spends an attempt and buys nothing.
  // Skipping never empties a chain — if every member is refused, they all stay
  // and the request fails with the real reason rather than "no candidates".
  const usable = ranked.filter(m => !m.accountRefused);
  const served = !includeRefused && usable.length ? usable : ranked;
  return { ...snapshot, health: { windowHours: health?.windowHours ?? null,
    fleetRate, fastestMs: health?.fleet?.fastestMs ?? null,
    computedAt: health?.computedAt ?? null, cooldownMs: HEALTH_COOLDOWN_MS,
    refusalTtlMs: REFUSAL_TTL_MS,
    failureClasses: health?.fleet?.failureClasses ?? null,
    refused: ranked.filter(m => m.accountRefused || m.refusalAgedOut).map(m => ({
      modelId: m.modelId, refusals: m.refusedCount,
      streak: m.refusalStreak, agedOut: Boolean(m.refusalAgedOut) })) },
    models: served };
}
