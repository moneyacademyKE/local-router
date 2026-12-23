/** Market snapshots for the market chains (./chains.js says which models, at
 * what bid, in whose order), rebuilt hourly and on a 30-minute heartbeat
 * (owner rule 2026-11-11). One mechanism serves every chain: a declared chain
 * is annotated by measured health and never reordered; a value chain is
 * re-sorted by it.
 * Availability is a price weight (owner rule 2026-11-11): a model's real price
 * is what several sellers can sustain inside the output bid, not what one lone
 * ask advertises. A book with a single in-cap seller is admitted but flagged
 * thinBook (2026-11-18) — depth orders the chain, it does not ban supply. */

import { loadHealth, applyValueRanking } from "./health.js";
import { AUTO_MODEL, AUTO_RESERVE_MODEL, MARKET_CHAINS, chainParameters } from "./chains.js";
import { chainDiagnostics } from "./chain-report.js";
import { familyKeys, intelligenceFor, intelligenceProvenance, loadIntelligence } from "./intelligence.js";
import { versionPriors } from "./version-prior.js";
import { untilAborted, withinDeadline } from "./deadline.js";
import { accountEnabledFromCatalog, readAccountCatalog, readMarketModels, CATALOG_TIMEOUT_MS, ROUTING_READ_TIMEOUT_MS } from "./market-feed.js";
import { loadCanaryEvidence, loadSnapshotRow, readSnapshot } from "./snapshot-store.js";
import { applyToolQualification, qualificationEnabled, readQualification, runToolQualification } from "./qualification.js";
import { loadProbeTraffic, quotaProbePriority, quotaProbeOrder } from "./probe-priority.js";

// chainDiagnostics lives in chain-report.js now (P9 pushed auto.js past the
// ceiling); re-exported so the module's public surface is unchanged.
export { chainDiagnostics };

export const AUTO_HOUR_MS = 60 * 60 * 1000;
// Heartbeat cadence (owner directive 2026-11-11): measured availability and
// the scheduled refresh run every 30 minutes, without changing hourly D1 keys.
export const AUTO_HEARTBEAT_MS = 30 * 60 * 1000;
export const AUTO_MAX_HEARTBEAT_MS = 35 * 60 * 1000;
export { QUOTA_PROBE_CAP, quotaProbeOrder } from "./probe-priority.js";

// Cache economics (owner rule 2026-11-11; measured live on the marketplace:
// a repeated long prefix cached nearly all input at 0.10x the fresh ask).
// CACHE_TOKEN_COST is that measured ratio. CACHE_HIT_RATE is the assumed
// share of a conversation's input tokens served from cache: node-local
// cache plus hourly book refreshes keep real traffic well below the 99.8%
// immediate-repeat ceiling, so the assumption is deliberately conservative.
// Both surface in /v1/auto; measured D1 rates replace them when usage rows
// start recording cached_tokens.
export const CACHE_HIT_RATE = 0.5;
export const CACHE_TOKEN_COST = 0.1;

/** How long one snapshot of a chain is served before the live feed is read
 * again. An hour for a declared chain (owner rule 2026-11-11); a chain that
 * discovers its members names its own shorter period, because its membership
 * follows the market. The D1 `hour` column holds this period's index for
 * every chain row, which is what keeps an older snapshot from overwriting a
 * newer one. */
export function snapshotPeriodMs(chain) {
  return chain.ttlMs || AUTO_HOUR_MS;
}

function periodOf(chain, now) {
  return Math.floor(now / snapshotPeriodMs(chain));
}

/** Whether one snapshot model may serve in this chain. A declared chain
 * names its members. A discovered chain admits exactly what its parameters
 * admit: a model that carries a known intelligence score and whose family the
 * owner has not excluded. One predicate for every place that asks — the
 * build, the rank, and the serve of a persisted row, which must not be able to
 * smuggle in a model the parameters no longer admit. */
export function isChainMember(chain, model) {
  if (!chain.discover) return chain.members.some(m => m.id === model?.modelId);
  if (!Number.isFinite(model?.score)) return false;
  return !familyKeys(model.modelId).some(key => chain.exclude.includes(key));
}

