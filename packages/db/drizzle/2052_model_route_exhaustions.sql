-- deployment-mode: rolling
-- An organization can name other routes that serve the same models when an
-- API-key route's provider account is exhausted (fallbackOrder entries such
-- as organization-openai/* -> organization-azure-openai/*). When the provider
-- refuses a request because the account is exhausted, the worker moves the
-- request to the next route and records the route here, so every worker of
-- the organization skips it until probe_after. After that one worker claims
-- the probe (moving probe_after on) and sends the next request to the route
-- again; the first success deletes the row, which switches back.
--
-- A new table only: the previous release neither reads nor writes it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS model_route_exhaustions (
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  route_id text NOT NULL,
  scope text NOT NULL,
  exhausted_at timestamptz NOT NULL,
  probe_after timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_route_exhaustions_pkey PRIMARY KEY (account_id, route_id),
  CONSTRAINT model_route_exhaustions_route_id_chk CHECK (char_length(route_id) BETWEEN 1 AND 128),
  CONSTRAINT model_route_exhaustions_scope_chk CHECK (scope IN ('daily', 'monthly', 'credits', 'quota'))
);
COMMENT ON TABLE model_route_exhaustions IS
  'API-key model routes whose provider account refused requests as exhausted, per organization: skipped until probe_after, then probed once; deleted when the route serves a request again.';

ALTER TABLE model_route_exhaustions ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_route_exhaustions FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON model_route_exhaustions
  USING (opengeni_private.account_rls_visible(account_id))
  WITH CHECK (opengeni_private.account_rls_visible(account_id));

REVOKE ALL ON TABLE model_route_exhaustions FROM PUBLIC;
DO $model_route_exhaustions_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE model_route_exhaustions FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE model_route_exhaustions TO %I', application_role);
  END LOOP;
END
$model_route_exhaustions_grants$;
