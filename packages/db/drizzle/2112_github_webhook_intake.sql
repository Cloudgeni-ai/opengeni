-- deployment-mode: rolling
-- GitHub webhook deliveries the API acknowledged before recording them
-- (docs/design/automations-and-events.md).
--
-- The API records a GitHub App delivery while GitHub waits, as before. When
-- a replica already records as many deliveries as it allows at once, or one
-- takes longer than its short budget, it keeps the verified delivery here,
-- answers 202, and records it in the background: a replica's processor
-- claims rows (FOR UPDATE SKIP LOCKED, a few per installation at a time),
-- records each the way the request would have, deletes the row, and retries
-- a failure later, for as long as GitHub keeps deliveries (3 days), then
-- keeps it (dead_at) for an operator to requeue.
--
-- One row per X-GitHub-Delivery: a delivery GitHub sends again while its
-- row waits is not added twice, and one recorded already is skipped where it
-- is recorded (event_deliveries' dedupe key `github:<delivery id>`), so each
-- event is recorded once whichever replica or release handles it.
--
-- The body stays only until the delivery is recorded, which keeps it in
-- event_deliveries as before; Postgres compresses bodies over about 2 kB.
--
-- Deployment-wide like github_webhook_redelivery_states: verified App
-- payloads before they are routed to workspaces, so its row security admits
-- every row and only the runtime role can read it. Row security is still
-- forced so the previous release's readiness check accepts a table it does
-- not know.
--
-- Rolling: a new table the previous release never reads. A release without
-- it records every delivery while GitHub waits, as before. Rolling back to
-- such a release leaves rows already answered 202 waiting until a release
-- with the processor runs again: late, not lost.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE github_webhook_intake (
  delivery_id text NOT NULL,
  installation_id bigint NOT NULL,
  event text NOT NULL,
  body bytea NOT NULL,
  received_at timestamptz NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  dead_at timestamptz,
  CONSTRAINT github_webhook_intake_pkey PRIMARY KEY (delivery_id),
  CONSTRAINT github_webhook_intake_delivery_id_chk CHECK (char_length(delivery_id) BETWEEN 1 AND 128),
  CONSTRAINT github_webhook_intake_event_chk CHECK (char_length(event) <= 128),
  CONSTRAINT github_webhook_intake_attempts_chk CHECK (attempts >= 0),
  CONSTRAINT github_webhook_intake_last_error_chk CHECK (last_error IS NULL OR char_length(last_error) <= 2048)
);
-- A claim visits the installations with waiting deliveries in turn and takes
-- the oldest few of each, so one installation's burst doesn't hold up others.
CREATE INDEX github_webhook_intake_turn_idx
  ON github_webhook_intake (installation_id, available_at) WHERE dead_at IS NULL;
-- Given-up deliveries, for their metric and pruning; normally none.
CREATE INDEX github_webhook_intake_dead_idx
  ON github_webhook_intake (dead_at) WHERE dead_at IS NOT NULL;
COMMENT ON TABLE github_webhook_intake IS 'Verified GitHub App webhook deliveries acknowledged before they were recorded, until the API records them.';

ALTER TABLE github_webhook_intake ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_webhook_intake FORCE ROW LEVEL SECURITY;
CREATE POLICY github_webhook_intake_access ON github_webhook_intake
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE github_webhook_intake FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE github_webhook_intake FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE github_webhook_intake TO %I', application_role);
  END LOOP;
END $$;
