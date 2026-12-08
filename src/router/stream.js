/**
 * Streaming Splice Executor — client-visible stream integrity.
 *
 * The commit point is the first upstream byte (TTFB stays honest), but commit
 * is NOT success: InferHub nodes queue behind `: heartbeat` comments and can
 * then fail IN-BAND — `data: {"error":...}` + [DONE] with zero content — or
 * die with a bare EOF. Relayed verbatim, either shape reaches the client as
 * the "Stream ended without [DONE]: 0 output tokens" corpse while the worker
 * happily records ok=1 (reproduced live 2026-09-20: raw flash, 200 status,
 * 32s of heartbeats, error frame, no content).
 *
 * Contract:
 * - Relay every byte live (heartbeats, role, reasoning) — no holding, no TTFB bomb.
 * - CLASSIFY what was relayed: content token seen? [DONE] seen? error frame seen?
 * - Pre-content failure (bare EOF, in-band error frame, [DONE] with zero content)
 *   is a CANDIDATE failure: splice the next candidate into the SAME client
 *   stream. Role/reasoning/heartbeat deltas are additive — the spliced
 *   candidate's content completes the response. A withheld error frame is
 *   dropped when a splice succeeds, forwarded when candidates run out.
 * - Content relayed but no [DONE] at EOF: synthesize the sentinel — the answer
 *   is complete; only the protocol terminator went missing.
 * - Post-content death: unrecoverable (bytes shipped) — abort + report
 *   upstream_stream_died.
 * - All candidates exhausted pre-content: forward the held error frame (or a
 *   synthesized one) + [DONE], so the client gets a clean provider error
 *   instead of a dropped connection.
 * - Every pre-content failure feeds recordSample(false): the circuit breaker
 *   finally learns about stream corpses instead of seeing ok=1 forever.
 */

import { recordSample, recordUsage } from "./metrics.js";
import { classifyExhaustion } from "./exhaustion.js";
import { takeCompleteSseFrames, windowHasCompletionToken, jsonCompletionToSseStream } from "./sse.js";
import { createQuotaFrameGate } from "./quota.js";
import { streamUsage, finalizeUsage, USAGE_NEEDLE } from "./usage.js";
import { createUsageRelay } from "./usagecost.js";
import { attemptTimeoutFor } from "./timeout.js";
import { repairBodyFor } from "./repair.js";

const DEFAULT_TIMEOUT_MS = 25000;
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 15000;
// 60s: the per-attempt clamp (min(p90, remaining)) gives the fallback only
// what's left — at 30s it got 5s after a 25s primary (live 2026-12-08, owner ok).
export const DEFAULT_PRE_COMMIT_BUDGET_MS = 60000;
// 401/403/404 are account- or model-level refusals: every node answers the same
// 4xx, so chasing them is dead time. 400 is NOT — this gateway serves model-scoped
// argument errors through it, so a 400 poisons that model for this request only.
const NON_RETRYABLE_OPEN_STATUSES = new Set([401, 403, 404]);
const MODEL_SCOPED_OPEN_STATUSES = new Set([400, 401, 403, 404]);
export { NON_RETRYABLE_OPEN_STATUSES, MODEL_SCOPED_OPEN_STATUSES };
const MAX_FIRST_CHUNK_BYTES = 1 * 1024 * 1024;
const MAX_SSE_EVENT_CHARS = 1 * 1024 * 1024;
const ERROR_NEEDLE = '{"error":{';
const DONE_FRAME = "data: [DONE]\n\n";

async function readFirstUpstreamChunk(reader, signal, deadlineMs) {
  if (signal && signal.aborted) {
    return { ok: false, reason: "Client disconnected", clientGone: true };
  }
  let timer;
  try {
    const result = await Promise.race([
      reader.read(),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), deadlineMs); })
    ]);
    if (timer) clearTimeout(timer);
    if (result.timeout) {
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
    if (timer) clearTimeout(timer);
    const clientGone = Boolean(signal && signal.aborted);
    return {
      ok: false,
      reason: clientGone ? "Client disconnected" : "Upstream stream errored before first byte",
      clientGone
    };
  }
}

