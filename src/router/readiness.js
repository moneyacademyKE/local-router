import { AUTO_MAX_HEARTBEAT_MS, filterAutoSnapshotModels, snapshotPeriodMs } from "./auto.js";
import { MARKET_CHAINS } from "./chains.js";
import { withinDeadline } from "./deadline.js";
import { ROUTING_READ_TIMEOUT_MS } from "./market-feed.js";

const chains = Object.values(MARKET_CHAINS);
const ids = chains.map(chain => chain.rowId);
const degraded = (reason, extra) => ({ status: 503, body: { status: "degraded", reason, ...extra } });

function observe(row, chain, now) {
  if (!row) return { state: "missing" };
  try {
    const payload = JSON.parse(row.payload);
    const ttlMs = snapshotPeriodMs(chain);
    const period = Math.floor(now / ttlMs);
    const hour = Number(row.hour);
    const ageMs = now - payload.refreshedAt;
    if (!Number.isFinite(payload.refreshedAt) || ageMs < 0 || !Number.isInteger(hour) || hour > period ||
        Math.floor(payload.refreshedAt / ttlMs) !== hour || !Array.isArray(payload.models)) {
      return { state: "invalid" };
    }
    if (ageMs > Math.max(ttlMs, AUTO_MAX_HEARTBEAT_MS)) return { state: "stale", ageMs };
    const eligible = filterAutoSnapshotModels(payload, chain).models.some(m =>
      typeof m.modelId === "string" && m.modelId.length > 0 && Number.isFinite(m.completion) &&
      m.completion >= 0 && m.completion <= chain.bid);
    if (!eligible) return { state: "empty", ageMs };
    // Buckets roll every five minutes, but an idle router refreshes on the
    // heartbeat. Aging data is still eligible at the same hard output bid.
    return { state: hour === period ? "fresh" : "aging", ageMs };
  } catch { return { state: "invalid" }; }
}

/** Stored-data readiness only: never buys a completion, refreshes a row, or exposes keys. */
export async function routerReadiness(env, now = Date.now(), timeoutMs = ROUTING_READ_TIMEOUT_MS) {
  if (!env?.INFERHUB_API_KEY) return degraded("missing_upstream_key");
  if (!env?.ROUTING_DB) return degraded("missing_routing_db");
  let rows;
  try {
    ({ results: rows } = await withinDeadline(timeoutMs, null, () => env.ROUTING_DB.prepare(
      `SELECT id, hour, payload FROM auto_chain_snapshot WHERE id IN (${ids.map(() => "?").join(", ")})`
    ).bind(...ids).all()));
    if (!Array.isArray(rows)) throw new Error("Missing query result");
  } catch { return degraded("snapshot_read_failed"); }
  const checks = Object.fromEntries(chains.map(chain => [chain.model, observe(rows.find(row => row.id === chain.rowId), chain, now)]));
  return Object.values(checks).every(({ state }) => state === "fresh" || state === "aging")
    ? { status: 200, body: { status: "ready", chains: checks } }
    : degraded("market_snapshots_unready", { chains: checks });
}
