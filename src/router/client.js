/**
 * Upstream InferHub Client & Resilient Fallback Engine
 * Handles streaming SSE and standard JSON completions with automatic retry across Pareto candidates
 * and real-time token usage / cost telemetry.
 */

import { recordSample, recordUsage } from "./metrics.js";
import { getOfficialPrice, CHAIN_FALLBACKS } from "./catalog.js";
import { executeStreamingWithSplice, DEFAULT_FIRST_BYTE_TIMEOUT_MS, DEFAULT_PRE_COMMIT_BUDGET_MS, MODEL_SCOPED_OPEN_STATUSES } from "./stream.js";
import { classifyExhaustion } from "./exhaustion.js";
import { isCodexCreditRefusal } from "./quota.js";
import { repairBodyFor } from "./repair.js";
import { untilAborted } from "./deadline.js";
import { readUpstreamError } from "./upstream-read.js";
import { nonStreamingTimeoutFor, nonStreamingBudgetFor } from "./timeout.js";

const DEFAULT_TIMEOUT_MS = 25000;

// Streaming lives in ./stream.js: the splice executor commits at the first
// upstream byte (TTFB honesty) but keeps classifying what it relays — a
// contentless end (bare EOF, in-band error frame, empty [DONE]) is a candidate
// failure that splices the next node into the same client stream.

async function executeCandidateRequest({
  candidate,
  requestBody,
  apiKey,
  fetchFn = fetch,
  baseUrl = "https://api.inferhub.dev/v1",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  requestSignal = null
}) {
  const startTime = Date.now();

  const upstreamBody = {
    ...requestBody,
    model: candidate.modelId
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  // Link the caller's abort signal: when the client disconnects, upstream work
  // stops immediately instead of burning subrequests and billed tokens.
  const abortFromClient = () => controller.abort();
  if (requestSignal) {
    if (requestSignal.aborted) controller.abort();
    else requestSignal.addEventListener("abort", abortFromClient, { once: true });
  }
  // Kept attached on the streaming path so a mid-stream disconnect kills upstream too.
  const detachClientAbort = () => {
    if (requestSignal) requestSignal.removeEventListener("abort", abortFromClient);
  };

  // Non-stream path only — stream:true is delegated to ./stream.js upstream.
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json"
  };
  if (candidate.providerId && candidate.providerId !== "official" && candidate.providerId !== "inferhub-auto") {
    headers["X-InferHub-Provider"] = candidate.providerId;
  }
  if (Number.isFinite(candidate.maxOutputPrice)) headers["x-max-output-price"] = String(candidate.maxOutputPrice);
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  try {
    const response = await untilAborted(controller.signal, () => fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(upstreamBody),
      signal: controller.signal
    }));

    // The attempt deadline stays armed past the headers on purpose: fetch
    // resolves when headers land, but a non-streaming answer arrives in the
    // body. Clearing here left `response.json()` with no bound at all — the
    // ledger held two such requests for 72 minutes (2026-12-10 audit P1).
    if (!response.ok) {
      const errText = await readUpstreamError(response, controller.signal);
      requestSignal?.throwIfAborted();
      controller.abort();
      clearTimeout(timeoutId);
      detachClientAbort();
      return {
        success: false,
        status: response.status,
        error: `Provider ${candidate.providerId} (${candidate.modelId}) returned ${response.status}: ${errText}`,
        latencyMs: Date.now() - startTime
      };
    }

    const json = await untilAborted(controller.signal, () => response.json());
    clearTimeout(timeoutId);
    if ((json.choices || []).some(c => isCodexCreditRefusal(c?.message?.content))) {
      detachClientAbort();
      return { success: false, status: 403, error: "codex_credit_balance_exhausted", latencyMs: Date.now() - startTime };
    }
    detachClientAbort();
    const totalMs = Date.now() - startTime;
    return {
      success: true,
      status: 200,
      responseBody: json,
      latencyMs: totalMs,
      ttftMs: totalMs,
      // Absent means absent (audit P8, 2026-12-10). This used to invent
      // {15, 25, 40} tokens, and the caller invented a different {20, 30} on
      // top — two fabricated defaults for the same missing fact. The streaming
      // path already records null when a provider reports nothing; the
      // non-streaming path now does the same instead of billing an estimate
      // nobody measured.
      usage: json.usage || null
    };
  } catch (err) {
    clearTimeout(timeoutId);
    detachClientAbort();
    const clientGone = requestSignal && requestSignal.aborted;
    return {
      success: false,
      status: clientGone ? 499 : 504,
      error: clientGone
        ? "Client disconnected"
        : (controller.signal.aborted ? "Request timed out" : (err?.message || "Upstream request failed")),
      latencyMs: Date.now() - startTime
    };
  }
}

