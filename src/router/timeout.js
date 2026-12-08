/**
 * Per-attempt timeouts from measured latency.
 *
 * A single 25s ceiling for every model is wrong in both directions:
 *
 *  - A model whose working calls take 4s holds the ladder for 25s when it is
 *    actually dead, and the chain's pre-commit budget is 30s — one such
 *    member can eat most of a request.
 *  - A model whose working calls take 20s gets cut at 25s on its slow tail,
 *    which reads as a failure and feeds the health model a verdict about
 *    latency rather than about the model.
 *
 * Timeouts were the dominant failure mode before this: 105 of ~150 failures in
 * 24h were `Request timed out` (measured 2026-12-07).
 *
 * The policy is one number per model, derived from that model's own p90 of
 * SUCCESSFUL attempts — a timeout's latency measures the timeout, not the
 * model. Unmeasured models keep today's default, so nothing changes for a
 * member the ledger has never seen.
 */

/** Floor: a fast model still gets room for a cold start and a long completion. */
export const MIN_MODEL_TIMEOUT_MS = 8000;

/** Padding over p90: p90 is where 90% of working calls land, not the ceiling. */
export const P90_PADDING = 1.5;

/**
 * The timeout for one attempt against `candidate`.
 *
 * @param candidate  chain member; `p90Ms` is its measured p90 (null when unmeasured)
 * @param defaultTimeoutMs  the request-level ceiling — never exceeded
 */
export function attemptTimeoutFor(candidate, defaultTimeoutMs) {
  const p90 = Number.isFinite(candidate?.p90Ms) && candidate.p90Ms > 0 ? candidate.p90Ms : null;
  if (p90 === null) return defaultTimeoutMs;
  const padded = Math.round(p90 * P90_PADDING);
  return Math.max(MIN_MODEL_TIMEOUT_MS, Math.min(defaultTimeoutMs, padded));
}
