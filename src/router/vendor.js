/** Vendor-level health: the relay behind a model, not the model itself.
 *
 * The attempt ledger measures a model id, and a model id names its vendor:
 * "cb/deepseek-v4.1-flash" is DeepSeek sold by cb. A relay that refuses
 * every request sinks every model it carries, and the per-model ledger
 * cannot see that — each of its models looks untested or unlucky, so the
 * chain keeps buying from it and keeps losing the attempt (owner directive
 * 2026-12-04: "demote providers that are unreliable").
 *
 * The vendor key is the id's first path segment. For every id the market
 * quotes with a path, that segment IS the feed's own owned_by — checked
 * against the live feed, 276 of 276 scoped ids agree — so the key is the
 * vendor of record, not a guess. An id with no path (an alias) has no
 * vendor and is never demoted: absence of evidence is not evidence.
 *
 * The rule is deliberately evidence-gated:
 *   - at least VENDOR_MIN_ATTEMPTS attempts (one refusal is an anecdote);
 *   - failures spread over at least VENDOR_MIN_FAILED_MODELS DISTINCT
 *     models (one broken model is not a broken relay);
 *   - a raw success rate at or below VENDOR_UNRELIABLE_RATE.
 * Account refusals (403) are excluded from the measurement: the account's
 * own preference switch is not the relay's failure.
 * Below those floors the vendor is unknown and nothing is demoted.
 *
 * The alternative we rejected: a hand-kept exclusion list of dead relays.
 * It goes stale the moment a relay recovers and it cannot be argued with
 * the ledger. A relay that starts answering loses the demotion as soon as
 * the evidence ages out of the window — self-healing, not a policy edit.
 */

// Evidence floors. Eight attempts is the same order as the per-model floor
// (HEALTH_MIN_ATTEMPTS); two distinct models is the difference between a
// dead relay and one dead model.
export const VENDOR_MIN_ATTEMPTS = 8;
export const VENDOR_MIN_FAILED_MODELS = 2;
// A relay that answers a fifth of its attempts is bad, not dead: it keeps
// its place and is judged on what it measured.
export const VENDOR_UNRELIABLE_RATE = 0.2;

/** The vendor of a model id: its first path segment, or null for an alias. */
export function vendorOf(modelId) {
  const id = String(modelId ?? "");
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : null;
}

/** The verdict on one vendor, or null when the evidence does not support
 * any verdict. Null is the honest answer for a relay nobody has tried. */
export function vendorTier(stats) {
  if (!stats) return null;
  const attempts = Number(stats.attempts) || 0;
  if (attempts < VENDOR_MIN_ATTEMPTS) return null;
  if ((Number(stats.failedModels) || 0) < VENDOR_MIN_FAILED_MODELS) return null;
  const ok = Number(stats.ok) || 0;
  if (ok / attempts > VENDOR_UNRELIABLE_RATE) return null;
  return "unreliable";
}

/** Groups the attempt ledger by vendor. One pass over the same rows the
 * per-model aggregate reads, so vendor health and model health always come
 * from the same window and can never disagree about what happened.
 *
 * The window is the ledger's whole retention, not the model window, and the
 * reason is the failure mode itself: a dead relay's models stop being tried
 * (they are disproven, so they rank last), so the relay goes QUIET. Judged
 * on the last day it looks untried rather than dead, and its models drift
 * back into the chain as "unproven". Seven days is every evidence the
 * ledger keeps, so a dead relay stays convicted until it answers again.
 *
 * A read failure yields no vendors — which demotes nothing. */
export async function aggregateVendors(db, window = "-7 days") {
  try {
    const res = await db.prepare(
      "SELECT CASE WHEN instr(model, '/') > 0 THEN substr(model, 1, instr(model, '/') - 1) END AS vendor, " +
      "SUM(ok) AS ok, COUNT(*) AS attempts, " +
      "COUNT(DISTINCT CASE WHEN ok = 0 THEN model END) AS failed_models " +
      "FROM routing_attempts WHERE ts >= datetime('now', ?1) " +
      // An account-level 403 ("model disabled in your preferences", or an
      // auth rejection) is a decision about the ACCOUNT, not about the relay
      // behind the model. Counting it against the relay condemned seventeen
      // relays on an account that had switched most of its models off — and
      // it sank the members those relays carried that still answered, below
      // members nobody had ever tried. A relay is only convicted by the
      // failures it caused itself.
      "AND (status IS NULL OR status <> 403) GROUP BY vendor"
    ).bind(window).all();
    const vendors = {};
    for (const r of res?.results || []) {
      if (!r.vendor) continue; // an alias id names no vendor to judge
      const attempts = Number(r.attempts) || 0;
      const ok = Number(r.ok) || 0;
      const failedModels = Number(r.failed_models) || 0;
      const rate = attempts > 0 ? ok / attempts : null;
      vendors[r.vendor] = {
        ok, attempts, failedModels,
        rate: rate === null ? null : Number(rate.toFixed(3)),
        tier: vendorTier({ ok, attempts, failedModels })
      };
    }
    return vendors;
  } catch { return {}; }
}
