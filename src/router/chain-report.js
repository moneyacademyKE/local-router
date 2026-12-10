/**
 * Chain diagnostics — one glance at a served chain.
 *
 * Extracted from auto.js when the P9 fix (2026-12-10 audit) pushed it
 * past the 500-line ceiling. Pure function of a snapshot: no I/O, no
 * secrets, nothing that can fail — it describes the chain, it never
 * shapes it.
 */

import { MARKET_CHAINS, chainParameters } from "./chains.js";

const AUTO_MODEL = "infered/auto";

export function chainDiagnostics(snapshot, chain = MARKET_CHAINS[AUTO_MODEL]) {
  const bid = chain.bid;
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const excluded = Array.isArray(snapshot?.excluded) ? snapshot.excluded : [];
  const gateCounts = {};
  for (const e of excluded) {
    const reason = e?.reason || "unknown";
    gateCounts[reason] = (gateCounts[reason] || 0) + 1;
  }
  const lockedOut = excluded
    .filter(e => e.reason === "over_cap" && Number.isFinite(e.ask))
    .sort((a, b) => a.ask - b.ask);
  const unlock = lockedOut.length
    ? { modelId: lockedOut[0].modelId, ask: lockedOut[0].ask,
      gap: Number((lockedOut[0].ask - bid).toFixed(6)) }
    : null;
  const cooling = models.filter(m => m.valueTier === "cooling").map(m => m.modelId);
  const thin = models.filter(m => m.thinBook === true).map(m => m.modelId);
  // Vendor demotions (owner directive 2026-12-04): the members whose relay
  // is measured dead, and the relays responsible. Named so the head of the
  // chain can be explained without a SQL session.
  const vendorDemoted = models.filter(m => m.valueTier === "unreliable");
  const deadVendors = [...new Set(vendorDemoted.map(m => m.vendor).filter(Boolean))];
  const gates = Object.entries(gateCounts)
    .map(([reason, n]) => `${n} ${reason}`).join(", ");
  const warnings = [];
  if (!models.length) {
    warnings.push("chain is empty: nothing is buyable inside the output bid");
  } else if (models.length < 3) {
    warnings.push(`chain depth ${models.length} of ${models.length + excluded.length} ${chain.noun}s` +
      (gates ? ` (${gates})` : ""));
  }
  if (models.length && !models.some(m => m.valueTier === "proven")) {
    warnings.push("no proven member: every candidate is unproven, thin or cooling");
  }
  if (cooling.length) warnings.push(`cooling after a recent failure: ${cooling.join(", ")}`);
  if (thin.length) warnings.push(`thin book, one in-cap seller: ${thin.join(", ")}`);
  if (vendorDemoted.length) {
    warnings.push(`${vendorDemoted.length} members demoted: their vendor is measured unreliable ` +
      `(${deadVendors.join(", ")})`);
  }
  // A member that the gates dropped is the owner's business, not a silent
  // omission: name it, and name why, in the same sentence. (A declared chain
  // only: a discovered chain has no list for a model to be absent from.)
  const servedIds = new Set(models.map(m => m.modelId));
  const missing = (chain.members || []).map(m => m.id).filter(id => !servedIds.has(id));
  if (missing.length) {
    warnings.push(`${chain.noun} absent from the served chain: ${missing.join(", ")}` +
      (gates ? ` (${gates})` : ""));
  }
  // A discovered chain also says what it could not rank: models quoted inside
  // the bid with no published intelligence score. That is a gap in the
  // record, not a fault of the market, and the cheapest are named so a score
  // can be recorded deliberately rather than guessed.
  const unscored = Array.isArray(snapshot?.unscored) ? snapshot.unscored : [];
  if (unscored.length) {
    warnings.push(`${unscored.length} models under the bid have no intelligence score and cannot be ranked: ` +
      `${unscored.slice(0, 5).join(", ")}${unscored.length > 5 ? ", ..." : ""}`);
  }
  if (unlock) warnings.push(`raise the output bid to ${unlock.ask} to admit ${unlock.modelId}`);
  const head = models[0] || null;
  // Health degradation, said out loud (audit P9). When the health read failed
  // the order below is the BUILD order, not the measured one — a report that
  // cannot tell those apart will confidently describe an unranked chain.
  const degraded = snapshot?.healthDegraded || null;
  if (degraded) {
    warnings.push(`health unavailable (${degraded.reason}): this chain is in build order, NOT measured order`);
  }
  return { bid, chainDepth: models.length, gateCounts, thinBook: thin, cooling,
    vendorDemotions: { members: vendorDemoted.map(m => m.modelId), vendors: deadVendors },
    health: degraded ? { degraded: true, reason: degraded.reason, at: degraded.at }
      : { degraded: false },
    // Who decided this sequence. A declared chain says so; a value chain
    // says the order was measured. Said explicitly so a report never has to
    // infer whether an order was bought, declared, or found.
    orderSource: chain.orderSource,
    unscored: { count: unscored.length, cheapest: unscored.slice(0, 5) },
    head: head ? { modelId: head.modelId, valueTier: head.valueTier,
      valueScore: head.valueScore, measuredAttempts: head.measuredAttempts } : null,
    unlock, warnings };
}
