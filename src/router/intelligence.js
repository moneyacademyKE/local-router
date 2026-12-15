/** Intelligence scores for the value chain, keyed by MODEL FAMILY.
 *
 * A score belongs to a model, not to a seller's path to it: `cx/gpt-6.1-terra`
 * and `oai/gpt-6.1-terra` are one model at two vendors. A feed id and a board
 * entry are therefore both reduced to a family key — the model's own name,
 * normalised — and joined by EXACT match on that key. Never a fuzzy match: a
 * wrong score is a lie about intelligence, while a missing one only leaves a
 * model out, and the chain's diagnostics count it.
 *
 * The scale is always the Artificial Analysis Intelligence Index. A model on
 * that board keeps its own number. A model absent from it can still be ranked
 * when a supporting board names the same family: that board's score becomes a
 * percentile, the intelligence index's own distribution turns the percentile
 * back into an index point, and the points are weighted. The weights are the
 * rank agreement each board showed against the index on 2026-11-29. A model
 * on no board still has no score. Nothing is borrowed from a near name.
 *
 * Two stores, in this order:
 *   live     — the boards on models.fru.dev (no key). Read at most twice a day
 *              into one D1 row and served stale when the site is down.
 *   recorded — the index scores this repo recorded on 2026-11-10/11, for a
 *              cold start with no row and no board.
 */

import { TABLE } from "./chains.js";
import { untilAborted, withinDeadline } from "./deadline.js";

export const INTELLIGENCE_BOARD_URL = "https://models.fru.dev/api/boards/aa-intelligence";
export const INTELLIGENCE_ROW_ID = "auto-intelligence";
// The index is the scale. Supporting boards only place a family that the index
// itself does not name. Their weights are rank agreement with the index,
// measured on the shared families on 2026-11-29 (Spearman): ECI 0.97, ARC-AGI-2
// 0.95, GPQA 0.86, LMArena WebDev 0.89, LMArena Text 0.65. LiveBench is from
// June and HLE/MultiChallenge share too few families, so neither enters.
export const SUPPORTING_BOARDS = [
  ["https://models.fru.dev/api/boards/epoch-eci", 4],
  ["https://models.fru.dev/api/boards/arc-agi-2", 2],
  ["https://models.fru.dev/api/boards/epoch-gpqa", 2],
  ["https://models.fru.dev/api/boards/lmarena-webdev", 1],
  ["https://models.fru.dev/api/boards/lmarena-text", 1]
];
// The board is captured once a day (04:30 UTC); reading it twice a day finds
// each capture without hammering a free endpoint.
export const INTELLIGENCE_PERIOD_MS = 12 * 60 * 60 * 1000;

// Artificial Analysis Intelligence Index, the snapshot of 2026-11-10/11 the
// auto chain ranked by until the owner declared its sequence (2026-11-21) —
// and again since both chains became discovered (2026-11-27). Kept as
// the vendor ids they were recorded under; the family keys are derived below
// by the same normaliser every other score goes through.
const RECORDED = [
  ["ag/gemini-4-carbon", 60],
  ["cx/gpt-6-astra", 57],
  ["oai/gpt-6.1-sol", 55],
  ["cx/gpt-6.1-terra", 51],
  ["oai/gpt-6.1-terra", 51],
  ["ali/kimi-k3.1-pro", 46],
  ["grok/grok-4.7", 35.5],
  ["ali/glm-5.3", 32],
  // Score 28 on the live AA board on 2026-12-15; keep the named reserve on cold start.
  ["oai/gpt-6-luna", 28]
];

// A maker name some sellers write INSIDE the model segment (`mv/zai-glm-5-3`),
// where the usual form is a path segment of its own (`zai/glm-5.3`). Exact
// tokens only — a general "drop the first word" rule would let one model
// borrow another's score.
const MAKER_PREFIXES = ["zai", "z-ai"];

function normalise(name) {
  return String(name).toLowerCase().trim()
    .replace(/[ _-]\d{4}$/, "") // dated build suffix: -1017, " 0813"
    .replace(/(\d)p(\d)/g, "$1$2") // glm-5p3 is glm-5.3
    .replace(/[^a-z0-9]/g, "");
}

/** Every family key a feed id may be known by, most specific first. */
export function familyKeys(feedId) {
  const parts = String(feedId).toLowerCase().trim().split("/").filter(Boolean);
  const name = parts[parts.length - 1] || "";
  const keys = [normalise(name)];
  for (const maker of MAKER_PREFIXES) {
    if (name.startsWith(`${maker}-`)) keys.push(normalise(name.slice(maker.length + 1)));
  }
  return keys.filter(Boolean);
}

