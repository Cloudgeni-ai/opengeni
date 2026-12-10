-- deployment-mode: rolling
-- App server code is metered under Site platform usage
-- (docs/published-sites.md, "Platform usage"; docs/app-server-code.md):
--
-- site_platform_usage, site_platform_totals:
--   server_run_ms          wall-clock milliseconds runs of server code took
--                          (an upper bound on their CPU time)
--   server_host_calls      calls server code made back to Opengeni (tools,
--                          data and fetch)
--   server_outbound_bytes  bytes server code's fetches sent and received
-- app_server_runs:
--   outbound_bytes         the run's fetch traffic so far, metered with the
--                          run when it ends (or at once for a fetch that
--                          finishes after its run ended)
--
-- Rolling: new columns with constant defaults (no table rewrite) and NOT
-- VALID checks (every existing row holds the default 0, so no scan). The
-- previous release neither reads nor writes them and keeps metering what it
-- did. A previous release that rolls a workspace's row into a new month
-- during the rollout leaves these three counters unreset for that month.
-- No backfill: runs before this release were never metered.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE site_platform_usage
  ADD COLUMN IF NOT EXISTS server_run_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS server_host_calls bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS server_outbound_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE site_platform_usage
  ADD CONSTRAINT site_platform_usage_server_run_ms_check CHECK (server_run_ms >= 0) NOT VALID,
  ADD CONSTRAINT site_platform_usage_server_host_calls_check CHECK (server_host_calls >= 0) NOT VALID,
  ADD CONSTRAINT site_platform_usage_server_outbound_bytes_check CHECK (server_outbound_bytes >= 0) NOT VALID;

ALTER TABLE site_platform_totals
  ADD COLUMN IF NOT EXISTS server_run_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS server_host_calls bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS server_outbound_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE site_platform_totals
  ADD CONSTRAINT site_platform_totals_server_run_ms_check CHECK (server_run_ms >= 0) NOT VALID,
  ADD CONSTRAINT site_platform_totals_server_host_calls_check CHECK (server_host_calls >= 0) NOT VALID,
  ADD CONSTRAINT site_platform_totals_server_outbound_bytes_check CHECK (server_outbound_bytes >= 0) NOT VALID;

ALTER TABLE app_server_runs
  ADD COLUMN IF NOT EXISTS outbound_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE app_server_runs
  ADD CONSTRAINT app_server_runs_outbound_bytes_check CHECK (outbound_bytes >= 0) NOT VALID;

COMMENT ON COLUMN site_platform_usage.server_run_ms IS 'This month: wall-clock milliseconds of app server code runs.';
COMMENT ON COLUMN site_platform_usage.server_host_calls IS 'This month: calls app server code made back to Opengeni.';
COMMENT ON COLUMN site_platform_usage.server_outbound_bytes IS 'This month: bytes app server code fetches sent and received.';
COMMENT ON COLUMN app_server_runs.outbound_bytes IS 'Bytes this run''s fetches sent and received.';