// Order only by a confirmed account state; leave rank stable inside each group.
function orderEnabledFirst(models, compare = () => 0) {
  const rank = model => model.accountEnabled === true ? 0 : model.accountEnabled === false ? 2 : 1;
  return [...models].sort((a, b) => rank(a) - rank(b) || compare(a, b));
}

// Use the same order for inspection and serving, after the effective bid and
// circuit state are known. A reserve must be reachable inside the retry budget.
export function orderAutoCandidates(models, chain, bid = chain.bid, circuitOpen = () => false, toolPolicy = false) {
  const pool = models.filter(m => isChainMember(chain, m) &&
    (bid === null || (Number.isFinite(m.completion) && m.completion >= 0 && m.completion <= bid)));
  const ranked = orderEnabledFirst(pool, (a, b) => Number(circuitOpen(a)) - Number(circuitOpen(b)));
  if (!chain.discover) return ranked;
  const available = m => !circuitOpen(m) && !m.saturated && !m.accountRefused &&
    !m.refusalAgedOut && !m.cooling && !m.stalled && m.quota?.status !== "refused" && m.quota?.status !== "quota";
  const reserve = ranked.find(m => m.modelId === AUTO_RESERVE_MODEL && available(m) && m.valueTier !== "disproven");
  const usable = ranked.filter(available);
  // Seller quota is a demotion, never a ban; only account-level 403s leave a
  // chain that has another usable member (owner rules 2026-11-11/12-13).
  const candidates = usable.length
    ? [...usable, ...ranked.filter(m => !available(m) && !m.accountRefused && m.quota?.status !== "refused")]
    : ranked; // all unavailable: keep the recovery path
  if (!toolPolicy && !reserve) return orderEnabledFirst(candidates);
  const eligible = candidates.filter(m => m.modelId !== AUTO_RESERVE_MODEL && available(m) &&
    (toolPolicy ? m.toolQualification && (bid ?? chain.bid) >= m.toolQualification.maxOutputPrice : m.primaryQualified));
  const lead = toolPolicy
    ? orderEnabledFirst(eligible, (a, b) => b.toolQualification.value - a.toolQualification.value)[0]
    : eligible[0];
  return orderEnabledFirst([...[lead, reserve].filter(Boolean), ...candidates.filter(m => m !== lead && m !== reserve)]);
}

/** Drops everything a persisted row names that the chain no longer admits: a
 * snapshot written before a chain change serves only current members. */
export function filterAutoSnapshotModels(snapshot, chain = MARKET_CHAINS[AUTO_MODEL]) {
  if (!snapshot || typeof snapshot !== "object") return { models: [] };
  const models = Array.isArray(snapshot.models)
    ? snapshot.models.filter(model => isChainMember(chain, model))
    : [];
  return { ...snapshot, models };
}

function minAsk(values, fallback) {
  const source = Array.isArray(values) && values.length ? values : [fallback];
  const valid = source.filter(v => v !== null && v !== undefined && v !== "")
    .map(Number).filter(v => Number.isFinite(v) && v >= 0);
  return valid.length ? Math.min(...valid) : null;
}

/** Sorted completion asks for one model: its seller ladder. A bare min_ask_out
 * (no ladder) is one seller at one price — a ladder of length one. */
function askLadder(pricing) {
  const source = Array.isArray(pricing?.asks_out) && pricing.asks_out.length
    ? pricing.asks_out
    : [pricing?.min_ask_out];
  return source.filter(v => v !== null && v !== undefined && v !== "")
    .map(Number).filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
}

/** The models a chain may serve, as the chain itself defines them, plus the
 * feed ids it could not score. A declared chain names its members. A
 * discovered chain takes every text-output model the feed quotes that carries
 * an intelligence score; the price gate is then the same code for both, so an
 * unscored model is never a candidate and an over-cap one is still named. */