function indexScores(entries) {
  const index = TABLE({});
  for (const [name, score] of entries) {
    // A score with no name behind it has no family: it is dropped rather
    // than filed under the key "undefined".
    if (typeof name !== "string" || !name.trim() || !Number.isFinite(score)) continue;
    const key = familyKeys(name)[0];
    if (key && index[key] === undefined) index[key] = score;
  }
  return index;
}

/** One board's scores as percentiles in [0, 1]. Ties share the middle of
 * their run, so two models with one score do not invent an order. */
function percentiles(index) {
  const values = Object.values(index).sort((a, b) => a - b);
  const out = TABLE({});
  const n = values.length;
  for (const [key, score] of Object.entries(index)) {
    let lo = 0;
    while (values[lo] < score) lo += 1;
    let hi = lo;
    while (hi + 1 < n && values[hi + 1] === score) hi += 1;
    out[key] = n === 1 ? 1 : (lo + hi) / 2 / (n - 1);
  }
  return out;
}

/** The index point at one percentile of the index's own scores. */
function indexAtPercentile(sorted, percentile) {
  if (!sorted.length) return null;
  const x = Math.min(1, Math.max(0, percentile)) * (sorted.length - 1);
  const lo = Math.floor(x);
  const hi = Math.ceil(x);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - x) + sorted[hi] * (x - lo);
}

export const RECORDED_INTELLIGENCE = indexScores(RECORDED);

/** The recorded rows as written — vendor ids with their scores. The version
 * prior (./version-prior.js) parses a series and version out of these names,
 * and a normalised family key cannot be un-normalised back into one. */
export const RECORDED_MODELS = RECORDED;

/** Validates one board payload into a family lookup. A number is only ever
 * read from `score`; a malformed or empty board is `null`. */
export function boardIndex(payload) {
  const ranking = payload?.ranking;
  if (!Array.isArray(ranking) || !ranking.length) return null;
  const scored = ranking.filter(r => Number.isFinite(r?.score));
  const index = indexScores(scored.flatMap(r => [[r.model, r.score], [r.name, r.score]]));
  return Object.keys(index).length ? { scored, index } : null;
}

/** The intelligence board stays the scale. Supporting boards only place a
 * family the index does not name, and a board that did not parse is omitted. */
export function intelligenceFromBoards(indexPayload, supporting = []) {
  const primary = boardIndex(indexPayload);
  if (!primary) return null;
  const support = [];
  for (const item of supporting) {
    const parsed = boardIndex(item?.payload);
    const weight = Number(item?.weight);
    if (!parsed || !(weight > 0)) continue;
    support.push({
      url: item.url, weight, models: parsed.scored.length, percentiles: percentiles(parsed.index)
    });
  }
  return {
    source: INTELLIGENCE_BOARD_URL,
    publishedOn: indexPayload.board?.publishedOn ?? null,
    capturedAt: indexPayload.board?.capturedAt ?? null,
    models: primary.scored.length,
    verified: primary.scored.filter(r => r?.verified === true).length,
    // The raw rows, kept for the version prior's series parsing: an anchor is
    // a NAME with a score, and a normalised key cannot be turned back into one.
    scored: primary.scored,
    index: primary.index,
    sorted: Object.values(primary.index).sort((a, b) => a - b),
    support
  };
}

/** Back-compat for a caller holding only the intelligence board. */
export function intelligenceFromBoard(payload) {
  return intelligenceFromBoards(payload, []);
}

function rounded(score) {
  return Math.round(score * 10) / 10;
}

function supportingScore(keys, board) {
  if (!board?.sorted?.length || !board.support?.length) return null;
  let total = 0;
  let weight = 0;
  const sources = [];
  for (const item of board.support) {
    const key = keys.find(candidate => item.percentiles[candidate] !== undefined);
    if (!key) continue;
    const mapped = indexAtPercentile(board.sorted, item.percentiles[key]);
    if (!Number.isFinite(mapped)) continue;
    total += item.weight * mapped;
    weight += item.weight;
    sources.push(item.url);
  }
  if (!weight) return null;
  return { score: rounded(total / weight), source: "blended", sources, weight };
}

/** The score of one feed entry. The intelligence index wins outright. A family
 * the index does not name takes the weighted supporting boards. The recorded
 * scores are only the cold start. Behind all three, a version prior
 * (./version-prior.js, owner directive 2026-11-29) can place a family a scored
 * predecessor already ranks: a declared policy, marked `version-prior` with
 * its anchor named, never a measurement. `null` when none of them knows the
 * family — a missing score stays a gap rather than a guess. */
