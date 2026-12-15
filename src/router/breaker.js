/**
 * Session Circuit Breaker
 *
 * The router has always had a per-REQUEST retry budget (maxAttempts per
 * request) and no memory of a client that keeps failing. Live 2026-12-07: one
 * fingerprint session (fp-5cd5dd96fb08d9f8) retried every 18 seconds into a
 * dead relay for seven hours — 1,290 requests, each burning its full
 * 10-model ladder at 8ms per attempt. 12,904 dead upstream attempts, zero
 * content, and nothing in the system ever told that client to back off.
 *
 * The breaker is that memory, and it is deliberately narrow:
 *
 *   - It counts CONSECUTIVE unserved requests per session. A success clears
 *     the count, so a client that mostly works is never delayed by a bad
 *     afternoon.
 *   - It only counts requests that actually burned an upstream attempt
 *     (attempts > 0). A malformed request is the caller's bug, not a reason
 *     to slow the caller down.
 *   - It trips at FAILURE_THRESHOLD consecutive failures, then refuses with
 *     429 + Retry-After until the cooldown passes. The cooldown DOUBLES per
 *     trip (60s, 120s, 240s ... 15min cap) and the failure count is sticky
 *     across cooldowns: a probe that fails re-trips immediately instead of
 *     buying another full ladder. Measured against the storm that motivated
 *     it, that turns 1,290 requests / 12,904 attempts into ~30 probes /
 *     ~300 attempts.
 *   - It never bans. Cooldown expiry admits the next request normally; one
 *     success erases the row.
 *
 * State lives in L1 (the per-isolate cache store) backed by D1 so a trip
 * survives isolate recycling and colo hops. Observability must never break
 * routing: every D1 failure degrades silently to memory-only, exactly like
 * session pins.
 */

import { getBreakerEntry, setBreakerEntry, clearBreakerEntry } from "./cache.js";
import { jsonResponse, recordRoutingAnalytics } from "./telemetry.js";
import { withinDeadline } from "./deadline.js";
import { ROUTING_READ_TIMEOUT_MS } from "./market-feed.js";

export const FAILURE_THRESHOLD = 3;
export const BASE_COOLDOWN_MS = 60 * 1000;
export const MAX_COOLDOWN_MS = 15 * 60 * 1000;
const CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Cooldown for the Nth trip: 60s, 120s, 240s ... capped at 15 minutes.
 * Exported so the tests can pin the curve without a clock.
 */
export function cooldownFor(trips) {
  if (!Number.isFinite(trips) || trips <= 0) return 0;
  return Math.min(BASE_COOLDOWN_MS * Math.pow(2, trips - 1), MAX_COOLDOWN_MS);
}

/**
 * Pure verdict. `state` is what getBreakerState returned (or null); `nowMs`
 * is passed in so this function never reads a clock of its own.
 */
export function evaluateBreaker(state, nowMs) {
  const consecutiveFailures = state?.consecutiveFailures || 0;
  const trips = state?.trips || 0;
  const trippedUntil = state?.trippedUntil || 0;
  if (trippedUntil > nowMs) {
    return {
      open: true,
      retryAfterSec: Math.max(1, Math.ceil((trippedUntil - nowMs) / 1000)),
      consecutiveFailures,
      trips
    };
  }
  return { open: false, retryAfterSec: 0, consecutiveFailures, trips };
}

/**
 * Does this result count against the session? Only a request that actually
 * burned an upstream attempt is evidence that the route is dead; a malformed
 * request (attempts 0) is the caller's bug, not a reason to slow them down.
 * Pure, so the rule lives in one place and is testable without a worker.
 */
export function countsAgainstBreaker(result) {
  return !!result && result.success !== true && (result.attempts || 0) > 0;
}

function normalize(row) {
  if (!row) return null;
  return {
    consecutiveFailures: Number(row.consecutive_failures ?? row.consecutiveFailures) || 0,
    trips: Number(row.trips) || 0,
    trippedUntil: Number(row.tripped_until ?? row.trippedUntil) || 0
  };
}

/**
 * Read the breaker state for a session: L1 first, D1 on miss, null when
 * neither has anything (a session that has never failed).
 */