export async function openUpstreamStream({
  candidate, requestBody, apiKey, fetchFn, baseUrl,
  timeoutMs, firstByteTimeoutMs, requestSignal
}) {
  const startTime = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromClient = () => controller.abort();
  if (requestSignal) {
    if (requestSignal.aborted) controller.abort();
    else requestSignal.addEventListener("abort", abortFromClient, { once: true });
  }
  const detachClientAbort = () => {
    if (requestSignal) requestSignal.removeEventListener("abort", abortFromClient);
  };

  const headers = { "Content-Type": "application/json", "Accept": "text/event-stream" };
  if (candidate.providerId && candidate.providerId !== "official" && candidate.providerId !== "inferhub-auto") {
    headers["X-InferHub-Provider"] = candidate.providerId;
  }
  if (Number.isFinite(candidate.maxOutputPrice)) headers["x-max-output-price"] = String(candidate.maxOutputPrice);
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  try {
    const response = await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...requestBody, model: candidate.modelId }),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      detachClientAbort();
      const errText = await response.text().catch(() => "Unknown error");
      return {
        ok: false, status: response.status, latencyMs: Date.now() - startTime,
        reason: `Provider ${candidate.providerId} (${candidate.modelId}) returned ${response.status}: ${errText}`
      };
    }
    // A 200 JSON completion is a valid answer even when the caller requested
    // SSE — InferHub and the standalone mock both use this shape. Adapt it at
    // the boundary instead of feeding a frameless JSON body to the SSE relay.
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("text/event-stream")) {
      detachClientAbort();
      const json = await response.json().catch(() => null);
      if (!json || !Array.isArray(json.choices)) {
        return { ok: false, status: 502, latencyMs: Date.now() - startTime, reason: "Upstream returned a non-SSE, non-completion body" };
      }
      return {
        ok: true, reader: jsonCompletionToSseStream(json).getReader(), buffered: [],
        startTime, detachClientAbort: () => {}
      };
    }
    if (!response.body) {
      detachClientAbort();
      return { ok: false, status: 502, latencyMs: Date.now() - startTime, reason: "Upstream returned no body" };
    }

    const reader = response.body.getReader();
    const prefix = await readFirstUpstreamChunk(reader, requestSignal, firstByteTimeoutMs);
    if (!prefix.ok) {
      detachClientAbort();
      try { await reader.cancel(); } catch {}
      return {
        ok: false, status: prefix.clientGone ? 499 : 503,
        latencyMs: Date.now() - startTime, reason: prefix.reason, clientGone: prefix.clientGone
      };
    }
    return { ok: true, reader, buffered: prefix.buffered, startTime, detachClientAbort };
  } catch (err) {
    clearTimeout(timeoutId);
    detachClientAbort();
    const clientGone = Boolean(requestSignal && requestSignal.aborted);
    return {
      ok: false, status: clientGone ? 499 : 504, latencyMs: Date.now() - startTime,
      reason: clientGone ? "Client disconnected" : (err.name === "AbortError" ? "Request timed out" : err.message),
      clientGone
    };
  }
}

