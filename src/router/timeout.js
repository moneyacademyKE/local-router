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
 * Below this many successful samples a p90 is not a percentile, it is one of
 * three or four data points — with n=4 the "p90" is the third smallest, so the
 * figure describes the FAST end of a model's envelope. Acting on it cuts the
 * model's ordinary working calls, records them as failures, and demotes it for
 * being slow (P3, 2026-12-10 audit: cb/glm-5.4 read 28.7s at n=4 against a true
 * 86.0s envelope). Unmeasured is safer than mismeasured.
 */
export const P90_MIN_SAMPLES = 20;

/**
 * Ceiling for a MEASURED model, above the request default.
 *
 * The old policy was `min(default, p90 * 1.5)`, so the measurement could only
 * ever LOWER a timeout — 52 of 13,959 successful attempts in a week took longer
 * than 25s, and every one of cb/glm-5.4's successes sat above the clamp meant
 * to describe it (P2, 2026-12-10 audit). A model whose working calls take 40s
 * was killed at 25s forever and could never demonstrate otherwise.
 *
 * The measured figure now widens as well as tightens, up to this ceiling: a
 * genuinely slow model gets the room its own record asks for, while the request
 * stays bounded. A dead model still fails fast, because a dead model has no
 * successful samples to widen it.
 */
export const MAX_MEASURED_TIMEOUT_MS = 90000;

/**
 * The timeout for one attempt against `candidate`.
 *
 * @param candidate  chain member; `p90Ms` is its measured p90 (null when
 *                   unmeasured) and `p90Samples` how many successes it rests on
 * @param defaultTimeoutMs  the request-level default — a floor for measured
 *                   models, an exact ceiling for unmeasured ones
 */
export function attemptTimeoutFor(candidate, defaultTimeoutMs) {
  const p90 = Number.isFinite(candidate?.p90Ms) && candidate.p90Ms > 0 ? candidate.p90Ms : null;
  if (p90 === null) return defaultTimeoutMs;
  const padded = Math.round(p90 * P90_PADDING);
  const ceiling = Math.max(defaultTimeoutMs, MAX_MEASURED_TIMEOUT_MS);
  const samples = Number.isFinite(candidate?.p90Samples) ? candidate.p90Samples : 0;
  if (samples < P90_MIN_SAMPLES) {
    // Thin book: the figure may WIDEN the timeout but never tighten it. A
    // model whose few successes are slow gets room to earn more samples; one
    // whose few successes are fast keeps the default, so nothing is cut that
    // the default would have allowed. Letting a thin figure tighten would
    // starve the model of exactly the successes it needs to stop being thin.
    return Math.min(ceiling, Math.max(defaultTimeoutMs, padded));
  }
  return Math.min(ceiling, Math.max(MIN_MODEL_TIMEOUT_MS, padded));
}

/**
 * The same measurement is wrong for a NON-STREAMING call.
 *
 * `attemptTimeoutFor` describes TIME TO FIRST BYTE: the streaming executor
 * clears its timer when response headers arrive, so p90 of successful
 * attempts is exactly the right statistic. A non-streaming fetch resolves
 * only when the LAST byte arrives, so the same number is a cap on the whole
 * ANSWER — and the flat 25s default silently truncates any generation longer
 * than about 6k output tokens.
 *
 * Measured on this door (2026-12-10): 6,033 output tokens in 24.8s (~4.1ms
 * per token); a 60k-token prefill reached first byte in 3.0s; and a
 * `max_tokens: 4000` request was cut three times and answered
 * `504 — pre-commit budget exhausted after 60003ms`. The client asked for the
 * tokens and the router refused to wait for them.
 *
 * So a non-streaming attempt gets a floor of the pre-commit budget (that
 * constant already encodes how long we will keep a client waiting) plus a
 * generation allowance derived from the client's own `max_tokens`.
 */

/** Prefill + queue room on top of the output allowance. Measured 3.0s at 60k. */
export const PREFILL_ALLOWANCE_MS = 8000;

/** Per output token, padded over the measured rate. Two doors, two speeds:
 *  the local door generates at ~4.1ms/token (6,033 tokens in 24.8s) while the
 *  cloud door measured 26.7ms/token (1,768 tokens in 47.3s) on the same day.
 *  Sizing from the fast door alone still cut the slow one, so the constant
 *  covers the slower measurement; MAX_NONSTREAM_TIMEOUT_MS bounds the cost. */
export const MS_PER_OUTPUT_TOKEN = 30;

/** Ceiling for one non-streaming attempt: long answers, still bounded. */
export const MAX_NONSTREAM_TIMEOUT_MS = 120000;

/** Hard ceiling for the whole non-streaming candidate ladder. */
export const MAX_NONSTREAM_BUDGET_MS = 120000;

/**
 * Per-attempt ceiling for a non-streaming call.
 *
 * @param requestBody  the client's body; `max_tokens` (or `max_completion_tokens`)
 *                     is the client's own statement of how much output it wants
 * @param defaultTimeoutMs  the streaming default, used as a floor only
 * @param budgetFloorMs     the pre-commit budget: the shortest a whole answer may take
 */
export function nonStreamingTimeoutFor(requestBody, defaultTimeoutMs, budgetFloorMs) {
  const declared = Number(requestBody?.max_tokens ?? requestBody?.max_completion_tokens);
  const allowance = Number.isFinite(declared) && declared > 0
    ? PREFILL_ALLOWANCE_MS + Math.round(declared * MS_PER_OUTPUT_TOKEN)
    : 0;
  const floor = Math.max(defaultTimeoutMs, budgetFloorMs || 0);
  return Math.min(Math.max(floor, allowance), MAX_NONSTREAM_TIMEOUT_MS);
}

/**
 * Total retry budget for the non-streaming candidate ladder.
 *
 * executeWithFallback shares this budget across attempts. If an eligible
 * backup remains, the current candidate may use at most half the time left;
 * a lone candidate keeps its full answer allowance. Repairs share the current
 * candidate's deadline. The hard cap prevents a second wait from stretching
 * the request to the old three-minute ceiling.
 */
export function nonStreamingBudgetFor(attemptCeilingMs, defaultBudgetMs) {
  return Math.min(Math.max(defaultBudgetMs, attemptCeilingMs * 2), MAX_NONSTREAM_BUDGET_MS);
}
