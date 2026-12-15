import { untilAborted, withinDeadline } from "./deadline.js";

export const CANARY_MAX_TOKENS = 160;
export const CANARY_TIMEOUT_MS = 12_000;
const MAX_BODY_BYTES = 32 * 1024;
const TOOL = "record_fixture";
const tool = { type: "function", function: { name: TOOL, description: "Copy the three values verbatim. No action is executed.",
  parameters: { type: "object", additionalProperties: false, required: ["ticket", "revision", "dry_run"],
    properties: { ticket: { type: "string" }, revision: { type: "integer" }, dry_run: { type: "boolean" } } } } };

async function readSmallBody(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("missing response body");
  const decoder = new TextDecoder();
  let text = "", bytes = 0, done = false;
  try {
    for (;;) {
      const part = await untilAborted(signal, () => reader.read());
      if (part.done) { done = true; return text + decoder.decode(); }
      bytes += part.value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new Error("oversized canary response");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function checkTool(text, stream, modelId, modelHeader, expected) {
  const calls = new Map();
  let finish, done = false, identity = modelHeader === modelId, frames = 0;
  if (modelHeader && !identity) return "identity_mismatch";
  // Frames can split a single name or arguments string across several deltas.
  const data = stream ? text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/)
    .filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")).filter(Boolean) : [text];
  for (const frame of data) {
    if (frame.trim() === "[DONE]" && stream) { done = true; continue; }
    const obj = JSON.parse(frame);
    if (!obj || obj.error || done || !Array.isArray(obj.choices) || obj.choices.length > 1) return "protocol_error";
    const label = obj.model;
    if (label === modelId) identity = true;
    else if (typeof label === "string" && label !== modelId.split("/").at(-1)) return "identity_mismatch";
    const choice = obj.choices[0];
    if (!choice) continue; // Usage-only SSE frame.
    frames += 1;
    finish = choice.finish_reason ?? finish;
    for (const [i, item] of ((stream ? choice.delta : choice.message)?.tool_calls ?? []).entries()) {
      const index = item.index ?? i;
      if (item.type && item.type !== "function") return "bad_tool_call";
      const call = calls.get(index) ?? { name: "", args: "" };
      call.name += item.function?.name ?? "";
      call.args += item.function?.arguments ?? "";
      calls.set(index, call);
    }
  }
  if (!identity) return "unverified_identity";
  if (!frames || finish === "length" || (stream && !done && finish !== "tool_calls")) return "protocol_error";
  const [call] = calls.values();
  if (calls.size !== 1 || call?.name !== TOOL) return "bad_tool_call";
  try {
    const args = JSON.parse(call.args);
    return args && Object.keys(args).length === 3 && args.ticket === expected.ticket &&
      args.revision === expected.revision && args.dry_run === true ? "ok" : "bad_tool_call";
  } catch { return "bad_tool_call"; }
}

/** One synthetic exact-model request. Never uses user prompts, executes tools, or retries. */
export async function probeTool(env, { modelId, bid, stream }, fetchFn = fetch, { timeoutMs = CANARY_TIMEOUT_MS, signal } = {}) {
  const start = Date.now();
  const expected = { ticket: `AUTO-${crypto.randomUUID().slice(0, 8)}`, revision: stream ? 41 : 42, dry_run: true };
  let status = null;
  const base = (env.INFERHUB_BASE_URL || "https://api.inferhub.dev/v1").replace(/\/$/, "");
  try {
    const outcome = await withinDeadline(timeoutMs, signal, async child => {
      // workerd supports manual, not error. Reject 3xx below without
      // sending the bearer token to the redirect destination.
      const response = await fetchFn(`${base}/chat/completions`, { method: "POST", redirect: "manual", signal: child,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.INFERHUB_API_KEY}`,
          "x-max-output-price": String(bid) },
        body: JSON.stringify({ model: modelId, stream, max_tokens: CANARY_MAX_TOKENS,
          tool_choice: "auto", tools: [tool], messages: [{ role: "system", content: "Dry run. Reply only with one record_fixture call." },
            { role: "user", content: `Call record_fixture for ticket ${expected.ticket}, revision ${expected.revision}, dry_run true.` }] }) });
      status = response.status;
      if (status !== 200) {
        void response.body?.cancel().catch(() => {});
        return { verdict: `http_${status}` };
      }
      const labels = [response.headers.get("x-inferhub-model"), response.headers.get("x-upstream-model")].filter(Boolean);
      if (labels.some(label => label !== modelId) ||
          (stream && !response.headers.get("content-type")?.includes("text/event-stream"))) {
        void response.body?.cancel().catch(() => {});
        return { verdict: labels.some(label => label !== modelId) ? "identity_mismatch" : "protocol_error" };
      }
      return { verdict: checkTool(await readSmallBody(response, child), stream, modelId, labels[0], expected) };
    });
    return { ...outcome, status, ms: Date.now() - start };
  } catch (e) {
    const verdict = status === 429 ? "http_429" : e?.name === "TimeoutError" ? "timeout" : status === 200 ? "protocol_error" : "transport";
    return { verdict, status, ms: Date.now() - start };
  }
}