function chainCandidates(chain, entries, board) {
  if (!chain.discover) return { candidates: chain.members, unscored: new Set() };
  const candidates = [];
  const unscored = new Set();
  // Version priors (owner directive 2026-11-29): an unscored family can still
  // rank when a scored predecessor exists in the same series. Built once per
  // snapshot from the same universe the loop below ranks.
  const priors = versionPriors(entries.map(e => e?.id).filter(Boolean), { board });
  for (const entry of entries) {
    // The feed also lists canonical ids with no book of their own. Nothing
    // can be bought from an entry without pricing, and a model whose output
    // is an image cannot answer a chat completion.
    if (!entry?.id || !entry.pricing) continue;
    if (entry.output_modality && entry.output_modality !== "text") continue;
    const found = intelligenceFor(entry.id, { board, priors });
    // An owner exclusion is final: neither a candidate nor a gap in the record.
    if (found && !isChainMember(chain, { modelId: entry.id, score: found.score })) continue;
    candidates.push(found
      ? { id: entry.id, score: found.score, scoreSource: found.source,
          ...(found.anchor ? { anchor: found.anchor } : {}) }
      : { id: entry.id });
    if (!found) unscored.add(entry.id);
  }
  return { candidates, unscored };
}

export function buildAutoSnapshot(feed, now = Date.now(), chain = MARKET_CHAINS[AUTO_MODEL], board = null, accountEnabled = null) {
  if (!Array.isArray(feed?.data)) throw new Error("Invalid live market response");
  const entries = new Map(feed.data.map(m => [m.id, m]));
  const { candidates, unscored } = chainCandidates(chain, feed.data, board);
  const models = [];
  const excluded = [];
  const unscoredUnderBid = [];
  for (const { id, score, scoreSource, anchor } of candidates) {
    const entry = entries.get(id);
    const pricing = entry?.pricing;
    const prompt = minAsk(pricing?.asks_in, pricing?.min_ask_in);
    const asks = askLadder(pricing);
    // A model with no intelligence score is not an exclusion: nothing about
    // its book disqualified it. It is counted, cheapest first, under
    // `unscored`, because the only thing keeping it out is a missing number.
    if (unscored.has(id)) {
      if (asks.length && asks[0] <= chain.bid) unscoredUnderBid.push({ modelId: id, ask: asks[0] });
      continue;
    }
    if (!pricing) { excluded.push({ modelId: id, reason: "not_in_feed" }); continue; }
    if (prompt === null || !asks.length) { excluded.push({ modelId: id, reason: "unpriced" }); continue; }
    // In-cap sellers = providers offering output inside the bid: the low price
    // tier this chain can actually buy from. Depth there is the stability weight.
    const inCap = asks.filter(v => v <= chain.bid);
    if (!inCap.length) { excluded.push({ modelId: id, reason: "over_cap", ask: asks[0] }); continue; }
    // A one-seller book is NOT excluded (2026-11-18). The router buys from that
    // seller at a price inside the bid, so the model is genuinely purchasable;
    // excluding it deletes real supply on the strength of a belief ("the lone
    // ask will vanish") that the attempt ledger can measure instead. It is
    // admitted flagged thinBook and ranked in the `thin` tier: behind members
    // whose book is deep, ahead of nothing that answers. A thin book that stops
    // answering demotes itself after HEALTH_MIN_ATTEMPTS, which is measurement.
    const thinBook = inCap.length === 1;
    // Cache-adjusted pricing: a cache-capable model's returning conversation
    // buys the cached share of its input at the cache-read rate instead of
    // the fresh ask. The price tie-break uses the router's own 25/75
    // input/output blend (calculateBlendedPrice's mix), so the ranking's
    // price opinion finally includes what input costs — cache-aware.
    const supportsCache = Boolean(entry?.supports_cache);
    const effectiveInput = supportsCache
      ? Number((prompt * (1 - CACHE_HIT_RATE * (1 - CACHE_TOKEN_COST))).toFixed(6))
      : prompt;
    const depthPrice = inCap[inCap.length - 1];
    const effectiveBlended = Number(((0.25 * effectiveInput) + (0.75 * depthPrice)).toFixed(6));
    models.push({ modelId: id, ...(Number.isFinite(score) ? { score } : {}),
      ...(scoreSource ? { scoreSource } : {}), ...(anchor ? { anchor } : {}),
      ...(typeof accountEnabled?.[id] === "boolean" ? { accountEnabled: accountEnabled[id] } : {}),
      prompt, completion: asks[0],
      askCount: asks.length, inCapDepth: inCap.length, depthPrice, thinBook,
      supportsCache, effectiveInput, effectiveBlended });
  }
  // A declared chain's order IS its served order — no build-time sort, no
  // score-led reshuffle (applyValueRanking is told not to reorder, see
  // withValueOrder, so a cold D1 and a warm one agree on the sequence the
  // owner asked for). A value chain keeps a deterministic capability-led build
  // order — score, then depth, then blended price — as the sequence health
  // re-sorts, so a cold D1 still serves a sensible chain.
  if (chain.order === "value") {
    models.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) ||
      b.inCapDepth - a.inCapDepth || a.effectiveBlended - b.effectiveBlended ||
      a.modelId.localeCompare(b.modelId));
  }
  const periodMs = snapshotPeriodMs(chain);
  const period = Math.floor(now / periodMs);
  unscoredUnderBid.sort((a, b) => a.ask - b.ask || a.modelId.localeCompare(b.modelId));
  return { hour: Math.floor(now / AUTO_HOUR_MS), refreshedAt: now, periodMs,
    nextRefreshAt: (period + 1) * periodMs, model: chain.model, bid: chain.bid,
    cache: { hitRate: CACHE_HIT_RATE, tokenCost: CACHE_TOKEN_COST,
      measured: "2026-11-11 live double-probe: 5265/5276 prefix tokens cached, cache-read billed at 0.10x fresh input ask" },
    models, excluded,
    // Quoted inside the bid but with no published intelligence score: the
    // chain cannot rank them, so it says who they are instead of losing them.
    ...(chain.discover ? { intelligence: intelligenceProvenance(board),
      unscored: unscoredUnderBid.map(u => u.modelId) } : {}) };
}

