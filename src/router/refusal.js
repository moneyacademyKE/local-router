/** Account refusal — the gateway refusing to sell THIS account a model.
 *
 * The gateway answers 403 "model disabled in your preferences (re-enable
 * under Dashboard → Models & pricing)" when the account has a model switched
 * off. That is an ACCOUNT setting: not a model fault, not a relay fault. The
 * model may be the best value in the chain and it may answer the moment the
 * owner switches it back on. Two facts follow, and both are about evidence
 * rather than policy:
 *
 *   1. A refusal is a verdict about NOW. A model that answered two thousand
 *      times yesterday and answers 403 today is refused TODAY. A verdict
 *      computed over the whole window ("refused twice AND never answered")
 *      cannot see that: it reads yesterday's successes, keeps the model at
 *      the head of the chain, and every request spends an attempt to learn
 *      the same thing again. The verdict has to look at the newest attempts.
 *
 *   2. A refusal ages out. A skipped member is never tried, so its evidence
 *      stops moving — without an expiry the chain would keep it out forever,
 *      even after the account re-enables it. The expiry lets it back in as
 *      the LAST resort: demoted, never leading, so the chain can discover
 *      the change without paying for it on every request.
 *
 * Pure data in, pure data out — no clock reads unless the caller passes one,
 * no database, no fetch. The verdict is a fact about a ledger, and the
 * ledger is the only thing anyone can audit later.
 */

/** Consecutive 403s in a member's newest attempts that brand it refused.
 * One refusal is an anecdote; two in a row is a pattern the account set. */
export const REFUSAL_STREAK_MIN = 2;

/** How long a refusal verdict holds before the member is let back in as a
 * last resort. Long enough that a stale verdict is rare, short enough that a
 * re-enabled model comes back within the hour. */
export const REFUSAL_TTL_MS = 30 * 60 * 1000;

/** The trailing run of 403s in a member's newest attempts (newest first).
 * A success anywhere in the tail ends the run — the account answered, so the
 * model is not being refused right now. */
export function trailingRefusalStreak(rows) {
  let n = 0;
  for (const row of rows || []) {
    if (Number(row?.status) === 403) n += 1;
    else break;
  }
  return n;
}

/** Epoch ms of the newest 403 in a tail (null when there is none). The
 * ledger's ts is UTC, second-granular: "2026-12-14 05:46:02". */
export function refusalAgeMs(rows, now = Date.now()) {
  for (const row of rows || []) {
    if (Number(row?.status) !== 403) continue;
    const ts = Date.parse(String(row?.ts || "").replace(" ", "T") + "Z");
    if (!Number.isFinite(ts)) return null;
    return Number(now) - ts;
  }
  return null;
}

/** The verdict on one member.
 *
 *   refused — the account refuses this model NOW. It leaves the served chain:
 *             every node of the model answers the same 403, so attempting it
 *             spends an attempt and buys nothing.
 *   agedOut — the refusal was real but its evidence has gone stale. The
 *             member keeps the refused tier (last in the order) and stays in
 *             the chain as a last resort, so a re-enabled model can be
 *             rediscovered without leading the chain while it is broken.
 *
 * Even when this door has never answered the model, a repeated 403 is not a
 * permanent verdict: after the TTL, the model returns as a last-resort probe.
 * That is the only way this router can discover an owner re-enabling it while
 * it was skipped. A fresh refusal remains refused; a stale one remains
 * visibly aged-out and is kept behind live alternatives.
 */
export function refusalVerdict({
  refusedCount = 0,
  ok = 0,
  refusalStreak = 0,
  refusalAgeMs: age = null,
  ttlMs = REFUSAL_TTL_MS
} = {}) {
  const neverAnswered = Number(refusedCount) >= 2 && Number(ok) === 0;
  const refusalEvidence = neverAnswered || Number(refusalStreak) >= REFUSAL_STREAK_MIN;
  if (!refusalEvidence) return { refused: false, agedOut: false };
  const hasAge = age !== null && Number.isFinite(Number(age));
  if (!hasAge || Number(age) <= Number(ttlMs)) return { refused: true, agedOut: false };
  return { refused: false, agedOut: true };
}
