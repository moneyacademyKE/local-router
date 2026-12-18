# `infered/auto`

> Three market chains share this document and one mechanism: `infered/auto` ($1.00/M output bid), `infered/auto-budget` ($0.50/M output bid), and `infered/auto-plus` ($1.50/M output bid, owner 2026-12-03). Since 2026-11-27 **the first two discover their members** (owner directive, 16:42 EAT: "do the same for the auto model"): membership is whatever the live feed quotes inside the bid that carries an intelligence score, re-read every five minutes, and the served order is measured. `auto-plus` is the same product with a higher ceiling. `infered/auto` was owner-declared (`cx/gpt-6.2-sol` → `ali/qwen4-max` → `zai/glm-5.4`) from 2026-11-21 to 2026-11-27; before that it ranked a scored pool (commit `def6658`). The longer sections below that describe that eight-model roster, a `priority` sort, hourly refresh, or the exclusion of thin books describe the chain as it was — the mechanism notes they sit in (staleness, quota health, the bid on every attempt, cache-aware pricing) still hold exactly.

The `infered/` prefix is a namespace, not part of the product: a request naming `auto` resolves to this same chain. Every alias that omits the prefix (`auto`, `glm-budget`, `astra-budget`, `solterra`, …) is canonicalised to its `infered/` form before routing, so a client cannot silently land on the default cascade by leaving the prefix off. Raw model ids and unknown names keep their existing path — an unknown name still resolves to the default `infered/glm-budget` chain.

`infered/auto` has no member list. A request naming it buys the best measured value the market offers under $1.00/M output: every text model the feed quotes inside the bid that carries an intelligence score is a candidate, re-read every five minutes, ranked by the value score below. At 16:47 EAT on 2026-11-27 the live door served 75 candidates. Two facts worth knowing from that read, one since corrected: `zai/glm-5.4` — the one declared member that was actually answering — was **not** a candidate that day, because no board or recorded score named it and no score was invented; since the version priors of 2026-11-29 (below) it enters at glm-5.3's score plus a step. `cx/gpt-6.2-sol` returns as an ordinary candidate whenever its asks sit under the bid, while `ali/qwen4-max`'s asks were over the bid at that moment. `ag/gemini-4-argon` remains excluded by owner directive (2026-11-11); a test pin keeps it out of every market chain.

## `infered/auto-budget` (2026-11-27)

The second market chain, built for "the highest intelligence per dollar under $0.50/M output" (owner directive 2026-11-25). Since 2026-11-27 it has **no member list**: membership is whatever the live feed offers inside its parameters, re-read every five minutes. It is the same mechanism as `infered/auto` — snapshot, stale serving, quota health, cache-aware pricing, a bid on every attempt — with different data. Both chains are plain data in `src/router/chains.js`.

| | `infered/auto` | `infered/auto-budget` |
|---|---|---|
| Members | discovered: every text model quoted inside the bid that has an intelligence score | discovered: the same rule |
| Order | measured: re-sorted at serve time | measured: re-sorted at serve time |
| Output bid | $1.00/M | $0.50/M, hard for every member (no ceiling exemption) |
| Refresh | every 5 minutes | every 5 minutes |
| D1 rows | `auto`, `auto-quota` | `auto-budget`, `auto-budget-quota` |
| Inspect | `GET /v1/auto` | `GET /v1/auto-budget` |

## `infered/auto-plus` (2026-12-03)

The third market chain: the same discovery, under **$1.50/M output** (owner: "a higher auto tier for offers below $1.5"). It is not a new router. `src/router/chains.js` adds one row; the snapshot, ranking, bid header, and inspect endpoint are the ones `auto` already uses.

| | `infered/auto` | `infered/auto-plus` |
|---|---|---|
| Output bid | $1.00/M | $1.50/M, hard, an ask exactly at $1.50 is inside |
| D1 rows | `auto`, `auto-quota` | `auto-plus`, `auto-plus-quota` |
| Inspect | `GET /v1/auto` | `GET /v1/auto-plus` |

A model priced between $1.00 and $1.50 can enter `auto-plus` and stays out of `auto`. Argon stays out. There is no chain fallback: a fallback could serve above $1.50.