/** Seller-quota health (owner rule 2026-11-11): the feed publishes no quota
 * data — pricing carries only asks — so availability is MEASURED: a tiny
 * probe per member classifies the live answer. A member whose OWN sellers are
 * out of quota (429 over a dry book) demotes below every available member:
 * availability gates the head slot; it is not a score tie-break.
 *
 * A 403 is a different verdict and gets a different treatment (2026-12-13):
 * `model_disabled in your preferences` is the account saying it does not
 * enable this model, so the member LEAVES the chain rather than waiting at the
 * back of it — the owner's rule is that the chains filter to the models this
 * account has enabled, and measured live 16 of the auto chain's first 20
 * members answer 403, a dead tail eight times the size of the live one.
 * Demoting them instead (the old rule) reordered a chain in which everything
 * was dead; dropping them is what the probe was for.
 *
 * A chain is still never emptied: if every member is refused, the refusal is
 * about the ACCOUNT (a bad key answers 403 everywhere), and serving the order
 * with the refusal named beats serving nothing. Absent, malformed, or stale
 * quota data is a no-op, never a demotion. */
export function applyQuotaHealth(snapshot, quota) {
  const results = quota?.results;
  if (!results || typeof results !== "object" || Array.isArray(results)) return snapshot;
  const statusOf = (m) => results[m.modelId]?.status;
  const decorate = (m) => {
    const r = results[m.modelId];
    return r ? { ...m, quota: r } : m;
  };
  const models = snapshot.models || [];
  const live = models.filter(m => statusOf(m) !== "refused");
  const kept = live.length ? live : models;
  const demoted = kept.filter(m => statusOf(m) === "quota").map(m => ({ ...decorate(m), saturated: true }));
  const healthy = kept.filter(m => statusOf(m) !== "quota").map(decorate);
  return { ...snapshot, models: [...healthy, ...demoted] };
}

const QUOTA_SELLERS = /([\d,]+)\s+of\s+([\d,]+)\s+sellers/i;

/**
 * How empty a model's seller book must be before a 429 counts as ITS verdict.
 *
 * 0.95 keeps a genuinely dry book (the live fixture: 2,215 of 2,221 out) while
 * ignoring network-wide pressure (the live 2026-12-10 case: 23,992 of 30,654,
 * 78%, which demoted the chain's busiest model for two hours).
 */
