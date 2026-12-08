# Session circuit breaker

The router has always had a per-request retry budget (`maxAttempts`) and no
memory of a client that keeps failing. On 2026-12-07 one fingerprint session
(`fp-5cd5dd96fb08d9f8`) retried every 18 seconds into a dead relay for seven
hours: **1,290 requests, each burning its full 10-model ladder at 8ms per
attempt — 12,904 dead upstream attempts, zero content.** Nothing in the
system ever told that client to back off.

`src/router/breaker.js` is that memory. It is deliberately narrow.

## The rule

| Event | Effect |
|---|---|
| Unserved request that burned ≥1 upstream attempt | `consecutive_failures += 1` |
| Third consecutive failure | trip: `tripped_until = now + cooldown(trips)` |
| Request while tripped | **429** + `Retry-After`, `attempts = 0`, no upstream fetch |
| Cooldown expires | the next request is admitted normally (implicit probe) |
| Probe fails | re-trip immediately with a **doubled** cooldown |
| Any served request | delete the row — one success erases the breaker |

Cooldown: 60s, 120s, 240s, 480s, capped at 15 minutes. The failure count is
**sticky across cooldowns**, which is the whole point: without it, a session
that fails every probe would buy a fresh 10-attempt ladder every 60 seconds
(≈12,600 attempts over seven hours — the storm again). With it, the same
session costs ~30 probes / ~300 attempts.

`countsAgainstBreaker(result)` is the gate: `success !== true && attempts > 0`.
A malformed request (400, `attempts = 0`) is the caller's bug and never slows
the caller down.

## State

- L1: `cacheStore.breakers` (per isolate, bounded at 1000 entries).
- L2: D1 `session_breakers` (migration `0005`), written through
  `ctx.waitUntil` so the response never waits on it.
- Every D1 failure degrades silently to memory-only, exactly like session
  pins: observability must never break routing.

## Observability

A refusal writes one `routing_decisions` row with `attempts = 0` and
`error = 'session_breaker_open'`, so `unserved` counts can finally be split
into "the chain was dry" and "this client was told to wait". The breaker row
itself (`consecutive_failures`, `trips`, `tripped_until`) is the audit trail.

## Verified live (local door, 2026-12-08 04:21 EAT)

```
request 1  ali/qwen4-max  503  1.21s  attempts=3
request 2  ali/qwen4-max  503  1.19s  attempts=3
request 3  ali/qwen4-max  503  1.21s  attempts=3   -> trips (failures=3)
request 4  ali/qwen4-max  429  0.02s  attempts=0   Retry-After: 57
request 5  ali/qwen4-max  429  0.02s  attempts=0
probe +75s infered/glm-budget 200 3.6s  -> row deleted
```

Three failures cost 9 upstream attempts; the following refusals cost none.
