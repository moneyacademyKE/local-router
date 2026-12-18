import { AUTO_RESERVE_MODEL } from "./chains.js";
import { withinDeadline } from "./deadline.js";
import { ROUTING_READ_TIMEOUT_MS } from "./market-feed.js";
import { readSnapshot } from "./snapshot-store.js";
import { probeTool } from "./tool-canary.js";

const ROW = "auto-tool-qualification-v2";
export const QUALIFICATION_PERIOD_MS = 30 * 60_000;
export const QUALIFICATION_FRESH_MS = 6 * 60 * 60_000;
export const QUALIFICATION_PAIRS = 3;
export const QUALIFICATION_MIN_SCORE = 45;
const ENABLEMENT_FRESH_MS = 2 * QUALIFICATION_PERIOD_MS; // One hour covers the usual probe rotation.
const MAX_PROMPT_QUOTE = 3;
const MAX_CANDIDATES = 2;
const RETAIN_MS = 24 * 60 * 60_000;

export const qualificationEnabled = env => env?.AUTO_TOOL_QUALIFICATION === "1";

const parse = row => {
  try { return JSON.parse(row?.payload) || {}; } catch { return {}; }
};

export async function readQualification(db, now, signal) {
  try {
    return await withinDeadline(ROUTING_READ_TIMEOUT_MS, signal, async child => {
      const { models = {}, summary = null } = parse(await readSnapshot(db, ROW));
      const qualified = Object.keys(models).filter(id => cleanPairs(models[id], now).length >= QUALIFICATION_PAIRS);
      if (!qualified.length) return { summary };
      child.throwIfAborted();
      // Query only current contenders, using the (model, ts) index. The
      // 30-minute aggregate is useful for value ranking, but too old to veto
      // a promotion after a real request has already failed.
      const { results } = await db.prepare(
        "SELECT model, CAST(strftime('%s', MAX(ts)) AS INTEGER) * 1000 AS failed_at FROM routing_attempts " +
        "WHERE model IN (SELECT value FROM json_each(?1)) AND ts >= datetime(?2, 'unixepoch') " +
        "AND provider = 'inferhub-auto' AND ok = 0 " +
        "AND (status IS NULL OR status NOT IN (400, 401, 402, 413, 422)) GROUP BY model"
      ).bind(JSON.stringify(qualified), Math.floor((now - QUALIFICATION_FRESH_MS) / 1000)).all();
      return { models, summary, failures: Object.fromEntries(results.map(row => [row.model, row.failed_at])) };
    });
  } catch {
    // Missing proof (including an unreadable ledger) cannot authorize a lead.
    return { unavailable: true };
  }
}

function cleanPairs(entry, now, failedAt) {
  const failure = Number.isFinite(failedAt) ? failedAt : -1;
  const samples = Array.isArray(entry?.pairs) ? entry.pairs : [];
  // The ledger timestamps failures to whole seconds. In the same second, err
  // on the side of another measurement rather than handing back the lead.
  const distinct = new Map();
  for (const p of samples) {
    if (!Number.isFinite(p?.at) || p.at > now || now - p.at >= QUALIFICATION_FRESH_MS ||
        Math.floor(p.at / 1000) * 1000 <= failure || !Number.isFinite(p.ms) || p.ms < 0) continue;
    const tick = Math.floor(p.at / QUALIFICATION_PERIOD_MS);
    if (!distinct.has(tick) || p.ms > distinct.get(tick).ms) distinct.set(tick, p);
  }
  return [...distinct.values()].sort((a, b) => a.at - b.at);
}

function priceScore(model, ms = 1) {
  return model.score / (Math.max(0.000001, model.effectiveBlended) * Math.max(1, ms));
}

export function toolQualification(model, entry, now, failedAt) {
  if (model?.modelId === AUTO_RESERVE_MODEL || !(model?.score >= QUALIFICATION_MIN_SCORE) ||
      !Number.isFinite(model.effectiveBlended) || model.effectiveBlended < 0 ||
      !Number.isFinite(model.prompt) || model.prompt < 0 || model.prompt > MAX_PROMPT_QUOTE ||
      !Number.isFinite(model.completion) || model.completion < 0 ||
      !Number.isFinite(entry?.bid) || model.completion > entry.bid) return null;
  const pairs = cleanPairs(entry, now, failedAt);
  if (pairs.length < QUALIFICATION_PAIRS) return null;
  const worstMs = Math.max(...pairs.map(p => p.ms));
  return { maxOutputPrice: entry.bid, at: pairs.at(-1).at, pairs: pairs.length,
    worstMs, value: priceScore(model, worstMs) };
}

export function applyToolQualification(snapshot, evidence, now, quotaBook) {
  const { summary, models = {}, failures = {} } = evidence || {};
  return { ...snapshot, qualification: summary || null,
    models: (snapshot.models || []).map(m => {
      const quota = quotaBook?.results?.[m.modelId]?.status ?? m.quota?.status;
      const hadRefusal = m.accountRefused || m.refusalAgedOut;
      const failure = Math.max(failures[m.modelId] ?? -Infinity, m.lastHealthFailureAt ?? -Infinity);
      const blocked = m.saturated || quota === "refused" || quota === "quota" || (hadRefusal && quota !== "ok");
      const measured = snapshot.stale || evidence?.unavailable || blocked
        ? null : toolQualification(m, models[m.modelId], now, failure);
      // New proof supersedes a cached verdict, not a newer production failure.
      // Otherwise an idle lane could never recover without risking user traffic.
      const recovered = measured ? { accountRefused: false, refusalAgedOut: false, cooling: false, stalled: false } : {};
      return { ...m, ...recovered, toolQualification: measured, primaryQualified: Boolean(measured),
        qualificationSource: measured ? "scheduled-tool-canary" : null };
    }) };
}

