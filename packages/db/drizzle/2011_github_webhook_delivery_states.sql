-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: github_webhook_reconciliations holds one row per GitHub App and scan_cursor is new and null in every row, so validating this check here is instant.
-- The GitHub webhook reconciler reads the App's delivery attempts in steps
-- instead of all at once (docs/design/automations-and-events.md).
--
-- A pass used to read every attempt back to where everything was settled,
-- up to three days, and lost all of it when one page failed. On a busy App
-- that is about 1,500 pages, so no pass finished and nothing was redelivered.
-- Now each page is saved as it is read:
--
-- 1. github_webhook_reconciliations gains the scan position: the newest
--    attempt a finished scan covered (scanned_through_at), and the GitHub
--    cursor and starting point of the scan in progress (scan_cursor,
--    scan_top_at). A pass resumes there, and the next scan reads back only to
--    the last finished one. scan_failures counts passes in a row on which
--    GitHub refused the saved cursor, so it is given up only after several.
-- 2. github_webhook_delivery_states keeps, per delivery that failed or was
--    redelivered, what the attempts read so far say: the latest attempt and
--    its status, whether one succeeded, the redeliveries asked for and how
--    many passes GitHub refused to redeliver it, and whether it is still
--    awaiting its first attempt (seen only through redeliveries, so not yet
--    asked for). A delivery whose only attempt succeeded gets no row. Rows
--    go once GitHub no longer keeps the attempts.
--
-- Deployment-wide like github_webhook_reconciliations: only the App's id,
-- delivery ids, attempt ids, HTTP statuses and timestamps, no workspace data
-- and no payloads, so its row security admits every row. Row security is
-- still forced so the previous release's readiness check accepts the table
-- it does not know.
--
-- Rolling: new columns (nullable, or with a constant default) and a new
-- table that the previous release never reads. Its claim and finish name their columns, and it keeps writing
-- settled_before, which this release still writes for it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE github_webhook_reconciliations
  ADD COLUMN IF NOT EXISTS scanned_through_at timestamptz,
  ADD COLUMN IF NOT EXISTS scan_cursor text,
  ADD COLUMN IF NOT EXISTS scan_top_at timestamptz,
  ADD COLUMN IF NOT EXISTS scan_failures integer NOT NULL DEFAULT 0;

ALTER TABLE github_webhook_reconciliations
  ADD CONSTRAINT github_webhook_reconciliations_scan_cursor_chk CHECK (
    scan_cursor IS NULL OR char_length(scan_cursor) <= 2048
  );

CREATE TABLE github_webhook_delivery_states (
  app_id text NOT NULL,
  guid text NOT NULL,
  first_at timestamptz NOT NULL,
  latest_attempt_id bigint NOT NULL,
  latest_at timestamptz NOT NULL,
  latest_status integer NOT NULL,
  settled boolean NOT NULL DEFAULT false,
  awaiting_first_attempt boolean NOT NULL DEFAULT false,
  redeliveries integer NOT NULL DEFAULT 0,
  refusals integer NOT NULL DEFAULT 0,
  last_requested_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT github_webhook_delivery_states_pkey PRIMARY KEY (app_id, guid),
  CONSTRAINT github_webhook_delivery_states_app_id_chk CHECK (char_length(app_id) BETWEEN 1 AND 64),
  CONSTRAINT github_webhook_delivery_states_guid_chk CHECK (char_length(guid) BETWEEN 1 AND 128),
  CONSTRAINT github_webhook_delivery_states_counts_chk CHECK (redeliveries >= 0 AND refusals >= 0)
);
CREATE INDEX github_webhook_delivery_states_latest_idx
  ON github_webhook_delivery_states (app_id, latest_at);
COMMENT ON TABLE github_webhook_delivery_states IS 'Per failed or redelivered GitHub App webhook delivery: what its attempts read so far say, for the redelivery reconciler.';

ALTER TABLE github_webhook_delivery_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_webhook_delivery_states FORCE ROW LEVEL SECURITY;
CREATE POLICY github_webhook_delivery_states_access ON github_webhook_delivery_states
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE github_webhook_delivery_states FROM PUBLIC;
DO $$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE github_webhook_delivery_states FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE github_webhook_delivery_states TO %I', application_role);
  END LOOP;
END $$;
