/**
 * Upstream read guards — the two deadlines that bound a provider's bytes.
 *
 * Extracted from stream.js when the P1 fix (2026-12-10 audit) pushed it past
 * the 500-line ceiling. Both are pure "read but never wait forever" wrappers:
 * the first-byte budget commits a candidate, the stall budget ends one that has
 * gone silent after committing.
 */

import { windowHasCompletionToken } from "./sse.js";
import { withinDeadline } from "./deadline.js";

const MAX_FIRST_CHUNK_BYTES = 1 * 1024 * 1024;

// A stream that has already committed (first byte relayed) can still go silent
// forever: the abort timer is cleared when headers arrive, so nothing bounded
// the read loop. The ledger held two such requests for 4,313s and 4,306s before
// the client hung up. Per-chunk idle budget: a healthy generation streams
// continuously, so silence this long is a dead upstream, not a slow thought.
export const STALL_TIMEOUT_MS = 30000;

export async function readFirstUpstreamChunk(reader, signal, deadlineMs) {
  if (signal && signal.aborted) {
    return { ok: false, reason: "Client disconnected", clientGone: true };
  }
  try {
    const result = await readWithStall(reader, deadlineMs, signal);
    if (result.stalled) {
      return { ok: false, reason: "Upstream sent no bytes within the deadline", clientGone: false };
    }
    if (result.done) {
      return { ok: false, reason: "Upstream stream ended before sending any bytes", clientGone: false };
    }
    const chunk = result.value;
    if (chunk.byteLength > MAX_FIRST_CHUNK_BYTES) {
      return { ok: false, reason: "Upstream first chunk exceeded the size limit", clientGone: false };
    }
    // A stream whose first bytes are already [DONE] is an empty completion,
    // not a usable candidate — fail over like any other miss.
    const head = new TextDecoder().decode(chunk.slice(0, 4096));
    if (head.includes("[DONE]") && !windowHasCompletionToken(head)) {
      return { ok: false, reason: "Upstream stream completed without any content tokens", clientGone: false };
    }
    return { ok: true, buffered: [chunk] };
  } catch (err) {
    const clientGone = Boolean(signal && signal.aborted);
    return {
      ok: false,
      reason: clientGone ? "Client disconnected" : "Upstream stream errored before first byte",
      clientGone
    };
  }
}

/**
 * Read one chunk, but never wait forever. Returns { stalled: true } when the
 * idle budget wins, so the relay can end the stream cleanly instead of holding
 * the client open until it gives up.
 */
export async function readWithStall(reader, stallMs, signal) {
  try { return await withinDeadline(stallMs, signal, () => reader.read()); }
  catch (error) {
    if (!signal?.aborted && error?.name === "TimeoutError") return { stalled: true };
    throw error;
  }
}

/** Headers are authoritative; slow error details must not burn the fallback window. */
export async function readUpstreamError(response, signal) {
  try { return await withinDeadline(250, signal, () => response.text()); }
  catch { return "Upstream error body unavailable"; }
}