// Serving may retain a verdict after an inconclusive retry; that can no longer
// authorize tool spending. Require a successful probe at this lane's actual bid.
export function confirmedEnabled(probe, bid, now) {
  return probe?.status === "ok" && probe.bid === bid && probe.attemptedAt == null &&
    Number.isFinite(probe.probedAt) && probe.probedAt <= now && now - probe.probedAt <= ENABLEMENT_FRESH_MS;
}

// A model in all three lanes generates one pair, not three. Buy at the
// tightest fresh lane with both a quote and confirmed enablement; that evidence
// can't qualify it under a tighter caller bid.
export function selectQualificationCandidates(books, previous, now) {
  const cheapestLane = new Map();
  for (const { chain, snapshot, quota } of books) {
    if (!chain.discover || snapshot.stale) continue;
    for (const model of snapshot.models) {
      const id = model.modelId;
      if (id === AUTO_RESERVE_MODEL || !(model.score >= QUALIFICATION_MIN_SCORE) ||
          !Number.isFinite(model.completion) || model.completion < 0 || model.completion > chain.bid ||
          !Number.isFinite(model.prompt) || model.prompt < 0 || model.prompt > MAX_PROMPT_QUOTE ||
          !Number.isFinite(model.effectiveBlended) || model.effectiveBlended < 0) continue;
      if (!confirmedEnabled(quota?.results?.[id], chain.bid, now) || cheapestLane.get(id)?.bid <= chain.bid) continue;
      cheapestLane.set(id, { ...model, bid: chain.bid });
    }
  }
  const candidates = [...cheapestLane.values()].map(m => {
    const entry = previous[m.modelId];
    const matching = entry?.bid === m.bid;
    const pairs = matching ? cleanPairs(entry, now) : [];
    return { ...m, pairs: pairs.length, last: matching ? entry.lastTriedAt : null };
  });
  const oldestFirst = (a, b) => (a.last ?? -1) - (b.last ?? -1) ||
    priceScore(b) - priceScore(a) ||
    a.modelId.localeCompare(b.modelId);
  const maintenance = candidates.filter(m => m.pairs >= QUALIFICATION_PAIRS).sort(oldestFirst);
  const exploration = candidates.filter(m => m.pairs < QUALIFICATION_PAIRS)
    .sort((a, b) => Number(b.pairs > 0) - Number(a.pairs > 0) || oldestFirst(a, b));
  return [maintenance.shift(), exploration.shift(), ...maintenance, ...exploration]
    .filter(Boolean).slice(0, MAX_CANDIDATES);
}

async function claimTick(db, tick) {
  // A persisted claim survives restarts and concurrent isolates (which an
  // in-memory lock cannot). Keep prior evidence visible during the probes.
  return withinDeadline(ROUTING_READ_TIMEOUT_MS, null, () => db.prepare(
    `INSERT INTO auto_chain_snapshot (id, hour, payload) VALUES ('${ROW}', ?1, '{}') ` +
    "ON CONFLICT(id) DO UPDATE SET hour=excluded.hour WHERE excluded.hour > auto_chain_snapshot.hour RETURNING payload"
  ).bind(tick).first());
}

export async function runToolQualification(env, books, now = Date.now(), fetchFn = fetch) {
  if (!qualificationEnabled(env) || !env.ROUTING_DB || !env.INFERHUB_API_KEY) return null;
  const tick = Math.floor(now / QUALIFICATION_PERIOD_MS);
  const claim = await claimTick(env.ROUTING_DB, tick);
  if (!claim) return null;
  const prior = parse(claim);
  const models = Object.assign(Object.create(null), Object.fromEntries(Object.entries(prior.models || {})
    .filter(([, entry]) => now - entry.lastTriedAt < RETAIN_MS)));
  const selected = selectQualificationCandidates(books, models, now);
  const results = [];
  let paused = null;
  for (const { modelId, bid } of selected) {
    const outcomes = [];
    for (const stream of [true, false]) {
      const { verdict, ms } = await probeTool(env, { modelId, bid, stream }, fetchFn);
      outcomes.push({ stream, verdict, ms });
      // Auth/billing errors pause the pass without blaming the model. A 429
      // breaks this tool streak; only the quota sweep classifies seller supply.
      if (verdict === "http_401" || verdict === "http_402") { paused = verdict; break; }
      if (verdict !== "ok") break;
    }
    const old = models[modelId];
    const ok = outcomes.length === 2 && outcomes.every(o => o.verdict === "ok");
    const neutral = paused;
    const matching = old?.bid === bid;
    const pairs = matching ? cleanPairs(old, now) : [];
    // Label the evidence with the scheduled tick start rather than a wall
    // clock that could move backwards; this also treats intervening traffic
    // failures conservatively until the next independent tick.
    models[modelId] = { bid, lastTriedAt: now, pairs: ok
      ? [...pairs, { at: now, ms: Math.max(...outcomes.map(o => o.ms)) }].slice(-QUALIFICATION_PAIRS)
      : neutral ? pairs : [] };
    results.push({ modelId, bid, outcomes, cleanPairs: models[modelId].pairs.length });
    if (paused) break;
  }
  const summary = { at: now, tick, probes: results.reduce((n, m) => n + m.outcomes.length, 0), paused, results };
  await withinDeadline(ROUTING_READ_TIMEOUT_MS, null, () => env.ROUTING_DB.prepare(
    `UPDATE auto_chain_snapshot SET payload=?2 WHERE id='${ROW}' AND hour=?1`
  ).bind(tick, JSON.stringify({ models, summary })).run());
  return summary;
}