export const QUOTA_EXHAUSTED_FRACTION = 0.95;

/**
 * Classify one quota probe.
 *
 * A 429 is only a verdict about THIS member when its own seller book is empty.
 * The gateway also answers 429 for network-wide capacity pressure — the live
 * evidence on 2026-12-10 was `capacity_saturated: 23,992 of 30,654 sellers out`,
 * 78% of the whole network — and demoting a model for that is demoting it for
 * the weather (audit P5). The executor already refuses to treat 429 as
 * model-scoped; this is the same rule on the measurement side, so the two
 * components finally agree about the same status code.
 *
 * Demoting (status "quota") therefore requires evidence that this model's book
 * is effectively empty — at least QUOTA_EXHAUSTED_FRACTION of its sellers out.
 * Partial pressure and unparseable bodies are informational ("capacity"), and
 * "absent, malformed, or stale quota data is a no-op, never a demotion" still
 * holds.
 */
export function classifyQuotaProbe(status, message) {
  if (status === 200) return { status: "ok" };
  if (status === 429) {
    const match = QUOTA_SELLERS.exec(message || "");
    if (!match) return { status: "capacity", detail: "unparsed_429" };
    const num = (s) => Number(s.replace(/,/g, ""));
    const sellersOut = num(match[1]);
    const sellersTotal = num(match[2]);
    const exhausted = sellersTotal > 0 && (sellersOut / sellersTotal) >= QUOTA_EXHAUSTED_FRACTION;
    return { status: exhausted ? "quota" : "capacity",
      sellersOut, sellersTotal, ...(exhausted ? {} : { detail: "partial_capacity" }) };
  }
  if (status === 403) return { status: "refused" };
  return { status: "unknown" };
}

/** The quota book already recorded for a chain, or null. A read failure is a
 * soft miss for serving, but a heartbeat must not overwrite an unread book. */
async function readQuotaPayload(db, rowId, signal) {
  if (!db) return null;
  const row = await withinDeadline(ROUTING_READ_TIMEOUT_MS, signal, () => readSnapshot(db, rowId));
  if (!row?.payload) return null;
  try { return { ...JSON.parse(row.payload), hour: Number(row.hour) }; }
  catch { return null; } // Invalid persisted JSON has no verdicts to preserve.
}

/** Measures seller quota: one tiny completion (max_tokens 8) per member,
 * fired every 30 minutes by the scheduled handler. 200 = ok, 403 = refused,
 * 429 = capacity pressure (demotes only when THIS model's sellers are all out),
 * anything else = unknown — a network flake never demotes. Probes carry the
 * output bid header so measurement can never overspend. Persists best-effort to
 * the chain's quota row, CUMULATIVELY: each beat adds its verdicts to the ones
 * already on record and drops members that have left the chain, so the payload
 * is a book of the whole chain rather than one window of its head. The returned
 * payload is the truth either way. */
