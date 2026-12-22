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
-- Month rollover: a trigger resets the three counters whenever a writer moves
-- a workspace's period_start forward, so a writer that doesn't know them (the
-- previous release, during the rollout) can't carry last month's server code
-- usage into the new month, where it would be charged again (charged_micros
-- restarts at 0) or refuse the workspace. Kept for every writer.
--
-- Rolling: new columns with constant defaults (no table rewrite), NOT VALID
-- checks (every existing row holds the default 0, so no scan) and an invoker
-- trigger. The previous release neither reads nor writes the columns and
-- keeps metering what it did.
-- No backfill: runs before this release were never metered.
-- Lock waits use the runner's bounded lock timeout and retries.
SET LOCAL statement_timeout = '1min';

ALTER TABLE site_platform_usage
  ADD COLUMN IF NOT EXISTS server_run_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS server_host_calls bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS server_outbound_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE site_platform_usage
  ADD CONSTRAINT site_platform_usage_server_run_ms_check CHECK (server_run_ms >= 0) NOT VALID,
  ADD CONSTRAINT site_platform_usage_server_host_calls_check CHECK (server_host_calls >= 0) NOT VALID,
  ADD CONSTRAINT site_platform_usage_server_outbound_bytes_check CHECK (server_outbound_bytes >= 0) NOT VALID;

-- Invoker rights; it only rewrites the row being updated.
CREATE FUNCTION site_platform_usage_server_period_v1() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.server_run_ms := 0;
  NEW.server_host_calls := 0;
  NEW.server_outbound_bytes := 0;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION site_platform_usage_server_period_v1() FROM PUBLIC;

DO $server_period_search_path$
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION site_platform_usage_server_period_v1() SET search_path = pg_catalog, %I, pg_temp',
    current_schema());
END
$server_period_search_path$;

CREATE TRIGGER site_platform_usage_server_period
  BEFORE UPDATE ON site_platform_usage
  FOR EACH ROW WHEN (NEW.period_start > OLD.period_start)
  EXECUTE FUNCTION site_platform_usage_server_period_v1();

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