export async function getBreakerState(store, sessionId, env, signal) {
  if (!sessionId) return null;
  const mem = getBreakerEntry(store, sessionId);
  if (mem) return mem;
  try {
    if (!env?.ROUTING_DB) return null;
    const row = await withinDeadline(ROUTING_READ_TIMEOUT_MS, signal, () => env.ROUTING_DB
      .prepare("SELECT consecutive_failures, trips, tripped_until FROM session_breakers WHERE session_id = ?1")
      .bind(sessionId).first());
    const state = normalize(row);
    if (state) setBreakerEntry(store, sessionId, state);
    return state;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/**
 * Count one unserved request. `state` is the value read at request start (so
 * this never needs a second D1 read); it may be null for a first failure.
 * Returns the new state, which is also what the caller should persist-aware.
 */
export function noteBreakerFailure(store, env, ctx, sessionId, state, nowMs = Date.now()) {
  if (!sessionId) return null;
  const prior = state || getBreakerEntry(store, sessionId) || {
    consecutiveFailures: 0, trips: 0, trippedUntil: 0
  };
  const consecutiveFailures = prior.consecutiveFailures + 1;
  const trips = consecutiveFailures >= FAILURE_THRESHOLD ? prior.trips + 1 : prior.trips;
  const trippedUntil = consecutiveFailures >= FAILURE_THRESHOLD
    ? nowMs + cooldownFor(trips)
    : prior.trippedUntil;
  const next = { consecutiveFailures, trips, trippedUntil };
  setBreakerEntry(store, sessionId, next);
  persist(env, ctx, sessionId, next, nowMs);
  return next;
}

/**
 * A served request erases the breaker: one success is enough evidence that
 * this client is not the problem.
 */
export function noteBreakerSuccess(store, env, ctx, sessionId) {
  if (!sessionId) return;
  const had = getBreakerEntry(store, sessionId);
  if (!had) return; // never failed: no D1 write, no delete
  clearBreakerEntry(store, sessionId);
  try {
    if (!env?.ROUTING_DB) return;
    const p = env.ROUTING_DB
      .prepare("DELETE FROM session_breakers WHERE session_id = ?1")
      .bind(sessionId)
      .run()
      .catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  } catch {}
}

function persist(env, ctx, sessionId, state, nowMs) {
  try {
    if (!env?.ROUTING_DB) return;
    const stmts = [
      env.ROUTING_DB.prepare(
        "INSERT INTO session_breakers (session_id, consecutive_failures, trips, tripped_until, updated_at) " +
        "VALUES (?1,?2,?3,?4,?5) " +
        "ON CONFLICT(session_id) DO UPDATE SET consecutive_failures=excluded.consecutive_failures, " +
        "trips=excluded.trips, tripped_until=excluded.tripped_until, updated_at=excluded.updated_at"
      ).bind(sessionId, state.consecutiveFailures, state.trips, state.trippedUntil, nowMs).run()
    ];
    if (Math.random() < 0.01) {
      stmts.push(env.ROUTING_DB
        .prepare("DELETE FROM session_breakers WHERE updated_at < ?1")
        .bind(nowMs - CLEANUP_AGE_MS)
        .run());
    }
    const p = Promise.all(stmts).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  } catch {}
}

/**
 * The whole worker-facing policy in one call: read the state, decide, and
 * either hand back a refusal Response or the state the caller needs to
 * record an outcome. The chat path stays a request handler instead of
 * growing a breaker implementation inline (worker.js hit the 500-LOC lint
 * ceiling the moment the gate landed).
 */
export async function breakerGate({ store, env, ctx, sessionId, requestedModel, budgetCap, requestStart, signal }) {
  const state = await getBreakerState(store, sessionId, env, signal);
  signal?.throwIfAborted();
  const verdict = evaluateBreaker(state, Date.now());
  if (!verdict.open) return { state, refusal: null };
  // The refusal is cheap and visible: no ranking, no upstream fetch, one
  // decision row carrying a reason no other path can produce.
  ctx.waitUntil(recordRoutingAnalytics(env, {
    ok: false,
    requestedModel,
    attempts: 0,
    latencyMs: Date.now() - requestStart,
    budgetCap,
    sessionId,
    error: "session_breaker_open"
  }));
  return {
    state,
    refusal: jsonResponse({
      error: {
        message: `Session backing off after ${verdict.consecutiveFailures} consecutive failed routes; retry in ${verdict.retryAfterSec}s.`,
        type: "rate_limit_error",
        reason: "session_breaker_open",
        retry_after: verdict.retryAfterSec
      }
    }, 429, { "Retry-After": String(verdict.retryAfterSec) })
  };
}

/**
 * Record what a result means for the session: served clears the breaker,
 * unserved-with-attempts counts toward the next trip, everything else (a
 * client error, a cache hit) leaves it untouched.
 */
export function noteBreakerOutcome({ store, env, ctx, sessionId, state, result }) {
  if (result?.success) {
    noteBreakerSuccess(store, env, ctx, sessionId);
    return;
  }
  if (countsAgainstBreaker(result)) {
    noteBreakerFailure(store, env, ctx, sessionId, state);
  }
}
