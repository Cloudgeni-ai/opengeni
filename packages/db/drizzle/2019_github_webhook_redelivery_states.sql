-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: github_webhook_reconciliations holds one row per GitHub App and redelivery_scan_cursor is new and null in every row, so validating this check here is instant.
-- online-safety-exception: unbatched-data: github_webhook_reconciliations holds one row per GitHub App and github_webhook_delivery_states a few hundred rows per App, so setting the new column in one statement is instant.
-- The GitHub webhook reconciler gets state of its own, with exact attempt ids.
--
-- GitHub's webhook delivery attempt ids are past 2^53. The release that
-- added 2011's github_webhook_delivery_states and scan columns parsed them
-- as JavaScript numbers, so it saved rounded ids: every redelivery request
-- named an attempt GitHub doesn't have, got a 404 and gave the delivery up,
-- and a later read of the exact id can't tell a rounded one apart.
--
-- This release keeps its scan position and per-delivery states here
-- instead, and neither reads nor writes 2011's. That release's replicas,
-- still running during a rolling update (or after a rollback), keep using
-- 2011's state and can't disturb this one; a later release drops it.
--
-- 1. github_webhook_reconciliations gains the same scan position under new
--    names, and redelivery_scan_from: how far back this release's first
--    scan reads, the earliest of: where the release before had settled
--    everything (settled_before) when this migration ran; where it would
--    read from next (a listing delay before scanned_through_at, since its
--    settled_before can be a scan's boundary exactly); and the first
--    attempt of the oldest delivery it gave up (mostly 404s for a rounded
--    id, which this release can redeliver while GitHub still keeps them).
--    Copied, so that release's replicas moving settled_before on during a
--    rolling update can't move it. It keeps the cutoff from a receiver
--    change (settled_before is that moment, and scanned_through_at a
--    listing delay after it); 2011's states are cleared at one, so
--    failures sent to the App's former receiver are not repeated. NULL
--    (an App with no pass yet) reads all three days GitHub keeps.
--    When the release before's last pass recorded a receiver change
--    (settled_before within 150 seconds of last_success_at, where an
--    ordinary pass sets it at least five minutes before), the scan
--    boundary is set a listing delay after it too, as this release's own
--    receiver reset does: its first scan then doesn't release deliveries
--    seen only through later redeliveries, whose first attempt went to the
--    former receiver, also when the change is older than GitHub keeps.
--    A receiver change a replica of an earlier release records later (it
--    sets settled_before to the moment it saw the App's webhooks go
--    elsewhere) moves it on too, when this release next claims a pass;
--    redelivery_settled_before is the settled_before this release last
--    wrote, so it can tell that from its own.
-- 2. github_webhook_redelivery_states: like github_webhook_delivery_states.
--
-- No existing data changes.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE github_webhook_reconciliations
  ADD COLUMN IF NOT EXISTS redelivery_scan_from timestamptz,
  ADD COLUMN IF NOT EXISTS redelivery_scanned_through_at timestamptz,
  ADD COLUMN IF NOT EXISTS redelivery_scan_cursor text,
  ADD COLUMN IF NOT EXISTS redelivery_scan_top_at timestamptz,
  ADD COLUMN IF NOT EXISTS redelivery_scan_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS redelivery_settled_before timestamptz;

ALTER TABLE github_webhook_reconciliations
  ADD CONSTRAINT github_webhook_reconciliations_redelivery_scan_cursor_chk CHECK (
    redelivery_scan_cursor IS NULL OR char_length(redelivery_scan_cursor) <= 2048
  );

-- The tables force row security; NO FORCE lets this owner see their rows
-- (the application role stays policy-bound) within this transaction.
ALTER TABLE github_webhook_reconciliations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE github_webhook_delivery_states NO FORCE ROW LEVEL SECURITY;
UPDATE github_webhook_reconciliations reconciliation
SET redelivery_settled_before = reconciliation.settled_before,
  redelivery_scanned_through_at = CASE
    WHEN reconciliation.settled_before > reconciliation.last_success_at - interval '150 seconds'
    THEN reconciliation.settled_before + interval '5 minutes'
  END,
  redelivery_scan_from = least(
  reconciliation.settled_before,
  reconciliation.scanned_through_at - interval '5 minutes',
  (
    SELECT min(state.first_at)
    FROM github_webhook_delivery_states state
    WHERE state.app_id = reconciliation.app_id
      AND state.settled
      AND (state.latest_status IN (0, 408, 429) OR state.latest_status >= 500)
  )
)
WHERE reconciliation.settled_before IS NOT NULL;
ALTER TABLE github_webhook_delivery_states FORCE ROW LEVEL SECURITY;
ALTER TABLE github_webhook_reconciliations FORCE ROW LEVEL SECURITY;

CREATE TABLE github_webhook_redelivery_states (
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
  CONSTRAINT github_webhook_redelivery_states_pkey PRIMARY KEY (app_id, guid),
  CONSTRAINT github_webhook_redelivery_states_app_id_chk CHECK (char_length(app_id) BETWEEN 1 AND 64),
  CONSTRAINT github_webhook_redelivery_states_guid_chk CHECK (char_length(guid) BETWEEN 1 AND 128),
  CONSTRAINT github_webhook_redelivery_states_counts_chk CHECK (redeliveries >= 0 AND refusals >= 0)
);
CREATE INDEX github_webhook_redelivery_states_latest_idx
  ON github_webhook_redelivery_states (app_id, latest_at);
COMMENT ON TABLE github_webhook_redelivery_states IS 'Per failed or redelivered GitHub App webhook delivery: what its attempts read so far say, with exact attempt ids, for the redelivery reconciler.';

ALTER TABLE github_webhook_redelivery_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_webhook_redelivery_states FORCE ROW LEVEL SECURITY;
CREATE POLICY github_webhook_redelivery_states_access ON github_webhook_redelivery_states
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE github_webhook_redelivery_states FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE github_webhook_redelivery_states FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE github_webhook_redelivery_states TO %I', application_role);
  END LOOP;
END $$;
