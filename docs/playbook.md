# Infered Project Playbook & Operational Guide

## 1. Quick Start Commands
All commands run via Babashka (`bb`):

```bash
# 1. Run full unit and integration test suite
bb test-all

# 2. Run real-time dynamic market spot price simulation & routing benchmark
bb sim

# 3. Verify LOC compliance (<500 LOC per file) and architecture rules
bb lint

# 4. Start local development server on http://localhost:8787
bb dev
```

## 2. Deploying to Cloudflare Workers with Wrangler
One command, pinned, in the right order:

```bash
# Migrations (remote) -> deploy -> wait for the new version -> snapshot bust -> read every market chain back
./scripts/deploy.sh
```

`bunx wrangler` is **not** pinned — it resolves whatever is latest (4.164.0 the
day 4.163.0 was the version under test). Always name the version when you call
wrangler directly:

```bash
# Local development
bunx wrangler@4.163.0 dev

# Deploy by hand (prefer scripts/deploy.sh: it also applies migrations)
bunx wrangler@4.163.0 deploy
```

A green `wrangler deploy` is not a correct deploy. On 2026-11-18 the worker
shipped writing to `routing_attempts` while remote D1 was still at migration
0003, so every attempt insert threw silently; the snapshot cache was stale on
top of it. Migrations and the cache bust are part of the deploy, which is why
they live in the script. So is waiting: on 2026-11-25 the first request after
the cache bust was answered by the previous version, which rebuilt the
`infered/auto` row with its own chain. The script now waits for the new
version and fails unless every chain serves the order this build declares.

## 3. Model Catalog (current: 9 products)
Routing is data-driven from `src/router/catalog.js` — chains are plain arrays; the router resolves the first link that has a live, in-budget spot ask:

| Product | Cascade order |
|---|---|
| `infered/glm-budget` *(default)* | `zai/glm-5.4` → `ali/glm-5.3` → `grok/grok-4.7` → `ali/kimi-k3.1-pro` → `cx/gpt-6.1-terra` |
| `infered/astra-budget` | `cx/gpt-6-astra` → `ali/kimi-k3.1-pro` |
| `infered/astra-terra` | `cx/gpt-6-astra` → `cx/gpt-6.1-terra` → `ali/kimi-k3.1-pro` |
| `infered/terra-kimi` | `cx/gpt-6.1-terra` → `ali/kimi-k3.1-pro` |
| `infered/kimi-glm` | `ali/kimi-k3.1-pro` |
| `infered/solterra` | `oai/gpt-6.1-sol` → `oai/gpt-6.1-terra` |
| `infered/auto` | no list: every scored text model under a hard $1.00/M output bid, re-read every 5 minutes and re-ordered by measured value |
| `infered/auto-budget` | no list: every scored text model under a hard $0.50/M output bid, re-read every 5 minutes and re-ordered by measured value |
| `infered/auto-plus` | no list: every scored text model under a hard $1.50/M output bid, re-read every 5 minutes and re-ordered by measured value |

The three `auto` products are **market chains**, not cascades: all three discover their members from the live feed (the only difference is the output bid, $0.50 vs $1.00 vs $1.50), each is served from a D1 snapshot of live asks refreshed every five minutes, every upstream attempt carries the chain's output bid, and `GET /v1/auto` / `GET /v1/auto-budget` / `GET /v1/auto-plus` show the served order. A model is scored by the Artificial Analysis intelligence index when it is on it, else by a weighted blend of five supporting boards mapped onto that index's scale. Details: `docs/auto-chain.md`.