export async function probeQuotaHealth(env, members, fetchFn = fetch, now = Date.now(), chain = MARKET_CHAINS[AUTO_MODEL], recentTraffic) {
  const baseUrl = env?.INFERHUB_BASE_URL || "https://api.inferhub.dev/v1";
  const prior = await readQuotaPayload(env?.ROUTING_DB, chain.quotaRowId);
  const priority = quotaProbePriority(members, recentTraffic, freshQuota(prior, now)?.results, chain.bid, now);
  const results = {};
  const probed = quotaProbeOrder(members, prior?.results, priority);
  for (const member of probed) {
    const started = Date.now();
    let status, message;
    try {
      await withinDeadline(20000, null, async signal => {
        const response = await fetchFn(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json",
            Authorization: `Bearer ${env?.INFERHUB_API_KEY}`,
            "x-max-output-price": String(chain.bid) },
          body: JSON.stringify({ model: member.modelId, max_tokens: 8, stream: false,
            messages: [{ role: "user", content: "Reply with OK" }] }), signal
        });
        signal.throwIfAborted();
        status = response.status;
        if (status === 429) message = (await response.json())?.error?.message;
        else void response.body?.cancel().catch(() => {});
      });
    } catch { /* Missing diagnostics do not erase a status already received. */ }
    const outcome = classifyQuotaProbe(status, message);
    const known = prior?.results?.[member.modelId];
    // A failed transport measurement is not proof of recovery. Keep its last
    // verdict age, but move the probe to the back of the rotation.
    results[member.modelId] = outcome.status === "unknown" && known?.status && known.status !== "unknown"
      ? { ...known, attemptedAt: now }
      : { ...outcome, bid: chain.bid, ms: Date.now() - started, probedAt: now };
  }
  const hour = Math.floor(now / AUTO_HOUR_MS);
  // Cumulative book: this beat's verdicts land on top of the recorded ones, and
  // a member that left the chain leaves with them. Without the carry-over the
  // rotation above would measure the tail and then forget it on the next beat,
  // and the chain would still serve nine unknowns.
  const current = new Set(members.map(m => m.modelId));
  const carried = Object.entries(prior?.results || {}).filter(([modelId]) => current.has(modelId));
  const payload = { hour, probedAt: now, priority, results: { ...Object.fromEntries(carried), ...results } };
  try {
    if (env?.ROUTING_DB) await withinDeadline(ROUTING_READ_TIMEOUT_MS, null, () => env.ROUTING_DB.prepare(
      `INSERT INTO auto_chain_snapshot (id, hour, payload) VALUES ('${chain.quotaRowId}', ?1, ?2) ` +
      "ON CONFLICT(id) DO UPDATE SET hour=excluded.hour, payload=excluded.payload"
    ).bind(hour, JSON.stringify(payload)).run());
    // No freshness guard on the quota row: the heartbeat writer is single and
    // sequential (scheduled handler only), so the newest probe battery is by
    // construction the freshest evidence. A same-hour guard would discard
    // every minute-32 fire (30-minute heartbeat, hourly row keys).
  } catch { console.error(`heartbeat: ${chain.model} quota write failed`); }
  return payload;
}

/** Refresh and measure each book in isolation, then qualify across lanes. */
export async function runHeartbeat(env, now = Date.now(), fetchFn = fetch) {
  const traffic = await loadProbeTraffic(env?.ROUTING_DB, now);
  const books = [];
  for (const chain of Object.values(MARKET_CHAINS)) {
    try {
      const snapshot = await getMarketSnapshot(env, fetchFn, now, chain, {});
      const ranked = await withValueOrder(snapshot, env.ROUTING_DB, now, chain, undefined, null, true);
      const quota = await probeQuotaHealth(env, ranked.models, fetchFn, now, chain, traffic.get(chain.model));
      books.push({ chain, snapshot, quota: freshQuota(quota, now) });
    } catch { console.error(`heartbeat: ${chain.model} skipped (market or quota unavailable)`); }
  }
  try { await runToolQualification(env, books, now, fetchFn); }
  catch { console.error("heartbeat: tool qualification failed"); }
}

// Probe the eligible book, not the served view. Otherwise a refusal removes
// the very member that needs another measurement to prove it has recovered.
async function getMarketSnapshot(env, fetchFn, now, chain, options) {
  if (!env?.ROUTING_DB || !env?.INFERHUB_API_KEY) throw new Error("Auto chain needs D1 and a live market key");
  const period = periodOf(chain, now);
  const baseUrl = env.INFERHUB_BASE_URL || "https://api.inferhub.dev/v1";
  const row = await loadSnapshotRow(env.ROUTING_DB, chain.rowId, period, async signal => {
    const { intelligenceTimeoutMs = 1500 } = options;
    // Side feeds must time out before the book does: leave time to persist it.
    const optionalBudgetMs = (options.timeoutMs ?? CATALOG_TIMEOUT_MS) / 2;
    const [models, board, accountEnabled] = await Promise.all([
      readMarketModels(fetchFn, baseUrl, env.INFERHUB_API_KEY, signal),
      chain.discover ? withinDeadline(Math.min(intelligenceTimeoutMs, optionalBudgetMs), signal,
        child => loadIntelligence(env, fetchFn, now, child)).catch(() => null) : null,
      chain.discover && env.INFERHUB_CATALOG_URL
        ? withinDeadline(optionalBudgetMs, signal,
          child => readAccountCatalog(fetchFn, env.INFERHUB_CATALOG_URL, env.INFERHUB_API_KEY, child)
            .then(accountEnabledFromCatalog)).catch(() => null)
        : null
    ]);
    return buildAutoSnapshot(models, now, chain, board, accountEnabled);
  }, options);
  return { ...filterAutoSnapshotModels(JSON.parse(row.payload), chain), stale: Number(row.hour) < period };
}

