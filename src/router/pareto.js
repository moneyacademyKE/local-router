/**
 * Pareto Multi-Objective Routing Engine & Ordered Budget Cascade with Elastic Escalation
 * Balances price savings, speed (EMA latency / TTFT), capability, KV prefix cache session affinity,
 * and progressive budget ceiling escalation ($0.50 -> any verified spot ask -> zero-downtime fallback).
 */

import { resolveVirtualModel, getModelMetadata, CASCADE_CHAINS, CEILING_EXEMPT_MODELS } from "./catalog.js";
import { getQuotesForModel, calculateSavingsPct } from "./pricing.js";
import { getProviderStats, isCircuitOpen } from "./metrics.js";
import { MARKET_CHAINS } from "./chains.js";
import { isChainMember } from "./auto.js";

export const DEFAULT_WEIGHTS = {
  price: 0.5,
  speed: 0.3,
  quality: 0.2
};

export const ROUTING_POLICIES = {
  balanced: { price: 0.5, speed: 0.3, quality: 0.2 },
  "cost-optimized": { price: 0.8, speed: 0.1, quality: 0.1 },
  "speed-first": { price: 0.1, speed: 0.8, quality: 0.1 },
  "quality-first": { price: 0.1, speed: 0.2, quality: 0.7 },
  "budget-cascade": { price: 0.6, speed: 0.2, quality: 0.2 }
};

const CACHE_AFFINITY_BONUS = 0.25;
// Tier-0 ceiling raised $0.10 -> $0.50 (bk-dba7, data-driven). Ledger evidence:
// 51k rows, escalation rungs 0.20/0.30 NEVER fired (avg_esc=0) — chains degrade
// by model-fallback, not tier-escalation, so mid rungs were dead weight. Market
// evidence: normal-weather min asks are ali/glm-5.3 $0.044 and terra $0.12;
// terra $0.12 (over the old ceiling!), retired models no longer enter the comparison — $0.10 kept eating
// real heads during ordinary blinks. Ranking is cheapest-first, so a higher
// tier-0 changes WHO IS ELIGIBLE, not what anything costs in normal weather.
// Deliberately EXCLUDED: kimi-k3 storm asks ($0.525+) — above kimi's own $0.30
// list price, a bad deal on its own merits, not a budget trade.
export const DEFAULT_BUDGET_LADDER = [0.50, Infinity];

/**
 * Resolves candidates for a specific price ceiling tier.
 */
