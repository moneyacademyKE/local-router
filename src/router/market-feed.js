import { untilAborted, withinDeadline } from "./deadline.js";
import { ingestInferHubModelsResponse } from "./pricing.js";

export const CATALOG_TIMEOUT_MS = 5000;
export const ROUTING_READ_TIMEOUT_MS = 1000;

export async function readMarketModels(fetchFn, baseUrl, apiKey, signal) {
  const response = await untilAborted(signal, () => fetchFn(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` }, signal
  }));
  if (!response.ok) throw new Error(`Market refresh failed (${response.status})`);
  const data = await untilAborted(signal, () => response.json());
  if (!Array.isArray(data) && !Array.isArray(data?.data)) throw new Error("Invalid market response");
  return data;
}

/** A quote is not permission to use it. Join the management catalog's
 * upstream and model switches by `prefix/upstreamModelId`. An explicit off
 * wins; a missing row or incomplete positive evidence remains unknown. */
export function accountEnabledFromCatalog(catalog) {
  const upstreams = Array.isArray(catalog) ? catalog : catalog?.data;
  if (!Array.isArray(upstreams)) return {};
  const state = {};
  for (const upstream of upstreams) {
    const prefix = upstream?.prefix;
    if (!prefix || !Array.isArray(upstream?.models)) continue;
    const upstreamOff = upstream.enabled === false || upstream.upstreamDisabled === true;
    const upstreamOn = upstream.enabled === true && upstream.upstreamDisabled === false;
    for (const model of upstream.models) {
      const name = model?.upstreamModelId;
      if (!name) continue;
      const modelOff = model.enabled === false || model.modelDisabled === true;
      const modelOn = model.enabled === true && model.modelDisabled === false;
      if (upstreamOff || modelOff) state[`${prefix}/${name}`] = false;
      else if (upstreamOn && modelOn) state[`${prefix}/${name}`] = true;
    }
  }
  return state;
}

/** The account catalog, read only when the deployment names it.
 *
 * It is a management endpoint: an inference-only key cannot read it, and it
 * lives on a different host than the inference API. So the URL is explicit
 * config (`INFERHUB_CATALOG_URL`), never derived from the market base URL and
 * never assumed to be reachable — an unset or failing catalog leaves every
 * model UNKNOWN, which is the behaviour this router already had. */
export async function readAccountCatalog(fetchFn, url, apiKey, signal) {
  if (!url) return null;
  const response = await untilAborted(signal, () => fetchFn(url, {
    headers: { Authorization: `Bearer ${apiKey}` }, signal
  }));
  if (!response.ok) throw new Error(`Account catalog unavailable (${response.status})`);
  return untilAborted(signal, () => response.json());
}

/** Warm the ordinary quote cache without changing it on a failed refresh. */
export async function syncLiveInferHubQuotes(priceCache, baseUrl, apiKey) {
  try {
    const data = await withinDeadline(CATALOG_TIMEOUT_MS, null, signal => readMarketModels(fetch, baseUrl, apiKey, signal));
    ingestInferHubModelsResponse(priceCache, data);
    const now = Date.now();
    priceCache.lastSyncOkAt = now;
    priceCache.lastSyncFailure = null;
    const arr = Array.isArray(data) ? data : data.data;
    priceCache.lastSyncRaw = {
      at: now, total: arr.length, withPricing: arr.filter(m => m && m.pricing).length,
      astraEntry: arr.find(m => /astra/i.test(m?.id || "")) || null,
      ids: arr.slice(0, 50).map(m => m?.id)
    };
  } catch (e) {
    priceCache.lastSyncFailure = String(e?.message || e).slice(0, 200);
  }
}
