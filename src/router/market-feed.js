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
