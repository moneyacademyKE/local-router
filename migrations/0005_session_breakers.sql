-- 0005_session_breakers.sql — per-session circuit breaker (2026-12-08).
-- One client (fp-5cd5dd96fb08d9f8) retried every 18s into a dead relay for
-- seven hours on 2026-12-07: 1,290 requests, each burning its full 10-model
-- retry ladder at 8ms per attempt — 12,904 dead attempts, zero content.
-- The router had a per-REQUEST retry budget but no memory of a client that
-- keeps failing, so nothing ever told that client to back off. This table is
-- that memory: consecutive unserved requests, how many times the breaker has
-- tripped (cooldown doubles per trip, capped), and when the next probe may
-- pass. A success clears the row's counters; a trip only delays, never bans.
CREATE TABLE IF NOT EXISTS session_breakers (
  session_id TEXT PRIMARY KEY,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  trips INTEGER NOT NULL DEFAULT 0,
  tripped_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_breakers_updated ON session_breakers (updated_at);
