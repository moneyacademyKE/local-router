import { withinDeadline } from "./deadline.js";
import { CATALOG_TIMEOUT_MS, ROUTING_READ_TIMEOUT_MS } from "./market-feed.js";

export function readSnapshot(db, rowId) {
  return db.prepare(`SELECT hour, payload FROM auto_chain_snapshot WHERE id = '${rowId}'`).bind().first();
}

/** A failed refresh must not erase the last live row. Never use seeded prices. */
export async function loadSnapshotRow(db, rowId, period, refresh, { signal, timeoutMs = CATALOG_TIMEOUT_MS }) {
  const last = await withinDeadline(ROUTING_READ_TIMEOUT_MS, signal, () => readSnapshot(db, rowId));
  if (last && Number(last.hour) === period) return last;
  try {
    const row = await withinDeadline(timeoutMs, signal, async (refreshSignal) => {
      const snapshot = await refresh(refreshSignal);
      refreshSignal.throwIfAborted();
      await db.prepare(
        `INSERT INTO auto_chain_snapshot (id, hour, payload) VALUES ('${rowId}', ?1, ?2) ` +
        "ON CONFLICT(id) DO UPDATE SET hour=excluded.hour, payload=excluded.payload " +
        "WHERE excluded.hour > auto_chain_snapshot.hour"
      ).bind(period, JSON.stringify(snapshot)).run();
      refreshSignal.throwIfAborted();
      return readSnapshot(db, rowId);
    });
    if (!row) throw new Error("Auto snapshot is unavailable for this period");
    return row;
  } catch (error) {
    signal?.throwIfAborted();
    if (!last) throw error;
    return last;
  }
}

export const AUTO_CANARY_ROW_ID = "auto-chain-qualification-v1";

export async function loadCanaryEvidence(db, signal) {
  try {
    const row = await withinDeadline(ROUTING_READ_TIMEOUT_MS, signal, () => readSnapshot(db, AUTO_CANARY_ROW_ID));
    return row ? JSON.parse(row.payload)?.models : null;
  } catch {
    return null;
  }
}