**Who gets in.** A feed entry is a candidate when it has a book, its output is text, its family has an intelligence score, and the owner has not excluded that family. `ag/gemini-4-argon` stays out (owner directive 2026-11-11). Image models and the feed's unpriced canonical ids are skipped. A model quoted inside the bid with **no score is not a candidate and not an exclusion**: it is listed under `unscored`, cheapest first, because the only thing keeping it out is a missing number. No score is invented — the one exception is the declared version prior below, which is marked `version-prior` in the payload and never masquerades as a measurement.

**Where the scores come from.** `src/router/intelligence.js` reads the public Artificial Analysis board (models.fru.dev, no key) at most twice a day into its own D1 row, `auto-intelligence`, and serves the last board it read when the site is down. A feed id and a board entry join by exact match on a normalised family key, so two sellers of one model share one score. Behind the board are the eight scores this repo recorded on 2026-11-10/11. A model on neither list has no score.

Since 2026-11-29 the row also carries **five supporting boards** (Epoch ECI, ARC-AGI-2, Epoch GPQA, LMArena WebDev, LMArena Text, all from models.fru.dev), which cover families the Artificial Analysis index does not name. A supporting board never overrides an index score; it only fills a gap. Its number is first turned into a percentile of its own board, the index's own score distribution maps that percentile back onto the index scale, and the mapped scores are averaged with fixed weights (4, 2, 2, 1, 1) that mirror each board's rank agreement with the index (Spearman 0.97/0.95/0.86/0.89/0.65, measured 2026-11-29 on the shared families). A model whose family appears on no board is still unscored — one scale, no borrowing, no invention. On the first live check (2026-11-29) the blend gave 37 previously unscored models a score; `zai/glm-5.4` was not among them (no board names it) — it entered later the same day through the version prior below. A dead supporting board drops out of the blend; only the index itself is required.

**Version priors (2026-11-29, owner directive 15:04 EAT).** Behind the board, the blend and the recorded rows sits a fourth layer, declared rather than measured: "assume that every new model comes out better than its predecessor model thus glm-5.4 should always outrank glm-5.3 and so forth for other unranked models." A family nothing scores can still be ranked when another version of the same **series** carries a score: it inherits that sibling's number plus a 0.5 step on the index scale — a newer version above its predecessor, an older one below its scored successor, so a series orders monotonically. A series is the family with its version numbers removed, variant suffix kept: `glm-5.4` inherits from `glm-5.3`, never from `glm-5.3-flash`; `kimi-k2.7` borrows nothing from `kimi-k3.1-pro`; region, dating and tier suffixes (`-sg`, `-202605`, `-free`) keep their own series exactly as the exact-match join already treats them. Because this is policy, not measurement, every prior-scored member carries `scoreSource: "version-prior"` and its `anchor` in the inspect payload, and the day any board scores the family the real number replaces the prior. A series with no scored member at all still gets nothing: a missing score stays a gap rather than a guess.

**The order** is `valueScore = intelligence × reliability × speed ÷ effectiveBlended`, sorted in the value tiers of `src/router/health.js`: `proven` → `thin` → `cooling` → `unproven` → `stalled` → `unreliable` → `disproven` → `refused`. Members that have answered come first; a member whose newest attempts failed drops by how good its record is (see the failure-streak rule below), and a member whose relay is measured dead goes with the worst of them (see vendor demotion). With no attempt history it is pure intelligence per dollar, which can put the least intelligent member first when it is cheap enough — that is the point of the chain. `diagnostics.orderSource` reads `measured-value` for both chains. A discovered chain's inspect payload states `parameters`; neither chain states `declared`, because neither has a list to declare.

## Luna reserve and lead qualification (2026-12-15)

The three discovered Auto lanes share `oai/gpt-6-luna` as reserve. The primary local router qualifies lead models even when idle: the existing half-hour heartbeat runs at `:02` and `:32` EAT, refreshes the books and checks quota, then tries up to two eligible exact models across all lanes. Tool tests require a successful lightweight completion (HTTP 200) for that exact model at the lane's bid within the last hour. An unmeasured model, a refusal, throttling, or a newer inconclusive attempt cannot authorize a tool test. The cheap probes still rotate so models can qualify after recovery. One candidate is kept warm and one is explored when both groups exist. Each gets at most one streaming and one JSON dry-run tool call under the tightest lane bid at which it has both a quote and confirmed enablement. Each call allows 160 output tokens and 12 seconds; there are no retries, user prompts, or tool executions. A persisted claim prevents duplicate tool spending in a tick. Input price is a quote filter ($3/M), not an upstream-enforced input-price cap.

