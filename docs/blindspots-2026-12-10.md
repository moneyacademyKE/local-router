# Router blindspots — measurements that never reach a decision

Audit date: 2026-12-10, 20:30 EAT (17:30 UTC). Tree at `08c49ab`, clean.
Every number below comes from the local door's own ledger (30,453 attempts,
47,855 decisions) or from reading the committed source. Nothing here is
inferred from memory.

The species being hunted: a measurement that exists but never reaches the
decision it was built for, verified on a surface that is not the one serving.
That is exactly what produced the `p90Ms` whitelist bug and the non-streaming
25s cap on 2026-12-10. These are the next instances of it.

---

## P1 — No deadline after the first byte. Two requests hung for 72 minutes.

**Severity: high. Proven by the ledger, not by reading.**

The ledger holds two decisions that waited **4,313s and 4,306s** (72 minutes)
before ending `client_disconnected` (Dec 7 17:20 UTC, Dec 8 16:12 UTC).
Nothing in the router ended them; the client's own patience did.

Why:

- `stream.js:125` clears the abort timer the moment response **headers**
  arrive (`clearTimeout(timeoutId)` right after `await fetchFn(...)`).
- The only timer left is the first-chunk race in `readFirstUpstreamChunk`
  (`stream.js:64`), which covers exactly one chunk.
- The read loop `while (state === "continue") { await opened.reader.read() }`
  has **no timer at all**. An upstream that sends `: heartbeat` comments
  forever, or sends one chunk and then goes silent, holds the invocation open
  indefinitely.
- The same shape exists on the non-streaming path: `client.js` clears the
  timer after headers and then `await response.json()` is unbounded.

The pre-commit budget cannot save this: it is only checked *between*
candidates, and only `if (!firstCommitAt)`.

Consequence: a hung upstream burns a subrequest slot, CPU time, and the
client's connection. It is invisible in the unserved rate because the client
eventually gives up and the row lands as `client_disconnected`.

Fix shape: an **idle** deadline on every read (no bytes for N seconds → abort
and splice), plus a body deadline for non-streaming. One timer reset per
chunk is enough.

---

## P2 — The 25s ceiling makes the per-model timeout policy one-directional.

**Severity: high. Measured.**

`timeout.js:41`: `Math.max(MIN, Math.min(defaultTimeoutMs, p90 * 1.5))`. The
measurement can only ever *lower* a timeout. Any model whose working calls
take longer than 25/1.5 ≈ 17s is permanently cut at 25s, whatever its own p90
says.

Measured, last 7 days:

| Fact | Value |
|---|---|
| Successful attempts slower than 25s | 52 of 13,959 |
| Slowest successful call | 91s |
| `cb/glm-5.4` best calls | 28.7s, 29.4s, 31.8s, 44.1s, 47.1s, 86.0s |
| `cb/glm-5.4` p90 | 28.7s → ×1.5 = 43s → clamped to **25s** |

So every one of that model's successful calls sits above the ceiling that is
supposed to describe it. The module's own docstring names this failure —
"A model whose working calls take 20s gets cut at 25s on its slow tail, which
reads as a failure and feeds the health model a verdict about latency rather
than about the model" — and the `defaultTimeoutMs` cap reintroduces it.

Downstream: the health model records those timeouts as model failures and
demotes the member. The policy then measures its own cut as bad behaviour.

Fix shape: clamp against the **remaining pre-commit budget**, not a constant:
`min(p90 × 1.5, remaining budget)`.

---

## P3 — p90 of a small sample is the minimum, not the 90th percentile.

**Severity: medium. Measured, with a feedback trap.**

`health.js` selects the p90 rank with `CAST(cnt * 0.9 AS INTEGER)` — a floor.
For small `cnt` that rank is at or near the bottom of the sorted sample:

| Model | n | Router p90 | True p90 (ceil) |
|---|---|---|---|
| `cb/glm-5.4` | 4 | 28,731ms | 85,991ms |
| `az/` | 2 | 5,665ms | 6,620ms |