function freshQuota(quota, now) {
  if (!quota?.results || quota.hour < Math.floor(now / AUTO_HOUR_MS) - 1) return null;
  const measured = ([, member]) => {
    // Legacy entries lack a member timestamp. Use the row's timestamp or keep
    // the original hour-bucket gate for older fixtures/rows without either.
    const at = member?.probedAt ?? quota.probedAt;
    return !Number.isFinite(at) || (at <= now && now - at <= AUTO_HOUR_MS);
  };
  return { results: Object.fromEntries(Object.entries(quota.results).filter(measured)) };
}

/** Annotates the chain with measured health: reliability, speed, value tier,
 * attempt counts, cooldown. A declared chain is NOT reordered — the owner
 * declared the sequence (2026-11-21), so a model that has been slower or less
 * reliable still sits where the owner put it and says so in its own fields. A
 * value chain IS reordered: intelligence per dollar is a measurement, so the
 * measured order is the served order. A D1 read failure degrades to the
 * build order, never to a dead chain. Live failure still outranks the order
 * downstream: pareto.js pushes a circuit-tripped member to the back. */
async function withValueOrder(snapshot, db, now, chain, signal, canaryEvidence = null, includeRefused = false) {
  try {
    const [health, canaries] = await Promise.all([
      withinDeadline(ROUTING_READ_TIMEOUT_MS, signal, () => loadHealth(db, now)), canaryEvidence
    ]);
    if (!health) {
      // Visible, not silent (audit P9, 2026-12-10): a D1 read failure used to
      // return the unranked snapshot as if nothing had happened, so the chain
      // quietly stopped ordering by measured health and every downstream
      // report read the build order as the measured one.
      return { ...snapshot, healthDegraded: { reason: "health_unavailable", at: now } };
    }
    return applyValueRanking(snapshot, health, { reorder: chain.order === "value", now, canaries, includeRefused });
  } catch {
    return { ...snapshot, healthDegraded: { reason: "health_unavailable", at: now } };
  }
}

/** Rank the last live book with current health and quota. A stale book
 * retains fallbacks under the bid, but cannot authorize a tool promotion. */
export async function getAutoSnapshot(env, fetchFn = fetch, now = Date.now(), chain = MARKET_CHAINS[AUTO_MODEL], options = {}) {
  const snapshot = await getMarketSnapshot(env, fetchFn, now, chain, options);
  const { signal } = options;
  const db = env.ROUTING_DB;
  const toolPolicy = chain.discover && qualificationEnabled(env);
  const canaries = chain.discover && !toolPolicy ? loadCanaryEvidence(db, signal) : null;
  const [ranked, quota, evidence] = await Promise.all([
    withValueOrder(snapshot, db, now, chain, signal, canaries, toolPolicy),
    readQuotaPayload(db, chain.quotaRowId, signal).catch(() => null),
    toolPolicy ? readQualification(db, now, signal) : null
  ]);
  signal?.throwIfAborted();
  const quotaBook = freshQuota(quota, now);
  const qualified = toolPolicy ? applyToolQualification(ranked, evidence, now, quotaBook) : ranked;
  const usable = qualified.models.filter(m => !m.accountRefused);
  const checked = applyQuotaHealth(usable.length ? { ...qualified, models: usable } : qualified, quotaBook);
  const served = { ...checked, toolPolicy, models: orderAutoCandidates(checked.models, chain, null, undefined, toolPolicy) };
  return { ...served, declared: chain.members ? chain.members.map(m => m.id) : null,
    parameters: chainParameters(chain), diagnostics: chainDiagnostics(served, chain) };
}