To lead, a model must score at least 45 and have three clean streaming/JSON pairs in distinct half-hours within the past six hours. Auto orders eligible leads by intelligence divided by effective blended price and worst time across those pairs. A relevant routed failure invalidates older pairs; a failed tool probe breaks the streak. Fresh refusal, quota pressure, and open circuits can still veto a lead. A stale market cannot authorize a promotion. Luna is next after the lead, or first when no lead qualifies; if Luna is unavailable, the remaining ranked alternatives are used. The advertised lane bids are ceilings, and a promoted model is attempted at no more than its tested output bid.

Inspect `/v1/auto`, `/v1/auto-budget`, or `/v1/auto-plus` for `primaryQualified`, `qualificationSource`, and `qualification` (timestamp, outcome, and pair count for the latest tick). The receipt is stored in `auto-tool-qualification-v2` in D1, independently of routed attempt counts. A stale or missing receipt is not proof the scheduler completed. To disable this policy on the local launcher, set `INFERED_AUTO_TOOL_QUALIFICATION=0` in its environment and restart it. With the flag off (the Cloudflare default), Auto uses the previous five-attempt/90%-success ranking or fresh `auto-chain-qualification-v1` live-trial evidence.

## Failure streaks outlive the cooldown clock (2026-12-10)

On 2026-12-10 `router-health-alert` reported that two members with **zero successes since 04:35 EAT** ranked 3rd and 4th of 158 and ate 50 of the 60s pre-commit budget before the live leader was even tried. Their 24-hour records were `cb/glm-5.3-flash` 9 ok / 58 fail and `zai/glm-5.3-flash` 8 ok / 58 fail: 22% reliability, both labelled `proven`.

The measurement already existed. `aggregateHealth` has always computed `streak` — consecutive failures at the tail of the attempt ledger — and `applyValueRanking` never read it. `cooling` was reachable only through `HEALTH_COOLDOWN_MS`, a 15-minute clock, so a dead member drifted back to `proven` simply by going quiet. **Quiet is not health**: a dead member goes quiet precisely *because* the chain stops reaching it, and the quiet period is the consequence of the failure, not evidence against it.

The streak now decides, and the member's **record** decides where it lands:

| Tier | Rank | Condition | Why there |
|---|---|---|---|
| `cooling` | ahead of `unproven` | answered ≥ half its attempts, newest attempt failed | value is measured and positive; it is off right now |
| `stalled` | behind `unproven` | answered < half its attempts, newest attempt failed | "might answer" beats "mostly does not, and just did not" |

Splitting them matters, and the first version got it wrong: demoting every streak into one band pushed `grok/grok-4.7` (69% reliable) to rank 36, behind 35 never-tried members, which would have made the tail worse than the bug. Two verdicts, one measurement.

The evidence floor is unchanged: a weak record needs only its newest observation, but a **strong** record needs `HEALTH_MIN_ATTEMPTS` consecutive failures before it drops, so one old failure on a 91%-reliable model stays history. A member with 3+ attempts and zero answers now reads `disproven` regardless of clock — the strongest verdict can no longer be masked by a recent failure timestamp. Each member carries `streak` and `stalled` in the inspect payload, so the verdict is auditable from the same JSON that ranked it.

Measured on the local door immediately after the change: `zai/glm-5.3-flash` 3 → 37, `cb/glm-5.3-flash` 4 → 38, while `grok-4.7` held 4th and the 94.6%-reliable leader kept the head.

**The ceiling** is the owner's. A request can tighten it with `X-Infered-Max-Price` and can never loosen it; an ask exactly at $0.50 is inside it. The chain has no fallback to another chain, on purpose: a declared fallback could serve above the ceiling. When nothing inside the bid is buyable, the request fails with `400` instead.

**Not cached.** Neither market chain is answered from the deterministic response cache: a cached reply would freeze one member's answer for a chain whose order is meant to move.

**The heartbeat** measures every chain every 30 minutes, one after the other, each probe under its own chain's bid. Of the existing twelve cheap probes per lane, one goes to the eligible model that served the most successful requests on that lane in the last two hours, and one to a distinct eligible fallback. The fallback prefers a fresh success at the same bid over an unconfirmed model; within either group, it prefers the configured reserve over other ranked candidates. Unused slots go back to rotation, which tests never-checked models first, then those checked longest ago. Refused models stay in rotation so they can recover without receiving user traffic. These slots only change which models get cheap checks; scheduled tool calls still require a fresh 200 for the exact model at the lane's bid.

