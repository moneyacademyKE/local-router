/**
 * /v1/models — the product surface, and the build marker the deploy gate
 * reads.
 *
 * Only declared chain products are listed. Unknown names still route to the
 * default chain; raw catalog models remain requestable by ID.
 *
 * `build` is which binary answered. The deploy gate compares it to the git
 * sha wrangler --define injects, so a version-propagation race cannot pass a
 * blind product-list check: identical products between builds let the OLD
 * version rebuild the cache rows after a bust (2026-11-29). Local dev
 * answers "local".
 */

import { VIRTUAL_ALIASES } from "../router/catalog.js";
import { jsonResponse } from "../router/telemetry.js";

export function modelsResponse() {
  const data = Object.keys(VIRTUAL_ALIASES).map(alias => ({
    id: alias,
    object: "model",
    created: 1700000000,
    owned_by: "infered-virtual",
    permission: [],
    root: alias,
    parent: null
  }));

  return jsonResponse({
    object: "list",
    data,
    build: typeof BUILD_ID !== "undefined" ? BUILD_ID : "local"
  });
}