export function executeWithFallback({
  candidates,
  requestBody,
  apiKey,
  metricsStore,
  fetchFn = fetch,
  baseUrl = "https://api.inferhub.dev/v1",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  firstByteTimeoutMs = DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  preCommitBudgetMs = DEFAULT_PRE_COMMIT_BUDGET_MS,
  startedAt = Date.now(),
  requestSignal = null,
  onStreamOutcome = null,
  maxAttempts = 10,
  stallTimeoutMs
}) {
  return (async () => {
    if (!candidates || candidates.length === 0) {
      throw new Error("No candidate providers available for routing.");
    }

    // Streaming goes through the splice executor: commit at the first upstream
    // byte, classify what is relayed, and splice the next candidate into the
    // SAME client stream whenever one ends without producing content.
    if (requestBody && requestBody.stream) {
      return executeStreamingWithSplice({
        candidates, requestBody, apiKey, metricsStore, fetchFn, baseUrl,
        timeoutMs, firstByteTimeoutMs, preCommitBudgetMs, startedAt, requestSignal, onStreamOutcome, maxAttempts,
        ...(stallTimeoutMs === undefined ? {} : { stallTimeoutMs })
      });
    }

    const errors = [];
    // Budget bookkeeping for the non-streaming path. The streaming executor
    // clamps each attempt to the budget that admitted it; this loop used to
    // accept preCommitBudgetMs and never read it, so two 25s timeouts ran
    // 50s against a 30s budget (live 2026-11-18/19, infered/auto).
    // Non-streaming pays for the whole ANSWER inside the attempt timeout:
    // fetch resolves on the last byte, so a 25s first-byte cap silently
    // truncates any long generation (measured 2026-12-10: a max_tokens:4000
    // request died 504 after three 25s cuts). Size the ceiling and the ladder
    // from the client's own output budget instead of the streaming default.
    //
    // A caller that TIGHTENS the budget tightens the whole ladder, not just
    // one attempt. An explicit 300ms budget must still bound all its retries.
    const tightenedBudget = preCommitBudgetMs < DEFAULT_PRE_COMMIT_BUDGET_MS;
    const sizedCeilingMs = nonStreamingTimeoutFor(requestBody, timeoutMs, preCommitBudgetMs);
    const attemptCeilingMs = tightenedBudget
      ? Math.min(preCommitBudgetMs, sizedCeilingMs)
      : sizedCeilingMs;
    const budgetMs = tightenedBudget
      ? preCommitBudgetMs
      : nonStreamingBudgetFor(attemptCeilingMs, preCommitBudgetMs);
    const remainingBudgetMs = () => budgetMs - (Date.now() - startedAt);
    let budgetCut = false;
    // Same contract as the streaming path: a 4xx from upstream is an account
    // verdict about the MODEL, not a flaky node — one refusal poisons every
    // remaining node of that model. Without this, a disabled model's whole
    // node list burns the retry budget one identical 403 at a time (live
    // 2026-11-09: raw flash spent 10 fetches on 10 identical refusals).
    const refusedModels = new Set();

    for (const [index, candidate] of candidates.entries()) {
      // Don't start new upstream attempts for a caller who already left,
      // or once the retry budget is spent (free plan: 50 subrequests/request —
      // a long order book must not be able to burn them all on one request).
      if (requestSignal && requestSignal.aborted) break;
      if (errors.length >= maxAttempts) break;
      if (refusedModels.has(candidate.modelId)) continue;
      if (remainingBudgetMs() <= 0) {
        budgetCut = true;
        break;
      }

      // Leave half the remaining time for a viable backup. A lone candidate
      // keeps its full answer allowance. Pin the candidate deadline ONCE so
      // a body repair cannot steal the backup's reservation.
      const hasBackup = errors.length + 1 < maxAttempts && candidates.slice(index + 1)
        .some(next => !refusedModels.has(next.modelId));
      const candidateDeadline = Date.now() + Math.min(attemptCeilingMs,
        remainingBudgetMs() / (hasBackup ? 2 : 1));

      // One body repair per candidate: a 400 that names a field is upstream
      // telling us what it disliked, not that the model is broken. Retry the
      // same candidate once without that field before branding it refused.
      // The timeout is recomputed per call so neither the first try nor the
      // repair can outlive the budget that admitted the candidate.
      const attempt = (body) => {
        const leftMs = Math.min(remainingBudgetMs(), candidateDeadline - Date.now());
        if (leftMs <= 0) return null;
        return executeCandidateRequest({
          candidate,
          requestBody: body,
          apiKey,
          fetchFn,
          baseUrl,
          // The p90 clamp describes TIME TO FIRST BYTE and is meaningless for
          // a call that waits for the whole body, so non-streaming uses the
          // ceiling directly rather than attemptTimeoutFor().
          timeoutMs: leftMs,
          requestSignal
        });
      };
      let result = await attempt(requestBody);
      if (!result) break;
      if (!result.success) {
        const repaired = repairBodyFor(requestBody, result.status, result.error);
        if (repaired) {
          // A late repair cannot take the backup's share. Keep the first
          // failure for the ledger if no candidate time remains.
          result = await attempt(repaired) || result;
        }
      }

      if (result.success) {
        // No invented tokens (audit P8): a provider that reports no usage
        // leaves the ledger's token and cost columns empty, exactly as the
        // streaming path does. Zeros are honest; 20/30 was a guess wearing a
        // measurement's clothes.
        const usage = result.usage || null;
        const promptTokens = Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : null;
        const completionTokens = Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : null;
        const measured = promptTokens !== null && completionTokens !== null;

        const official = getOfficialPrice(candidate.modelId);
        const spot = candidate.quote || { prompt: candidate.blendedPrice, completion: candidate.blendedPrice };

        const costUsd = measured
          ? Number((((promptTokens / 1e6) * (spot.prompt || 0.1)) +
                    ((completionTokens / 1e6) * (spot.completion || 0.1))).toFixed(7))
          : null;
        const officialCostUsd = measured
          ? Number((((promptTokens / 1e6) * official.prompt) +
                    ((completionTokens / 1e6) * official.completion)).toFixed(7))
          : null;

        recordSample(metricsStore, candidate.providerId, candidate.modelId, {
          latencyMs: result.latencyMs || 250,
          ttftMs: result.ttftMs || 150,
          success: true,
          savingsPct: candidate.savingsPct,
          costUsd
        });

        if (measured) {
          recordUsage(metricsStore, {
            modelId: candidate.modelId,
            providerId: candidate.providerId,
            promptTokens,
            completionTokens,
            costUsd,
            officialCostUsd,
            reason: candidate.isPrimary ? "primary-model" : "budget-fallback"
          });
        } else {
          recordUsage(metricsStore, {
            modelId: candidate.modelId,
            providerId: candidate.providerId,
            promptTokens: 0,
            completionTokens: 0,
            costUsd: 0,
            officialCostUsd: 0,
            usageMissing: true,
            reason: candidate.isPrimary ? "primary-model" : "budget-fallback"
          });
        }

        return {
          ...result,
          selectedCandidate: candidate,
          attempts: errors.length + 1,
          failoverErrors: errors
        };
      } else {
        recordSample(metricsStore, candidate.providerId, candidate.modelId, {
          latencyMs: result.latencyMs || timeoutMs,
          ttftMs: result.latencyMs || timeoutMs,
          success: false,
          error: result.error
        });

        errors.push({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          status: result.status,
          latencyMs: result.latencyMs ?? null,
          error: result.error
        });
        if (MODEL_SCOPED_OPEN_STATUSES.has(result.status)) {
          refusedModels.add(candidate.modelId);
        }
      }
    }

    if (requestSignal && requestSignal.aborted) {
      return {
        success: false,
        status: 499,
        error: "Client disconnected before completion.",
        selectedCandidate: candidates[0],
        attempts: errors.length,
        failoverErrors: errors
      };
    }

    budgetCut ||= remainingBudgetMs() <= 0;

    // Same verdict as the streaming path, from the same pure function: a
    // timeout-only chain is a gateway timeout (504), not a dry book (503),
    // and a chase the budget cut short says so instead of blaming capacity.
    const verdict = classifyExhaustion({
      errors,
      attempts: errors.length,
      elapsedMs: Date.now() - startedAt,
      budgetCut,
      maxAttempts
    });
    return {
      success: false,
      status: verdict.status,
      error: verdict.message,
      selectedCandidate: candidates[0],
      attempts: errors.length,
      failoverErrors: errors
    };
  })();
}

