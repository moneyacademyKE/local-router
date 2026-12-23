# ADR 0008: Refresh Auto health on the scheduler, not on a cache miss

**Status:** Accepted for implementation, 23 December 2026. [Issue #8](https://github.com/moneyacademyKE/local-router/issues/8) · `bk-589e`

## Context

When `auto-health` expired or D1 failed to return it, each Auto lookup could run five queries against attempt history, publish a snapshot and prune old attempts. Simultaneous lookups repeated this work on the same database. An isolate-local lock would not coordinate separate Workers.

## Decision

Use the existing half-hour heartbeat and `auto_chain_snapshot` table. The scheduler claims the half-hour in the health row's `hour` column, retaining the prior payload. Only a writer still holding that tick can publish. All three Auto lanes share the result. Four daily queries use the existing timestamp index. Vendor evidence and retention keep their seven-day window.

Requests read health by primary key. The payload's `computedAt`, not the claim, determines freshness. On a missing, expired or invalid measurement, keep market order and expose `healthDegraded`. A fresh measurement with zero attempts is different: it supplies neutral value ranking. The deployment cache reset leaves the health row intact.

## Consequences and checks

A failed refresh can leave ranking degraded until the next tick. Quota probes continue. Normal decision and attempt logging, market refreshes, and the optional tool failure check are unchanged. No new database, queue or migration is needed.

In a migrated SQLite fixture, 12 concurrent lookups with a current market and expired health went from 132 SQL statements to 48; statements touching attempt history fell from 72 to zero. These are not Cloudflare usage totals. See the [operator checks](../playbook.md#auto-health-and-d1-load) for production verification.