- Unknown/unregistered model names and requests without a model fall to `infered/glm-budget`.
- Budget ladder: $0.50 tier-0 ceiling (spot asks only), then an unconstrained last-resort tier that admits official list prices (counted as `officialLastResortServes` on `/v1/metrics`).
- `cx/gpt-6-astra` is ceiling-exempt: any verified spot ask is eligible.
- Refreshed 2026-11-09 (owner directive): `zai/glm-5.3-flash`, `cx/gpt-5.6-terra`, and `ali/kimi-k3` were excised; `cx/gpt-6.1-terra` and `ali/kimi-k3.1-pro` were verified enabled on the live feed. The retired Qwen, Zai GLM, and Sonnet entries are no longer catalogued. `infered/solterra` is the explicit two-model exception (`oai/gpt-6.1-sol` → `oai/gpt-6.1-terra`) with no implicit retired tail. Note `cx/gpt-6.1-terra`'s min ask ($1.29/M out) sits above the tier-0 ceiling — it serves at the last-resort tier until cheaper asks list.
- `X-Infered-Tier: strong` starts a chain at its designated strong link (`CHAIN_STRONG_LINKS` in catalog.js).
- `X-Session-ID` (or an automatic conversation-head fingerprint) pins the served model within a session.
- Raw model requests route to the exact model only when it is registered in `MODEL_TIERS`; retired or unregistered names fall to the default chain. Retired names (`cx/gpt-5.6-sol`, `ali/qwen3.8-max`) are excised — they land on the default chain or fail fast (403-class upstream refusals end the candidate chase immediately).

## 4. Tuning Pareto Weights
You can tune weights globally via environment variables in `wrangler.jsonc` or per-request via the `X-Infered-Weights` header:

```json
{
  "price": 0.6,
  "speed": 0.3,
  "quality": 0.1
}
```

## 5. Telemetry & Decision Auditing
To inspect live production decisions and latency profiles stored in Cloudflare D1:

```bash
# Run D1 aggregate audit script
bb scripts/d1-audit.bb

# Check recent 60 routing decisions
bb scripts/d1-check.bb
```

### Auto health and D1 load

The half-hour Worker heartbeat writes one health snapshot shared by all three
Auto lanes. Requests read it without rebuilding it. If it is missing or older
than 30 minutes, `/v1/auto` reports `healthDegraded`; the router keeps market
order and continues to use available quota evidence. Decision and attempt
logging continue. Leave `auto-health` intact when deploying; see
[ADR 0008](adr/0008-scheduled-auto-health.md).

When investigating `infered-routing`, use Cloudflare D1 Insights rather than
repeatedly refreshing `/analytics`. With Wrangler authenticated, run
`bunx wrangler@4.163.0 d1 insights infered-routing --time-period=1h --sort-by=reads --limit=10 --json`.
Compare rows read, query count and duration over windows with comparable
traffic; check Worker logs for overload errors that fail before SQL starts.
After deploying, verify the build at `/v1/models` and confirm the next
scheduled tick advances `/v1/auto`'s `health.computedAt`.
### Billed cost on the wire
A client prices a served call from the **first** usage frame it sees, and most
clients latch that frame and ignore later ones. The seller bills on the
**last** frame, so the relay strips `usage` from inline frames and lets the
trailing frame carry the billed number (`src/router/usagecost.js`). A stream
that only ever inlines its usage gets a synthesized trailing frame at close,
priced from the serving candidate's own quote. Result: an OpenAI-compatible
client records what was actually charged instead of its own table estimate —
before this, OpenCrabs booked $2.06/M for traffic the router billed at
$0.012/M (live 2026-12-08).

### Health alert
`bb scripts/alert-check.bb` prints nothing when both doors are healthy and one
line per breach otherwise (unserved rate ≥ 25% over ≥ 10 calls in 30 min, or
≥ 5 session-breaker refusals). Exit is always 0; the cron job
`router-health-alert` keys on output, so a healthy tick costs nothing.
`ALERT_FIXTURE="local:40:18:0;cloud:30:1:9"` exercises the breach path without
touching a real door; `ALERT_DEBUG=1` prints the raw per-door numbers to stderr.