/**
 * Chain-level fallback policy, data-driven from catalog.CHAIN_FALLBACKS.
 * Two honest passes, no loops: rank the entry chain; if it prices out
 * entirely or every candidate fails upstream, retry exactly once with the
 * declared fallback chain. Attempts are summed across passes so telemetry
 * never undercounts what actually happened.
 *
 * @param {object} args
 * @param {string} args.requestedModel - entry model/chain name as requested
 * @param {function} args.rank - (model) => ranked candidates
 * @param {function} args.execute - (candidates) => executeWithFallback result
 * @returns {Promise<{result: object, candidates: Array, fallbackChain: string|null}>}
 */
export async function executeWithChainFallback({ requestedModel, rank, execute }) {
  const fallbackName = CHAIN_FALLBACKS[requestedModel] || null;

  let candidates = rank(requestedModel);
  let fallbackChain = null;

  // Entry chain priced out entirely under the current constraints —
  // give the declared fallback chain a chance to rank candidates.
  if (candidates.length === 0 && fallbackName) {
    fallbackChain = fallbackName;
    candidates = rank(fallbackName);
  }

  if (candidates.length === 0) {
    return { result: { success: false, attempts: 0 }, candidates, fallbackChain };
  }

  let result = await execute(candidates);

  if (!result.success && fallbackName) {
    const fbCandidates = rank(fallbackName);
    if (fbCandidates.length > 0) {
      const primaryAttempts = result.attempts || 0;
      const primaryErrors = result.failoverErrors || [];
      const fbResult = await execute(fbCandidates);
      if (fbResult.success) {
        result = fbResult;
        result.attempts = primaryAttempts + (fbResult.attempts || 1);
        // Merge, do not replace (audit P6): the primary rung's failures are
        // real attempts against real models, and dropping them because a later
        // rung answered under-counts the ledger — the demotion logic then sees
        // a model that failed only as a model that was never tried. The
        // both-failed branch below always merged; this one did not.
        result.failoverErrors = [...primaryErrors, ...(fbResult.failoverErrors || [])];
        fallbackChain = fallbackName;
        candidates = fbCandidates;
      } else {
        // BOTH passes failed: the whole story is attempts and errors from
        // each pass, merged — replacing the first result would silently
        // undercount what actually happened (audit: telemetry merge).
        result = {
          ...fbResult,
          attempts: primaryAttempts + (fbResult.attempts || 0),
          failoverErrors: [...primaryErrors, ...(fbResult.failoverErrors || [])],
          fallbackTried: fallbackName
        };
        candidates = fbCandidates;
      }
    }
  }

  return { result, candidates, fallbackChain };
}
