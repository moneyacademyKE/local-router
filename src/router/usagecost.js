/**
 * Client-facing cost stamping for relayed usage frames.
 *
 * Three facts decide this module's shape:
 *
 *  1. The seller bills on the LAST usage frame; an inline usage frame (one
 *     that still carries choices) has no billed number at all. A client that
 *     latches the FIRST usage frame it sees — OpenCrabs does — keeps whatever
 *     that frame said, so it priced every chain call from its own table:
 *     ~100x over the real spend (live 2026-12-08: $2.06/M booked for traffic
 *     the router billed at $0.012/M).
 *  2. A usage frame with no cost must still be priceable, or the client falls
 *     back to that same table guess.
 *  3. An upstream that only ever inlines its usage would leave a stripped
 *     client with no usage at all.
 *
 * So an inline frame is forwarded WITHOUT its usage, the trailing frame
 * carries the billed number, and a stream that ends without one gets a
 * synthesized trailing frame from the last usage the relay saw. Cost is only
 * ever the seller's number or the serving candidate's own quote — never a
 * table lookup.
 */

import { finalizeUsage } from "./usage.js";

const USAGE_NEEDLE = '"usage":';

/** Drop the usage object from a frame that still carries choices. */
export function stripInlineUsage(parsed) {
  if (!parsed || typeof parsed.usage !== "object" || !parsed.usage) return null;
  const hasChoices = Array.isArray(parsed.choices) && parsed.choices.length > 0;
  if (!hasChoices) return null;
  const { usage: _dropped, ...rest } = parsed;
  return rest;
}

/**
 * Stamp a usage-bearing frame with a cost: the seller's when present,
 * otherwise the serving candidate's own quote. Returns null when neither
 * exists — an unpriced frame is relayed untouched rather than guessed at.
 */
export function stampUsageCost(parsed, candidate) {
  if (!parsed || typeof parsed.usage !== "object" || !parsed.usage) return null;
  let cost = Number.isFinite(parsed.usage.cost) ? parsed.usage.cost : null;
  if (cost === null) {
    const priced = finalizeUsage(parsed.usage, candidate);
    if (priced && Number.isFinite(priced.costUsd)) cost = priced.costUsd;
  }
  if (cost === null) return null;
  return { ...parsed, usage: { ...parsed.usage, cost } };
}

/**
 * Decide what to relay for one SSE frame.
 * Returns null when the frame is not a single-line usage frame, else
 * { outFrame, usage, trailing } — `trailing` marks a usage-only frame, the
 * one that carries the billed number.
 */
export function relayUsageFrame(frame, candidate) {
  if (!frame.startsWith("data:") || frame.indexOf(USAGE_NEEDLE) === -1) return null;
  const payload = frame.slice(5).trim();
  if (payload.includes("\n")) return null; // multi-line frames are not rebuilt
  let parsed;
  try { parsed = JSON.parse(payload); } catch { return null; }
  if (!parsed || typeof parsed.usage !== "object" || !parsed.usage) return null;
  const stripped = stripInlineUsage(parsed);
  if (stripped) {
    return { outFrame: `data: ${JSON.stringify(stripped)}\n\n`, usage: parsed.usage, trailing: false };
  }
  const stamped = stampUsageCost(parsed, candidate);
  return { outFrame: stamped ? `data: ${JSON.stringify(stamped)}\n\n` : frame, usage: parsed.usage, trailing: true };
}

/** The trailing frame a stream owes its client when it only ever inlined usage. */
export function synthesizedUsageFrame(lastUsage, candidate) {
  const stamped = stampUsageCost({ choices: [], usage: lastUsage }, candidate);
  return stamped ? `data: ${JSON.stringify(stamped)}\n\n` : null;
}

/**
 * Per-stream usage state. Owns the three things the relay must remember: the
 * last usage seen (for the ledger and the synthesized tail), whether a billed
 * trailing frame already reached the client, and the frame rewriting itself.
 */
export function createUsageRelay() {
  let lastUsage = null;
  let trailingSeen = false;
  return {
    /** Frame to relay for this source frame (unchanged when it carries no usage). */
    frame(source, candidate) {
      const relayed = relayUsageFrame(source, candidate);
      if (!relayed) return source;
      lastUsage = relayed.usage;
      if (relayed.trailing) trailingSeen = true;
      return relayed.outFrame;
    },
    get lastUsage() { return lastUsage; },
    /** The tail owed to the client, or null when nothing is owed. */
    tail(candidate) {
      if (trailingSeen || !lastUsage) return null;
      return synthesizedUsageFrame(lastUsage, candidate);
    }
  };
}