export function intelligenceFor(feedId, { board = null, recorded = RECORDED_INTELLIGENCE, priors = null } = {}) {
  const keys = familyKeys(feedId);
  for (const key of keys) {
    if (board?.index && board.index[key] !== undefined) return { score: board.index[key], source: "board" };
  }
  const blended = supportingScore(keys, board);
  if (blended) return blended;
  for (const key of keys) {
    if (recorded[key] !== undefined) return { score: recorded[key], source: "recorded" };
  }
  for (const key of keys) {
    const prior = priors?.[key];
    if (prior !== undefined) return { score: prior.score, source: "version-prior", anchor: prior.anchor };
  }
  return null;
}

/** What a report may say about where a chain's intelligence came from. The
 * lookup itself never leaves the worker. */
export function intelligenceProvenance(board) {
  if (!board) return { source: "recorded", recordedOn: "2026-11-10/11", stale: false, support: [] };
  return { source: board.source, publishedOn: board.publishedOn, capturedAt: board.capturedAt,
    models: board.models, verified: board.verified, stale: Boolean(board.stale),
    support: (board.support || []).map(item => ({ url: item.url, weight: item.weight, models: item.models })) };
}

/** A stored row is either the intelligence board alone (rows written before the
 * blend) or `{ index, support }`. Both parse. A shape that is neither is no
 * board. */
export function intelligenceFromStored(payload) {
  if (Array.isArray(payload?.ranking)) return intelligenceFromBoard(payload);
  if (payload?.index) return intelligenceFromBoards(payload.index, payload.support || []);
  return null;
}

async function readBoard(fetchFn, url, signal) {
  return withinDeadline(8000, signal, async child => {
    const response = await fetchFn(url, { headers: { Accept: "application/json" }, signal: child });
    child.throwIfAborted();
    if (!response.ok) throw new Error(`Board refresh failed (${response.status})`);
    return JSON.parse(await response.text());
  });
}

/** The index is required. Each supporting board is optional: one dead source
 * drops out of the blend instead of emptying the chain. */
async function freshIntelligence(fetchFn, signal) {
  const index = await readBoard(fetchFn, INTELLIGENCE_BOARD_URL, signal);
  const support = [];
  for (const [url, weight] of SUPPORTING_BOARDS) {
    try {
      support.push({ url, weight, payload: await readBoard(fetchFn, url, signal) });
    } catch { if (signal?.aborted) break; /* omit this supporting source */ }
  }
  const parsed = intelligenceFromBoards(index, support);
  if (!parsed) throw new Error("Intelligence board is empty or malformed");
  return { parsed, stored: JSON.stringify({ index, support }) };
}

/** The current intelligence board: this period's D1 row, else a fresh read
 * that replaces it. A failed index read serves the last board read (`stale`),
 * and with no board at all returns `null` — the caller then ranks by the
 * recorded scores, so a third-party outage can empty nobody's chain. */
export async function loadIntelligence(env, fetchFn = fetch, now = Date.now(), signal) {
  const db = env?.ROUTING_DB;
  const period = Math.floor(now / INTELLIGENCE_PERIOD_MS);
  let cached = null;
  if (db) {
    try {
      const row = await untilAborted(signal, () => db.prepare(
        `SELECT hour, payload FROM auto_chain_snapshot WHERE id = '${INTELLIGENCE_ROW_ID}'`
      ).bind().first());
      cached = intelligenceFromStored(JSON.parse(row?.payload));
      if (cached && Number(row.hour) === period) return cached;
    } catch { /* an unreadable row is a cold start, never an error */ }
  }
  try {
    const fresh = await freshIntelligence(fetchFn, signal);
    if (db && !signal?.aborted) {
      try {
        await untilAborted(signal, () => db.prepare(
          `INSERT INTO auto_chain_snapshot (id, hour, payload) VALUES ('${INTELLIGENCE_ROW_ID}', ?1, ?2) ` +
          "ON CONFLICT(id) DO UPDATE SET hour=excluded.hour, payload=excluded.payload " +
          "WHERE excluded.hour > auto_chain_snapshot.hour"
        ).bind(period, fresh.stored).run());
      } catch { /* best-effort: the next rebuild simply reads again */ }
    }
    return fresh.parsed;
  } catch {
    return cached ? { ...cached, stale: true } : null;
  }
}
