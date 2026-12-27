-- deployment-mode: rolling
-- What the provider bills for each live-voice connection, apart from what the
-- caller pays. Overlapping connections of one call are charged once, so the
-- credit receipts and unbilled_cost_usd_micros no longer cover both.
--
-- provider_cost_usd_micros: the list price of every started minute of this
-- connection so far, whether or not the caller paid for it. Settlement only
-- ever raises it. No trigger, receipt or allowance reads it.
--
-- Rolling: a nullable column without default or check is catalog-only, and
-- the previous release never reads or writes it. A call already running is
-- recorded from its start by its first settlement on this release.
ALTER TABLE session_realtime_connections
  ADD COLUMN IF NOT EXISTS provider_cost_usd_micros bigint;
COMMENT ON COLUMN session_realtime_connections.provider_cost_usd_micros IS
  'List price of every started minute of this provider connection, charged to the caller or not; it only grows. Null when none was recorded.';