export function executeStreamingWithSplice({
  candidates, requestBody, apiKey, metricsStore, fetchFn = fetch,
  baseUrl = "https://api.inferhub.dev/v1", timeoutMs = DEFAULT_TIMEOUT_MS,
  firstByteTimeoutMs = DEFAULT_FIRST_BYTE_TIMEOUT_MS, requestSignal = null,
  preCommitBudgetMs = DEFAULT_PRE_COMMIT_BUDGET_MS,
  onStreamOutcome = null, maxAttempts = 10
}) {
  const clientTs = new TransformStream();
  const writer = clientTs.writable.getWriter();
  let decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const errors = [];
  const startedAt = Date.now();

  let served = null;
  let firstCommitAt = null;
  let attemptsUsed = 0;
  let budgetCut = false;
  let nonRetryableOpen = false;
  // Model-level refusal poisoning: a 4xx open (403 model_disabled) is an
  // ACCOUNT-level verdict — skip the model, keep the chain alive (2026-11-09).
  const refusedModels = new Set();
  let contentSeen = false;
  let doneSeen = false;
  let committed = false;
  // Raw usage object from the completing candidate's usage frame — the only
  // place token truth lives on the wire (streaming: trailing frame; adapted
  // JSON: embedded in the chunk). Last writer is the candidate that answered.
  const usageRelay = createUsageRelay();
  let settle;
  const commitGate = new Promise((resolve) => { settle = resolve; });

  const bumpUsage = (key) => {
    if (metricsStore && metricsStore.usage) {
      metricsStore.usage[key] = (metricsStore.usage[key] || 0) + 1;
    }
  };

  const getMetrics = () => ({
    latencyMs: Date.now() - startedAt,
    ttftMs: firstCommitAt ? firstCommitAt - startedAt : null,
    success: true,
    servedModel: served ? served.modelId : null,
    servedProvider: served ? served.providerId : null,
    budgetTier: served ? served.budgetTier : null,
    attempts: attemptsUsed,
    // Live at call time — usage frames arrive last, and the worker's flush
    // hook calls getMetrics() only after the body drains, so the capture is
    // final by then. A getter (not a snapshot) keeps splice-then-usage honest.
    get usage() { return finalizeUsage(usageRelay.lastUsage, served); }
  });

  const writeChunk = async (chunk) => {
    // Settle the commit gate BEFORE awaiting the write: a TransformStream's
    // first write only completes once the consumer reads, and the consumer
    // (the worker's Response) does not exist until the gate resolves.
    // Settling after the await is a circular wait — a deadlock the worker
    // tests caught on day one.
    if (!committed) {
      committed = true;
      firstCommitAt = Date.now();
      settle({
        success: true, status: 200, stream: clientTs.readable,
        // Live getters: a splice swaps the serving candidate AFTER the gate
        // settles, so post-drain reads (D1 attribution, tests) must see the
        // candidate that completed the answer, not the one that committed
        // the first byte. Response headers ship at commit and stay
        // commit-truthful; outcome readers get outcome truth.
        // Setters: the chain-fallback merge (client.js) adjusts attempts on a
        // fallback-success result; getter-only fields made that assignment
        // throw ("Cannot set property attempts") and 500 the request
        // (live 2026-11-09, astra-budget). A set keeps the LIVE view: the
        // counter stays the single source of truth for later splices.
        get selectedCandidate() { return served; },
        set selectedCandidate(v) { served = v; },
        get attempts() { return attemptsUsed; },
        set attempts(v) { attemptsUsed = v; },
        failoverErrors: errors, getMetrics
      });
    }
    await writer.write(chunk);
  };

  const fail = (status, error) => {
    if (!committed) {
      settle({
        success: false, status, error,
        selectedCandidate: served || candidates[0],
        attempts: attemptsUsed, failoverErrors: errors
      });
    }
  };

  const reportFailure = (error) => {
    if (onStreamOutcome) onStreamOutcome({ ok: false, error, metrics: getMetrics() });
  };

  (async () => {
    let heldErrorChunk = null;
    let pending = "";
    try {
      for (const candidate of candidates) {
        // Only CONTENT is terminal. A [DONE] with zero content is a corpse
        // handled inside relay — it must never end the candidate loop.
        if (contentSeen) break;
        if (requestSignal && requestSignal.aborted) break;
        if (errors.length >= maxAttempts) break;
        // Already-refused model: every one of its nodes answers the same 4xx.
        // Skip without burning an attempt — later chain members need that budget.
        if (refusedModels.has(candidate.modelId)) continue;
        // Bound the SILENT chase, and bound the attempt it authorizes too: an
        // unclamped per-attempt timeout let two 25s attempts run 50.8s under a
        // 30s budget and still answer 503 (live 2026-11-18, infered/auto).
        const remainingBudgetMs = preCommitBudgetMs - (Date.now() - startedAt);
        if (!firstCommitAt && remainingBudgetMs <= 0) {
          budgetCut = true;
          break;
        }
        attemptsUsed++;
        // After the first commit the budget no longer applies — the client is
        // already reading content, and clamping there would cut a live answer.
        // The per-model ceiling comes from that model's own p90 (timeout.js):
        // a member that usually answers in 4s must not hold the ladder for 25s.
        const modelTimeoutMs = attemptTimeoutFor(candidate, timeoutMs);
        const attemptTimeoutMs = firstCommitAt ? modelTimeoutMs : Math.min(modelTimeoutMs, remainingBudgetMs);
        const attemptFirstByteMs = Math.min(firstByteTimeoutMs, attemptTimeoutMs);

        // A 400 naming a field is a body verdict: repair once, then judge.
        const openAttempt = (b) => openUpstreamStream({ candidate, requestBody: b, apiKey, fetchFn, baseUrl, timeoutMs: attemptTimeoutMs, firstByteTimeoutMs: attemptFirstByteMs, requestSignal });
        let opened = await openAttempt(requestBody);
        const repairedBody = opened.ok || opened.clientGone ? null : repairBodyFor(requestBody, opened.status, opened.reason);
        if (repairedBody) opened = await openAttempt(repairedBody);
        if (!opened.ok) {
          recordSample(metricsStore, candidate.providerId, candidate.modelId, {
            latencyMs: opened.latencyMs || attemptTimeoutMs, ttftMs: opened.latencyMs || attemptTimeoutMs,
            success: false, error: opened.reason
          });
          errors.push({
            providerId: candidate.providerId, modelId: candidate.modelId,
            status: opened.status, latencyMs: opened.latencyMs ?? null,
            error: opened.reason
          });
          if (opened.clientGone) break;
          if (MODEL_SCOPED_OPEN_STATUSES.has(opened.status)) refusedModels.add(candidate.modelId);
          if (NON_RETRYABLE_OPEN_STATUSES.has(opened.status)) nonRetryableOpen = true;
          continue;
        }

        served = candidate;
        // A candidate opening AFTER an earlier one already committed client
        // bytes IS the splice — count it.
        if (committed && errors.length > 0) bumpUsage("streamSplices");
        heldErrorChunk = null;
        let candidateDied = false;
        let emptyDone = false;
        const quotaGate = createQuotaFrameGate();
        // Per-candidate parser state: a partial SSE event or pending UTF-8
        // bytes from a DEAD candidate must never leak into the next one.
        pending = "";
        decoder = new TextDecoder();

        // Relay complete SSE events only. A partial trailing event stays in
        // `pending` and is discarded if the candidate dies — appending [DONE]
        // after partial JSON is how an upstream truncation becomes a client
        // "error decoding response body".
        const relay = async (chunk, final = false) => {
          pending += final ? decoder.decode() : decoder.decode(chunk, { stream: true });
          if (pending.length > MAX_SSE_EVENT_CHARS) return "dead";
          const split = takeCompleteSseFrames(pending);
          pending = split.rest;
          for (const sourceFrame of split.frames) {
            const gated = contentSeen ? { frames: [sourceFrame] } : quotaGate.accept(sourceFrame);
            if (gated.quota) { refusedModels.add(candidate.modelId); return "dead"; }
            for (const frame of gated.frames) {
              if (!contentSeen && windowHasCompletionToken(frame)) contentSeen = true;
              // Usage frame: capture the token truth for the ledger (both
              // shapes — trailing choices-empty frame, or usage embedded in
              // the adapted JSON chunk). JSON.parse guards against content
              // text that merely mentions the needle.
              const outFrame = usageRelay.frame(frame, candidate);
              const errorFrame = frame.includes(ERROR_NEEDLE);
              if (errorFrame && !contentSeen) {
                heldErrorChunk = encoder.encode(frame);
                return "dead";
              }
              if (frame.includes("[DONE]")) {
                // A [DONE] with zero actionable completion is a corpse.
                if (!contentSeen) { emptyDone = true; return "dead"; }
                doneSeen = true;
              }
              await writeChunk(encoder.encode(outFrame));
              if (errorFrame) return "poisoned";
              if (doneSeen) return "finished";
            }
          }
          if (final) {
            for (const frame of quotaGate.finish()) {
              if (windowHasCompletionToken(frame)) contentSeen = true;
              await writeChunk(encoder.encode(frame));
            }
          }
          return "continue";
        };

        try {
          let state = "continue";
          for (const chunk of opened.buffered) {
            state = await relay(chunk);
            if (state !== "continue") break;
          }
          while (state === "continue") {
            const { done, value } = await opened.reader.read();
            if (done) break;
            state = await relay(value);
          }
          if (state === "continue") state = await relay(null, true);
          if (state === "dead" || state === "poisoned") candidateDied = true;
        } catch (err) {
          candidateDied = true;
        } finally {
          try { opened.detachClientAbort(); } catch {}
        }

        if (contentSeen) {
          // This candidate produced the answer — it owns the stream to the end.
          if (candidateDied) {
            try { await writer.abort(new Error("upstream stream died mid-content")); } catch {}
            reportFailure(requestSignal && requestSignal.aborted ? "client_disconnected" : "upstream_stream_died");
            return;
          }
          const tail = usageRelay.tail(candidate);
          if (tail) await writeChunk(encoder.encode(tail));
          if (!doneSeen) {
            bumpUsage("doneSynthesized");
            await writeChunk(encoder.encode(DONE_FRAME));
          }
          // Guarded: a concurrent client disconnect can error the writable
          // mid-close (Node rejects with undefined) — the row is already
          // recorded via flush; nothing honest is left to do.
          try { await writer.close(); } catch {}
          recordSample(metricsStore, candidate.providerId, candidate.modelId, {
            latencyMs: Date.now() - opened.startTime,
            ttftMs: firstCommitAt ? firstCommitAt - startedAt : null,
            success: true
          });
          if (usageRelay.lastUsage) {
            const u = finalizeUsage(usageRelay.lastUsage, candidate);
            recordUsage(metricsStore, {
              modelId: candidate.modelId, providerId: candidate.providerId,
              promptTokens: u.promptTokens || 0, completionTokens: u.completionTokens || 0,
              costUsd: u.costUsd,
              officialCostUsd: streamUsage(candidate, u.promptTokens || 0, u.completionTokens || 0).officialCostUsd,
              reason: "budget-stream"
            });
          }
          return;
        }

        // Pre-content end (bare EOF, withheld error frame, or [DONE] with zero
        // content): a candidate failure the client never has to see.
        try { await opened.reader.cancel(); } catch {}
        bumpUsage("preContentFailures");
        if (emptyDone) bumpUsage("emptyDoneCorpses");
        recordSample(metricsStore, candidate.providerId, candidate.modelId, {
          latencyMs: Date.now() - opened.startTime, ttftMs: Date.now() - opened.startTime,
          success: false,
          error: candidateDied ? "upstream stream errored before content" : "upstream ended before content"
        });
        errors.push({
          providerId: candidate.providerId, modelId: candidate.modelId, status: 502,
          latencyMs: Date.now() - opened.startTime,
          error: emptyDone ? "empty_completion"
            : candidateDied ? "stream_errored_pre_content" : "stream_ended_pre_content"
        });
        if (requestSignal && requestSignal.aborted) break;
      }

      // Loop ended without a completed answer. (There is no empty-[DONE]
      // branch here anymore: a zero-content [DONE] is a withheld candidate
      // failure above, so reaching this point means candidates ran out.)
      if (requestSignal && requestSignal.aborted) {
        if (committed) {
          try { await writer.abort(new Error("client disconnected")); } catch {}
          reportFailure("client_disconnected");
        } else {
          fail(499, "Client disconnected before completion.");
        }
        return;
      }
      if (committed) {
        // Exhausted mid-splice: hand the client a clean in-band provider error
        // instead of a dropped connection. Report BEFORE the closing writes —
        // flush-on-close records ok=1 and recordOnce is first-wins.
        reportFailure(nonRetryableOpen ? "non_retryable_candidate_open"
          : budgetCut ? "pre_commit_budget_exhausted"
          : "all_candidates_exhausted_pre_content");
        if (heldErrorChunk) { try { await writeChunk(heldErrorChunk); } catch {} }
        try { await writeChunk(encoder.encode(`data: ${JSON.stringify({
          error: { code: 502, message: "all candidates exhausted before content", type: "server_error" }
        })}\n\n`)); } catch {}
        try { await writeChunk(encoder.encode(DONE_FRAME)); } catch {}
        try { await writer.close(); } catch {}
      } else {
        // What a dead chain MEANS lives in exhaustion.js: a chain that only
        // timed out is a gateway timeout (504), a dry book is 503, and both
        // executors read the same verdict instead of inventing their own.
        const verdict = classifyExhaustion({
          errors, attempts: attemptsUsed, elapsedMs: Date.now() - startedAt,
          budgetCut, nonRetryableOpen, maxAttempts
        });
        fail(verdict.status, verdict.message);
      }
    } catch (err) {
      try { await writer.abort(err); } catch {}
      reportFailure(requestSignal && requestSignal.aborted ? "client_disconnected" : "upstream_stream_died");
      // Node's harness can reject stream ops with `undefined` on concurrent
      // cancellation — never read .message blind.
      fail(503, (err && err.message) || "stream relay failed");
    }
  })();

  return commitGate;
}