## Vendor demotion (2026-12-04)

The attempt ledger measures a model id, and a model id names its **relay**: `cb/deepseek-v4.1-flash` is DeepSeek sold by `cb`. A relay that refuses everything it carries sinks every model behind it, and the per-model ledger cannot see that — each of its models looks merely untried or unlucky, so the chain keeps buying from it and keeps losing the attempt. On 2026-12-04 the local ledger held 17 relays with a perfect record of failure (`cmc` 274 attempts and 0 answers across 28 models, `ocg` 259/0, `cbcn` 170/0, `kiro` 72/0 …), and the chain's **fourth** choice on `infered/auto` was `kiro/claude-sonnet-5.5` — score 55, a relay that has never once answered.

A member whose relay is measured unreliable is therefore demoted into the `unreliable` tier, below `stalled` and above `disproven`. The relay is named by the id's first path segment, which for every scoped id in the market feed **is** the feed's own `owned_by` (276 of 276 agree), so the key is the relay of record rather than a guess; an alias id with no path has no relay and is never demoted. The verdict needs evidence: at least 8 attempts, failures spread over at least **2 distinct models** (one broken model is not a broken relay), and a raw success rate at or below 20%. A member that is itself disproven keeps that stronger verdict, and a member with strong evidence of its own — at least 8 attempts and a smoothed reliability of 0.5 or better — keeps its own tier, so one good model is never exiled because its relay's other models are dead.

The relay's window is the ledger's **whole seven-day retention**, not the model's 24 hours, and the reason is the failure mode itself: a dead relay's models stop being tried once they are disproven, so the relay goes *quiet*. Judged on the last day it reads as untried rather than dead, and its models drift back into the chain as `unproven`. Seven days is every evidence the ledger keeps, so a dead relay stays convicted until it answers again — the demotion lifts itself, with no policy edit.

Measured on the local door after the change: 100 of `auto`'s 144 members demoted across 14 dead relays (`alicn`, `cmc`, `mimotp`, `mimo`, `ocg`, `tctp`, `oai`, `cc`, `mv`, `cbcn`, `alitp`, `mmcn`, `ag`, `kiro`); `kiro/claude-sonnet-5.5` moved from 4th to 109th. Every member carries `vendor`, `vendorTier`, `vendorAttempts` and `vendorRate`, and `diagnostics.vendorDemotions` names the demoted members and the relays responsible.

**The verdict is per deployment, because the evidence is.** Each door has its own ledger and its own account, and the same relay can be healthy on one and dead on the other: `cb` is 78.6% on the local door (1969 of 2505) and 1.4% on the cloud account (2 of 139), whose dashboard refuses those models. The cloud demoted 128 of its 142 members across 19 relays, and its head is `grok/grok-4.7` — the one relay that answers there. A relay that starts answering loses the demotion on its own; no list is edited.

**One deployment note.** The deploy busts the cached rows by setting `hour = 0`, but the health row is stale-checked by the `computedAt` stamp *inside* its payload, so zeroing its hour leaves the old payload in place — including one written by the previous build, before the vendor fields existed. The deploy now **deletes** the health row so the next request re-aggregates with the running build's code. The symptom was a cloud door that served the new code with the old health: the demotions were computed but not applied.

## Try order vs. capability score

The try order is separate data from the score. It exists because upstream capacity, not capability, decides what actually answers: on 2026-11-17 the 51-57 score members either stalled about 30 seconds or answered `503 all offers exhausted or in cooldown`, while `grok/grok-4.7` answered in about 3 seconds — leading with the higher-scoring members only burned two upstream calls per request before landing on Grok anyway. `priority` therefore leads the sort, while `score` keeps meaning what it says and still rides on every `/v1/auto` member.

## Hourly market refresh

