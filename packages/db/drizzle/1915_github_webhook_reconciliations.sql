-- deployment-mode: rolling
-- Where the GitHub webhook reconciler has got to, one row per GitHub App.
-- GitHub keeps an App's webhook deliveries for three days and redelivers one
-- on request; while Opengeni was down or failing, GitHub's own record shows
-- those deliveries as failed. The reconciler asks for them again. Its row
-- keeps one replica at a time on it (a lease with a claim generation, like
-- event_source_feeds), spaces its passes, and remembers the time before
-- which every delivery is settled, so a pass reads back only that far
-- instead of all three days.
--
-- Deployment-wide, like automation_run_counters: it holds no workspace data,
-- only the App's id and timestamps, so its row security admits every row.
-- Row security is still forced so the previous release's readiness check
-- accepts the table it does not know.
--
-- Rolling: a new table the previous release never reads.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE github_webhook_reconciliations (
  app_id text NOT NULL,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  claim_generation bigint NOT NULL DEFAULT 0,
  settled_before timestamptz,
  last_success_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT github_webhook_reconciliations_pkey PRIMARY KEY (app_id),
  CONSTRAINT github_webhook_reconciliations_app_id_chk CHECK (char_length(app_id) BETWEEN 1 AND 64),
  CONSTRAINT github_webhook_reconciliations_last_error_chk CHECK (
    last_error IS NULL OR char_length(last_error) <= 500
  )
);
COMMENT ON TABLE github_webhook_reconciliations IS 'How far the GitHub App webhook redelivery reconciler has settled failed deliveries, per App.';

ALTER TABLE github_webhook_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_webhook_reconciliations FORCE ROW LEVEL SECURITY;
CREATE POLICY github_webhook_reconciliations_access ON github_webhook_reconciliations
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE github_webhook_reconciliations FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE github_webhook_reconciliations FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE github_webhook_reconciliations TO %I', application_role);
  END LOOP;
END $$;
