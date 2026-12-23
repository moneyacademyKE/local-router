# ADR 0007: Rank Auto by account enablement first

**Status:** Accepted, 23 December 2026

**Tracking:** [Issue #7](https://github.com/moneyacademyKE/local-router/issues/7), `bk-1acc`

## Context

InferHub's `/v1/models` quotes a market, but does not report whether a model's upstream and model switches allow the account to use that quote. Model access is also not seller availability: an enabled model can still exhaust its sellers or exceed the bid.

## Decision

For discovered Auto chains, join the configured InferHub account catalog to the existing market refresh by `prefix/upstreamModelId`. An explicit off switch at either level yields `accountEnabled: false`. Both levels must explicitly be on to yield `true`. Missing or incomplete evidence stays absent.

Inspection and serving use the same order: enabled, unknown, then disabled. Availability, measured rank and lead or reserve promotion still apply within those groups. This is an ordering rule, not a permanent ban; existing refusal handling and the all-unavailable recovery path still apply.

The catalog read runs in parallel with quotes within the existing refresh and times out first. A successful quote refresh still works without the catalog. Store the result in the same D1 snapshot, not a second cache. Configure `INFERHUB_CATALOG_URL` only for a trusted endpoint because the worker sends it the InferHub key. Inference-only keys may not have management access.

## Alternatives

Using only `/v1/models` would equate a quote with access. Requiring the management API before every request would turn an optional signal into an availability dependency. Neither is needed to order candidates correctly.

## Verification

Worker and router regressions cover all three states, serving order, reserve and tool promotions, and a catalog timeout during a cold refresh. See the [operator playbook](../playbook.md#3-model-catalog-current-9-products) for snapshot inspection.