The Worker refreshes a D1 snapshot at the top of each hour through a Cloudflare Cron Trigger. If a request arrives without the current hourly snapshot, it fetches an authenticated InferHub `/models` feed and creates one. The snapshot contains only models with an **in-cap seller depth of at least two** — at least two distinct asks at or below the output bid — ordered by the roster's **try order** first (an explicit `priority` on each entry, lower tries first, owner directive 2026-11-17), then within one priority by intelligence score, then in-cap seller depth, then cache-adjusted blended price (25% effective input + 75% sustained in-cap output), never by one seller's cheapest ask. `GET /v1/auto` exposes the snapshot and refresh time, a `stale` label, and an `excluded` list naming every roster model that dropped out with its reason (`not_in_feed`, `unpriced`, `over_cap`, or `bait_priced` — a lone in-cap seller, reported with its `ask` and the `nextAsk` cliff behind it). Each member reports `askCount` (total asks), `inCapDepth` (sellers within the bid), `depthPrice` (sustained in-cap price), `supportsCache`, `effectiveInput`, and `effectiveBlended` — the cache-adjusted prices described below.

## Availability weighting

A model's real price is what several sellers can sustain inside the bid, not what one lone ask advertises. A book with a single in-cap seller — one provider at $0.001 with the next ask at $2.50 — is bait: the cheap ask is a lottery ticket, not a market. Such models are excluded from the chain entirely, and depth is the first tie-break among equal scores, because provider count in the low price tier is a stability measure, not a vanity metric. The per-attempt bid still enforces the ceiling regardless of what the snapshot says.

A missing or stale snapshot never falls back to seeded or official prices. If the fresh feed is unavailable at an hour boundary, auto serves the last live hourly snapshot labeled `stale: true` instead of failing the chain — the per-attempt output bid still enforces the ceiling, so staleness only ages the ordering, never the limit. With no snapshot at all, auto returns an error. The snapshot's prices are observations, not a capacity guarantee. Market changes can occur between hourly refreshes.

## Seller-quota health (2026-11-11)

The feed publishes no quota data — `pricing` carries asks and list prices, nothing about how many sellers can actually serve. So availability is **measured**: the hourly scheduled handler probes every roster member with one tiny completion (`max_tokens: 8`, carrying the same output-bid header, so measurement can never overspend) and classifies the live answer:

- `200` → **ok** — a seller served.
- `429` → **quota** — sellers out of quota or cooling down. The refusal's own evidence (`"2,215 of 2,221 sellers out of quota"`) is parsed onto the member as `sellersOut` / `sellersTotal`.
- `403` → **refused** — the model is disabled at the account level.
- Anything else (timeouts, 5xx, network errors) → **unknown** — a flake never demotes a healthy model.

A member whose status is `quota` or `refused` is demoted below every available member, keeping its internal order — **availability gates the head slot; it is not a score tie-break**. A saturated score-60 model ranks below an available score-51 model until its sellers recover, then rises again at the next hourly snapshot. Probe results persist to the D1 `auto-quota` row and ride on each member in `/v1/auto` as `quota` (with `saturated: true` on demoted members). Quota data older than one hour is ignored, and any failure reading it degrades to market order — health is an enhancement, never a dependency of the chain.

The classification is deliberately conservative: a probe that merely hangs classifies `unknown` (no demotion). A hung head is still harmless to traffic — the router's 15-second first-byte cutoff splices past it — but only an explicit refusal demotes, because a timeout can be the probe's own network, not the seller's quota.

## Cache-aware effective pricing (2026-11-11)