function evaluateCascadeTier({
  chain,
  priceCache,
  metricsStore,
  ceiling,
  escalationLevel,
  sessionAffinityProvider,
  sessionAffinityModel
}) {
  const candidates = [];

  for (let i = 0; i < chain.length; i++) {
    const modelId = chain[i];
    const isPrimary = (i === 0);
    const meta = getModelMetadata(modelId);
    const quotes = getQuotesForModel(priceCache, modelId);

    for (const quote of quotes) {
      const providerId = quote.providerId;
      const stats = getProviderStats(metricsStore, providerId, modelId);
      const circuitTripped = isCircuitOpen(metricsStore, providerId, modelId);
      const savingsPct = calculateSavingsPct(modelId, quote);
      const outputTokenPrice = quote.completion !== undefined ? quote.completion : quote.blendedPrice;
      const blendedPrice = quote.blendedPrice;

      // Strict output token budget ceiling. Two hard rules:
      // 1. Only trade on verified spot asks — official list prices cannot prove
      //    budget compliance, so an order book gap skips the model (with a metric)
      //    instead of accidentally disqualifying it at $30/M. This stays for
      //    CEILING_EXEMPT_MODELS too: no ask = no route, never a $2 placeholder.
      // 2. NaN/malformed asks are unpriceable broken data, never eligible.
      // CEILING_EXEMPT_MODELS lift ONLY the ceiling-level comparison: any ask
      // price is acceptable (owner directive), but an ask must still exist.
      const priceExempt = CEILING_EXEMPT_MODELS.includes(modelId);
      if (ceiling !== Infinity) {
        if (quote.priceSource === "official") {
          metricsStore.usage.officialFallbackSkips = (metricsStore.usage.officialFallbackSkips || 0) + 1;
          continue;
        }
        if (!Number.isFinite(outputTokenPrice)) {
          continue;
        }
        if (!priceExempt && outputTokenPrice > ceiling) {
          continue;
        }
      } else if (quote.priceSource === "official") {
        // Unconstrained last-resort tier: list prices are admissible by design
        // (zero-downtime when the whole book is above cap). Count every serve
        // so paying list stays a visible trade, never a silent one.
        metricsStore.usage.officialLastResortServes =
          (metricsStore.usage.officialLastResortServes || 0) + 1;
      }

      let priorityScore = (chain.length - i) * 10.0;
      
      const hasAffinity = (sessionAffinityProvider && sessionAffinityProvider === providerId);
      if (hasAffinity) {
        priorityScore += 2.5;
      }

      if (circuitTripped) {
        priorityScore -= 50.0;
      } else if (stats.totalRequests > 0) {
        const failureRate = stats.failedRequests / stats.totalRequests;
        priorityScore -= failureRate * 10.0;
      }

      // Straggler node mitigation: nodes with EMA latency > 3000ms receive a latency penalty,
      // preventing persistent selection of 20-40s nodes over healthy fast nodes of the same model.
      if (!circuitTripped && stats.emaLatency > 3000) {
        const excessSeconds = (stats.emaLatency - 3000) / 1000;
        priorityScore -= Math.min(25.0, Number((excessSeconds * 0.5).toFixed(3)));
      }

      candidates.push({
        providerId,
        modelId,
        family: meta.family,
        tier: meta.tier,
        quality: meta.quality,
        quote,
        blendedPrice,
        outputTokenPrice,
        savingsPct,
        emaLatency: stats.emaLatency,
        emaTtft: stats.emaTtft,
        totalRequests: stats.totalRequests,
        failedRequests: stats.failedRequests,
        circuitTripped,
        isPrimary,
        hasAffinity,
        budgetTier: ceiling === Infinity ? "unconstrained-fallback" : ceiling,
        escalationLevel,
        chainIndex: i,
        utility: Number(priorityScore.toFixed(3))
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.circuitTripped !== b.circuitTripped) {
      return a.circuitTripped ? 1 : -1;
    }
    // Model-level session stickiness: keep the session's last model as long as it
    // is still eligible (budget filter already applied, tripped circuits sort last).
    // Provider affinity alone cannot stop sol<->terra identity flapping because the
    // chainIndex comparison always outranks utility bonuses.
    if (sessionAffinityModel) {
      const aPins = a.modelId === sessionAffinityModel ? 0 : 1;
      const bPins = b.modelId === sessionAffinityModel ? 0 : 1;
      if (aPins !== bPins) {
        return aPins - bPins;
      }
    }
    if (a.chainIndex !== b.chainIndex) {
      return a.chainIndex - b.chainIndex;
    }
    return b.utility - a.utility;
  });

  return candidates;
}

/**
 * Handles explicit ordered fallback cascades with progressive budget escalation.
 */
function rankOrderedBudgetCascade({
  model,
  priceCache,
  metricsStore,
  maxFallbackPrice = null,
  sessionAffinityProvider = null,
  sessionAffinityModel = null,
  startAtModel = null
}) {
  const resolved = CASCADE_CHAINS[model] || resolveVirtualModel(model);

  // X-Infered-Tier: strong — begin the cascade at the chain's designated
  // strong link. A start model outside the chain (or at the head) is a
  // graceful no-op, never an error. The budget ladder still governs prices;
  // the tier only picks where the cascade begins.
  const startIdx = startAtModel ? resolved.indexOf(startAtModel) : -1;
  const chain = startIdx > 0 ? resolved.slice(startIdx) : resolved;

  // A caller-declared max_price is a CEILING, not a first preference (audit P7,
  // 2026-12-10). The ladder used to be [cap, Infinity], so a request could be
  // served by a model above the caller's own cap while the decision row
  // recorded that cap as if it had been honoured — the caller was told a
  // number that was never enforced. A cap with nothing under it now returns no
  // candidates, which the 503 names as priced-out, instead of quietly spending
  // past the limit. A caller who wants best-effort simply does not set a cap.
  const ladder = maxFallbackPrice !== null
    ? [maxFallbackPrice]
    : DEFAULT_BUDGET_LADDER;

  for (let level = 0; level < ladder.length; level++) {
    const ceiling = ladder[level];
    const candidates = evaluateCascadeTier({
      chain,
      priceCache,
      metricsStore,
      ceiling,
      escalationLevel: level,
      sessionAffinityProvider,
      sessionAffinityModel
    });

    const healthyCandidates = candidates.filter(c => !c.circuitTripped);
    if (healthyCandidates.length > 0) {
      return candidates;
    }
    if (level === ladder.length - 1 && candidates.length > 0) {
      return candidates;
    }
  }

  return [];
}

/**
 * Evaluates and scores all available provider/model candidates.
 */
export function rankCandidates({
  model,
  priceCache,
  metricsStore,
  weights = DEFAULT_WEIGHTS,
  maxFallbackPrice = null,
  sessionAffinityProvider = null,
  sessionAffinityModel = null,
  startAtModel = null,
  autoSnapshot = null
}) {
  // A market chain (infered/auto, infered/auto-budget): the snapshot IS the
  // candidate list, in the chain's own order, under the chain's own bid.
  // A request may tighten the bid, never loosen it. Which snapshot models the
  // chain admits is the chain's own rule (isChainMember): a declared chain
  // names them, a discovered one admits every model it can score.
  const marketChain = MARKET_CHAINS[model];
  if (marketChain) {
    const bid = maxFallbackPrice === null ? marketChain.bid : Math.min(marketChain.bid, maxFallbackPrice);
    if (!Number.isFinite(bid) || bid < 0) return [];
    return (autoSnapshot?.models || []).filter(m =>
      isChainMember(marketChain, m) &&
      Number.isFinite(m.completion) && m.completion >= 0 && m.completion <= bid
    ).map((m, i) => {
      const providerId = "inferhub-auto";
      const meta = getModelMetadata(m.modelId);
      const quote = { providerId, modelId: m.modelId, prompt: m.prompt,
        completion: m.completion, blendedPrice: m.prompt * 0.25 + m.completion * 0.75, priceSource: "spot" };
      const stats = getProviderStats(metricsStore, providerId, m.modelId);
      return { providerId, modelId: m.modelId, quote, family: meta.family, tier: meta.tier,
        quality: meta.quality, blendedPrice: quote.blendedPrice, outputTokenPrice: m.completion,
        savingsPct: calculateSavingsPct(m.modelId, quote), isPrimary: i === 0, chainIndex: i,
        escalationLevel: 0, budgetTier: bid, maxOutputPrice: bid,
        // The candidate is rebuilt from a field whitelist, so anything the
        // ranking attached must be carried explicitly or it dies here. p90Ms
        // was missing: attemptTimeoutFor() saw null on EVERY served request and
        // every attempt used the flat 25s default, which is why the timeout
        // policy looked live in the diagnostics payload (built from the
        // snapshot) and was dead on the wire (built from this object).
        p90Ms: Number.isFinite(m.p90Ms) ? m.p90Ms : null,
        p90Samples: Number.isFinite(m.p90Samples) ? m.p90Samples : null,
        circuitTripped: isCircuitOpen(metricsStore, providerId, m.modelId), ...stats };
    }).sort((a, b) => Number(a.circuitTripped) - Number(b.circuitTripped) || a.chainIndex - b.chainIndex);
  }
  const isCascadeRequest = Boolean(CASCADE_CHAINS[model]) ||
                           maxFallbackPrice !== null;

  if (isCascadeRequest) {
    return rankOrderedBudgetCascade({
      model,
      priceCache,
      metricsStore,
      maxFallbackPrice,
      sessionAffinityProvider,
      sessionAffinityModel,
      startAtModel
    });
  }

  const candidateModels = resolveVirtualModel(model);
  const rawCandidates = [];

  for (const modelId of candidateModels) {
    const meta = getModelMetadata(modelId);
    const quotes = getQuotesForModel(priceCache, modelId);

    for (const quote of quotes) {
      const providerId = quote.providerId;
      const stats = getProviderStats(metricsStore, providerId, modelId);
      const circuitTripped = isCircuitOpen(metricsStore, providerId, modelId);
      const savingsPct = calculateSavingsPct(modelId, quote);
      const hasAffinity = (sessionAffinityProvider && sessionAffinityProvider === providerId);

      rawCandidates.push({
        providerId,
        modelId,
        family: meta.family,
        tier: meta.tier,
        quality: meta.quality,
        quote,
        blendedPrice: quote.blendedPrice,
        outputTokenPrice: quote.completion || quote.blendedPrice,
        savingsPct,
        emaLatency: stats.emaLatency,
        emaTtft: stats.emaTtft,
        totalRequests: stats.totalRequests,
        failedRequests: stats.failedRequests,
        circuitTripped,
        hasAffinity,
        budgetTier: "pareto-optimized",
        escalationLevel: 0
      });
    }
  }

  if (rawCandidates.length === 0) return [];

  const minPrice = Math.min(...rawCandidates.map(c => c.blendedPrice));
  const maxPrice = Math.max(...rawCandidates.map(c => c.blendedPrice));
  const minLat = Math.min(...rawCandidates.map(c => c.emaLatency));
  const maxLat = Math.max(...rawCandidates.map(c => c.emaLatency));

  const scored = rawCandidates.map(c => {
    const priceScore = maxPrice === minPrice ? 1.0 : (maxPrice - c.blendedPrice) / (maxPrice - minPrice);
    const speedScore = maxLat === minLat ? 1.0 : (maxLat - c.emaLatency) / (maxLat - minLat);
    const qualityScore = c.quality;
    const affinityBonus = c.hasAffinity ? CACHE_AFFINITY_BONUS : 0;
    // Model-level stickiness on the Pareto path: a pinned model out-weighs
    // small scoring deltas so conversational context stops changing identity.
    const modelAffinityBonus = (sessionAffinityModel && c.modelId === sessionAffinityModel)
      ? CACHE_AFFINITY_BONUS
      : 0;

    let errorPenalty = 0;
    if (c.circuitTripped) {
      errorPenalty = 5.0;
    } else if (c.totalRequests > 0) {
      errorPenalty = (c.failedRequests / c.totalRequests) * 2.0;
    }

    const utility = Number((
      (weights.price * priceScore) +
      (weights.speed * speedScore) +
      (weights.quality * qualityScore) +
      affinityBonus +
      modelAffinityBonus -
      errorPenalty
    ).toFixed(4));

    return {
      ...c,
      priceScore: Number(priceScore.toFixed(3)),
      speedScore: Number(speedScore.toFixed(3)),
      qualityScore: Number(qualityScore.toFixed(3)),
      affinityBonus,
      errorPenalty: Number(errorPenalty.toFixed(3)),
      utility
    };
  });

  scored.sort((a, b) => b.utility - a.utility);
  return scored;
}