### Per-model timeouts
One 25s ceiling for every model is wrong in both directions: a member that
usually answers in 4s holds the ladder for 25s when it is dead (the chain's
pre-commit budget is 60s), and a member whose working calls take 20s gets cut
on its slow tail. `src/router/timeout.js` derives each attempt's ceiling from
that model's own **p90 of successful attempts** (failed attempts are excluded —
a timeout's latency measures the timeout), padded 1.5x, floored at 8s and never
above the request ceiling. Unmeasured members keep the default, so a model the
ledger has never seen behaves exactly as before. Health carries the p90
(`p90Ms`) onto each chain member; both the streaming and non-streaming paths
read it.

## 6. D1 Schema (migrations/)
The D1 schema is reproducible from the repo. `routing_decisions` + `session_pins`
from `0001_init.sql` (byte-matched to the live database `infered-routing`,
pull 2026-11-09); the auto-chain tables via `0002_auto_chain.sql`; and since
`0003_usage.sql` (2026-11-12) every decision row also carries token usage:
`prompt_tokens`, `completion_tokens`, `cached_tokens`, `cost_usd`. Cost prefers
the seller-reported number from the usage frame; when absent it is computed
from the serving candidate's spot asks (`src/router/usage.js`). Spend and
cache engagement are now measurable from the ledger alone — before 0003 the
rows recorded success but not one token.

```bash
# Apply migrations (idempotent via D1 migrations tracking)
bunx wrangler@4.163.0 d1 migrations apply infered-routing --remote
bunx wrangler@4.163.0 d1 migrations apply infered-routing --local
```

The INSERT in `src/router/telemetry.js` and the pin upsert in
`src/router/session.js` are the code contract for that schema; change one,
change the other, and add a new numbered migration — never a live ALTER
without a repo-side migration beside it.


## 7. Local Router Door (launchd, 2026-11-11)

The router also runs on the Mac via `wrangler dev` under launchd — same code,
local D1, no Cloudflare dependency for the primary door.

- Service: `dev.moneyacad.infered` (port **8790**; 8787 is the Bankai daemon) —
  KeepAlive, auto-restarts, starts at login.
- `auto` heartbeat: `dev.moneyacad.infered.auto` curls
  `/__scheduled?cron=0%2C30%20*%20*%20*` (requires `--test-scheduled`, enabled).
  Fires at minutes **2 and 32** of every hour — a 30-minute heartbeat for
  measured seller-quota health (owner directive 2026-11-11; since 2026-11-25
  one fire covers every market chain, `infered/auto` then `infered/auto-budget`,
  each probe under its own chain's bid, the budget chain's first twelve only);
  `infered/auto`'s snapshot stays hourly and `infered/auto-budget`'s is re-read
  every five minutes (a two-entry `StartCalendarInterval` array + `RunAtLoad`;
  `StartInterval` never fired under bootstrap and was retired 2026-11-11).
  Log: `~/.opencrabs/state/infered-local/auto-refresh.log` (clean since
  2026-11-12: the scheduled handler hands the probe battery to `ctx.waitUntil`
  and responds in ~30ms — the old 30s curl timeouts were the handler blocking
  on the battery; D1 was always the real signal).
- Local D1: `.wrangler/state/v3/d1` — migrations applied via
  `bunx wrangler@4.163.0 d1 migrations apply infered-routing --local`.
- Logs/state: `~/.opencrabs/state/infered-local/`.
- Endpoint: `http://127.0.0.1:8790/v1` (OpenCrabs provider `tupesa`).

```bash
launchctl list | grep moneyacad            # status
launchctl kickstart -k gui/501/dev.moneyacad.infered   # restart
launchctl bootout gui/501/dev.moneyacad.infered        # stop
```

Cloud door stays deployed at `infered-virtual-router.moneyacad.workers.dev`
as fallback (OpenCrabs provider `tupesa-cloud`, fallback order:
tupesa → tupesa-cloud → infer → infer-glm). Each door keeps its own D1.