Prompt caching is real and priced on this market. A live double-probe (identical 5,276-token prefix, sent twice) showed the repeat serving 5,265 tokens (99.8%) from cache and billing them at **0.10× the fresh input ask** — InferHub passes the upstream cache-read discount through (the serving node's asks: input $0.057, cached $0.0057, output $0.285).

The feed carries a `supports_cache` flag per model but publishes no cache ask prices, so the snapshot applies measured constants:

- `tokenCost: 0.1` — measured: cached tokens bill at one tenth of the fresh input ask.
- `hitRate: 0.5` — assumed share of a conversation's input tokens served from cache. The immediate-repeat probe hit 99.8%, but cache is node-local and the book reprices hourly, so real traffic sits well below that ceiling; 0.5 is the conservative ranking assumption.

A cache-capable member's `effectiveInput = prompt × (1 − hitRate × (1 − tokenCost))` — 55% of its raw ask at today's constants. The price tie-break ranks on `effectiveBlended = 25% effective input + 75% sustained in-cap output`, the same input/output mix the router uses everywhere (`calculateBlendedPrice`). Models without the flag pay the full input ask. Both constants surface in `/v1/auto` under `cache` alongside a `measured` provenance string; measured D1 rates will replace the assumptions once usage rows record `cached_tokens`.

The assumption covers ranking economics only. What a request actually pays depends on which node serves it and whether its prefix is warm there.

## Hard output-rate boundary

Every auto attempt, streaming or nonstreaming, carries an `x-max-output-price: 1` bid — a **$1.00/M output ceiling**, inclusive of the boundary (owner directive 2026-11-18). The earlier fence sat one millionth below $1.00, which locked out `cx/gpt-6-astra` (ask exactly $1.00) on rounding rather than on policy and left the live chain one member deep. The router also filters by that cap, ignores the ordinary unlimited fallback and Astra's exemption for auto, and honors a caller's lower `X-Infered-Max-Price`. If no eligible model is available, the request fails rather than raising the ceiling. InferHub enforces the bid at seller selection time.

The limit is **per million output tokens**, not per request. It does not cap input-token prices, total tokens, minimum charges, or other service fees. It also does not govern a separate OpenCrabs provider fallback after a router request fails; that provider must have its own budget controls.

## Codex credit exhaustion

For both JSON and SSE responses, a leading, complete `[Codex error: credit_balance_exhausted: You have no credits remaining ...]` refusal is treated as a failed model attempt. The router skips remaining attempts for the refused model and continues the existing chain. Streaming buffers only the possible error prefix; ordinary output and heartbeats flow normally. Once genuine answer content has been sent, it cannot be retracted and replaced with another model's answer. If all models share the same exhausted account, switching models cannot create credits.

## Heartbeat: 30-minute measured availability (2026-11-11)

The hourly market snapshot is unchanged. On top of it, a **30-minute heartbeat** (owner directive 2026-11-11) refreshes measured seller-quota health via the scheduled handler — both the launchd agent (`dev.moneyacad.infered.auto`, firing at minutes **2 and 32** of every hour) and the Cloudflare cron (`0,30 * * * *`). Each fire probes every roster member and persists results to the `auto-quota` row; demotion below available members applies immediately. Hourly market refresh, bucket keys, and the one-hour staleness window are intentionally unchanged — only the *measured* health signal cadence moved.

## Recovery and readiness

The heartbeat measures the eligible market snapshot **before** serving filters remove refused members. A recovered member can earn its way back into the serving order; measuring another member does not extend its old verdict. The probe cap and per-chain bids are unchanged. A transport failure is not a successful recheck.

Catalog refresh is capped at five seconds (including headers, body, and snapshot write). On refresh failure, Auto can continue from the last stored market snapshot at the same hard bid, not seeded prices. Optional database metadata reads are bounded separately. The JSON/SSE fallback budget includes routing setup. In SSE, keepalives and role-only frames do not reset the deadline for the first answer or tool call; once content is relayed, the router does not replay the request on a different model.

- `GET /v1/health`: process liveness. Keep the restart watchdog on this endpoint.
- `GET /v1/ready`: read-only check of the database and stored market snapshots for all three Auto chains. It returns `503` for missing, invalid, empty, or too-old books and reports `fresh` or `aging` per usable book. Readiness tolerates the normal 30-minute heartbeat plus its grace period. A `200` does **not** prove that the upstream key or a seller can serve a completion now. A `503` is an alert, not a restart command.

For a local, no-spend recovery check, run `node test/integration/workerd_resilience.mjs` with Bun and the pinned Wrangler 4.163.0 already available. It uses temporary SQLite-backed D1, disposable loopback ports, and a stub marketplace; it does not connect to InferHub.

## Operations

1. Apply `migrations/0002_auto_chain.sql` before deploying the Worker.
2. Deploy `wrangler.jsonc` together with the Worker; its market cron remains hourly at `0 * * * *`; the 30-minute quota heartbeat uses `0,30 * * * *`.
3. Inspect the current membership at `/v1/auto` and the product list at `/v1/models`.
4. Use `bb test-all`, `bb lint` and `bb scripts/smoke.bb` as the local and post-deployment gates.
5. The chain is available in the OpenCrabs `tupesa` model picker; adding it does not change the default model.
6. On the local door (`wrangler dev`), the launchd agent `dev.moneyacad.infered.auto` fires the refresh via `/__scheduled` at minutes **2 and 32** of every hour (a two-entry `StartCalendarInterval` array; `RunAtLoad` warms it at boot); the same fire measures seller-quota health for every roster member. Control: `launchctl kickstart -k gui/501/dev.moneyacad.infered.auto`.

Verification witness: `verification/witnesses/20261110-143200-auto-quota.md` and `.json`.