For n=2 the "p90" is literally the faster of the two calls. For n=4 it is the
third of four.

The trap: a newly tried model gets an under-stated p90 → a tight timeout → the
slow-but-working calls are cut → the failures feed the health model → the
member is branded unreliable and demoted. New members are punished for being
new, and the measurement that would have protected them is the thing cutting
them.

Fix: `CAST(cnt * 0.9 + 0.999 AS INTEGER)`, clamped to `MIN(cnt, ...)`.

---

## P4 — Session identity is content-derived, so the breaker is shared between unrelated clients.

**Severity: medium. Code-level; the docstring is now wrong.**

`session.js` derives the session id from the **first user message**
(512 chars, whitespace-normalised) when no header is sent — 99.91% of traffic.
Its docstring still says: "this is a grouping key, not a security boundary —
collisions cost a shared model pin, **nothing more**."

That was true when it was written. The breaker (`breaker.js`) now keys on the
same id. Collisions now cost a **shared 429**: one client failing three times
on a common opening ("hi", or a cron's fixed first prompt) refuses every other
client whose first message matches, for 60s and doubling.

That is cross-client interference, and a cheap amplifier: during any partial
outage, every client sharing a popular prompt prefix lands in one breaker.

Fix shape: key the breaker on a client-derived id (`X-Session-ID`, else
IP+UA), or namespace the key (`breaker:<session>` vs `pin:<session>`) so a pin
collision stays as harmless as the docstring claims.

---

## P5 — One 429 on an 8-token probe demotes the chain's best model for up to two hours.

**Severity: medium-high. Live evidence of the trigger.**

`classifyQuotaProbe` treats **any** 429 as quota. `withQuotaHealth` accepts
quota data up to two hour-buckets old, and `applyQuotaHealth` moves a
condemned member to the **tail** of the served chain.

Live trigger, today 16:09 UTC: `cb/deepseek-v4.1-flash` answered
`429 capacity_saturated — 23992 of 30654 providers for this model are out of
quota`. The chain's biggest worker (70% of real traffic) can be marked
`saturated` by one rate-limited 8-token probe and sit at the tail for up to
two hours.

The feedback loop: peak load → probe gets 429 → the busiest model is demoted →
load concentrates on the rest → more 429s. The demotion is aimed exactly at
the moment the chain is under strain.

Note the disagreement: the executor deliberately does **not** treat 429 as
model-scoped (`MODEL_SCOPED_OPEN_STATUSES` = 400/401/403/404) and keeps
retrying other nodes; the probe condemns the whole model on one sample. Two
components, opposite verdicts, same status code.

Fix shape: require 2+ consecutive quota verdicts, or distinguish
`rate_limit` from `capacity_saturated` in the probe classification.

---

## P6 — A chain-fallback success drops the primary pass's failures from the ledger.

**Severity: low-medium. Code-level; blast radius is one legacy product.**

`client.js`, `executeWithChainFallback`:

```js
if (fbResult.success) {
  result = fbResult;
  result.attempts = primaryAttempts + (fbResult.attempts || 1);
  // failoverErrors NOT merged
}
```

The both-failed branch explicitly merges `failoverErrors`; the
fallback-success branch does not. So the attempt ledger never sees the models
that failed in the primary pass — health under-counts failures precisely for
the traffic that needed a rescue.

Only `infered/astra-budget → infered/glm-budget` declares a fallback today, so
the damage is contained to one legacy product.

---

## P7 — `max_price` is not a ceiling on the cascade products.

**Severity: medium (promise vs behaviour).**

`pareto.js`:

```js
const ladder = maxFallbackPrice !== null
  ? [maxFallbackPrice, Infinity]
  : DEFAULT_BUDGET_LADDER;   // [0.50, Infinity]
```

The last rung is unbounded. A caller passing `max_price: 0.10` is served at
**any** price once the cheap rungs are dry. Only the three market chains
(`auto`, `auto-budget`, `auto-plus`) enforce a hard bid; the cascade products
treat the number as a first preference.

It is visible (`x-infered-budget-tier: unconstrained-fallback`) but it is not
what "max price" means to a caller, and the decision row records the caller's
number as `budget_cap` while the serve may be far above it — so cost telemetry
understates the overspend.

---

## P8 — Fabricated usage when an upstream omits it.

**Severity: low today, one upstream change from high.**

`client.js` invents token counts in two places, with two different constants:

```js
usage: json.usage || { prompt_tokens: 15, completion_tokens: 25, total_tokens: 40 }
const usage = result.usage || { prompt_tokens: 20, completion_tokens: 30 };
```

Those invented numbers are then billed (`costUsd`) and written to the ledger.
Currently invisible because sellers always send usage — **0 of 1,553 served
decisions in 24h had a null cost** — but the ledger would quietly record a
guess as measurement the day an upstream stops sending it.

Also note: the non-streaming path does **not** stamp `cost` into the response
(`usagecost.js` only rewrites SSE frames). It is correct today only because
the seller supplies `cost`; if it ever stops, the client falls back to its own
table and the 100x overcharge returns on exactly that path.

---

## P9 — A D1 failure silently disables the entire ranking, and no alert covers it.

**Severity: medium. Code-level; the failure mode is fail-open into worse service.**

`loadHealth` ends with `catch { return null; }` (`health.js:218`), and
`withValueOrder` ends with `catch { return snapshot; }` (`auto.js:329`). Both
are deliberate — observability must never break routing — but the effect is
that **every measured demotion disappears at once**: no tiers, no streak, no
vendor verdict, no account-refusal skip. The chain serves in build order, so
the head is whatever the market sorted first, dead members included.

`aggregateVendors` has the same shape (`vendor.js:91`, `catch { return {}; }`),
so the relay demotions vanish independently.

Nothing counts this. The health alert job reads the unserved rate from
`routing_decisions`; a chain that has quietly lost its ranking still *serves*,
just worse, so the alert stays silent. The only trace is a
"no proven member" warning inside the diagnostics payload — which nobody polls.

Fix shape: record `healthUnavailable: true` on the served snapshot, and have
`alert-check.bb` fail loudly when it sees it.

---

## The structural lesson

`pareto.js` rebuilds each candidate from a field whitelist. Of the eight
measurements `applyValueRanking` attaches, exactly **one** (`p90Ms`) is
carried. The other seven (`valueTier`, `streak`, `reliability`, `thinBook`,
`measuredAttempts`, `cooling`, `stalled`) exist only in the diagnostics
payload.

That is correct **today**, because the serve path consumes them as *order*,
not as fields. It is also a trap: the next serve-time decision that reads one
of those fields will read `undefined` and fail silently — which is precisely
the p90 bug, one level up. Either carry them all, or have `rankCandidates`
assert that nothing it needs is missing.

---

## Ranked shortlist

| # | Blindspot | Severity | Evidence |
|---|---|---|---|
| P1 | No deadline after first byte | high | 2 requests held 4,313s / 4,306s |
| P2 | 25s ceiling defeats the p90 policy | high | 52 slow successes; glm-5.4's whole envelope |
| P3 | p90 of small n = the minimum | medium | n=4 → 28.7s vs 86.0s |
| P5 | One 429 demotes the best model 2h | medium-high | live 429 at 16:09 today |
| P9 | D1 failure disables ranking, silently | medium | loadHealth/vendor catch → null |
| P4 | Breaker shared across clients | medium | content-derived session id |
| P7 | `max_price` not a ceiling on cascades | medium | ladder ends at Infinity |
| P6 | Fallback success loses primary failures | low-medium | client.js merge asymmetry |
| P8 | Fabricated usage on omission | low today | two different invented defaults |
