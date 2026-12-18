import { AUTO_RESERVE_MODEL, MARKET_CHAINS } from "./chains.js";
import { withinDeadline } from "./deadline.js";
import { ROUTING_READ_TIMEOUT_MS } from "./market-feed.js";
import { confirmedEnabled } from "./qualification.js";

// Keep all three lanes within the scheduled invocation's subrequest budget.
export const QUOTA_PROBE_CAP = 12;
const LANES = Object.keys(MARKET_CHAINS);

/** The final upstream model of successful requests in each lane, most-used
 * first. Cache hits (zero attempts) and scheduler probes are not traffic. */
export async function loadProbeTraffic(db, now) {
  const byLane = new Map();
  if (!db) return byLane;
  try {
    const { results } = await withinDeadline(ROUTING_READ_TIMEOUT_MS, null, () => db.prepare(`
      SELECT requested_model, selected_model FROM routing_decisions
      WHERE ts BETWEEN datetime(?1, 'unixepoch', '-2 hours') AND datetime(?1, 'unixepoch')
        AND requested_model IN (${LANES.map((_, i) => `?${i + 2}`).join(", ")}) AND ok = 1 AND attempts > 0
      GROUP BY requested_model, selected_model
      ORDER BY requested_model, count(*) DESC, max(ts) DESC, selected_model
    `).bind(Math.floor(now / 1000), ...LANES).all());
    for (const { requested_model, selected_model } of results || []) {
      if (!byLane.has(requested_model)) byLane.set(requested_model, []);
      byLane.get(requested_model).push(selected_model);
    }
  } catch {
    console.error("heartbeat: serving traffic unavailable for probe priority");
  }
  return byLane;
}

/** Only reserve slots for in-book models. Prefer a distinct, reachable backup
 * over an unchecked one, with the configured reserve first in either group.
 * Unavailable backups still get a chance to recover via rotation. */
export function quotaProbePriority(members, recent = [], freshResults, bid, now) {
  const eligible = new Set(members.map(m => m.modelId));
  const serving = recent.find(id => eligible.has(id)) ?? null;
  const atBid = ({ modelId }) => {
    const probe = freshResults?.[modelId];
    return probe?.bid === bid ? probe : undefined;
  };
  const backups = members.filter(m => m.modelId !== serving && !m.accountRefused &&
    !m.refusalAgedOut && !m.cooling && !m.stalled && m.valueTier !== "disproven" &&
    !["refused", "quota"].includes(atBid(m)?.status));
  const reachable = backups.filter(m => confirmedEnabled(atBid(m), bid, now));
  const pool = reachable.length ? reachable : backups;
  const fallback = pool.find(m => m.modelId === AUTO_RESERVE_MODEL) ?? pool[0];
  return { serving, fallback: fallback?.modelId ?? null };
}

/** Reserve at most two slots, then check never-probed and stalest first.
 * Unused priority slots go back to rotation; no model gets two calls. */
export function quotaProbeOrder(members, previousResults = {}, { serving, fallback } = {}) {
  const priority = m => m.modelId === serving ? 0 : m.modelId === fallback ? 1 : 2;
  const lastAt = m => {
    const probe = previousResults?.[m.modelId];
    const at = probe?.attemptedAt ?? probe?.probedAt;
    return Number.isFinite(at) ? at : null;
  };
  const unique = new Map();
  for (const m of members) if (!unique.has(m.modelId)) unique.set(m.modelId, m);
  return [...unique.values()]
    .map((member, index) => ({ member, index, priority: priority(member), at: lastAt(member) }))
    .sort((a, b) => a.priority - b.priority || (a.at === null ? 0 : 1) - (b.at === null ? 0 : 1) ||
      (a.at ?? 0) - (b.at ?? 0) || a.index - b.index)
    .slice(0, QUOTA_PROBE_CAP)
    .map(x => x.member);
}
