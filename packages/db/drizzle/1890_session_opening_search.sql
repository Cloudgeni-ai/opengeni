-- deployment-mode: rolling
-- A separate FORCE-RLS row lets the GIN predicate run under the same security
-- boundary as the canonical session, without changing reads of sessions used
-- by its other policies. Previous binaries maintain it through the invoker
-- trigger. The reader does not use it until the final index is valid.
CREATE TABLE session_opening_search (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  document text NOT NULL,
  CONSTRAINT session_opening_search_pkey PRIMARY KEY (workspace_id, session_id),
  CONSTRAINT session_opening_search_session_fk FOREIGN KEY (workspace_id, session_id)
    REFERENCES sessions(workspace_id, id) ON UPDATE CASCADE ON DELETE CASCADE
);

-- The separator cannot occur in one of the whitespace-delimited search
-- words. A candidate match is always rechecked against the original fields.
CREATE FUNCTION session_opening_search_document(title text, opening text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path TO pg_catalog
RETURN coalesce(title, '') || E'\n' || opening;
REVOKE ALL ON FUNCTION session_opening_search_document(text, text) FROM PUBLIC;

ALTER TABLE session_opening_search ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_opening_search FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_opening_search FOR SELECT USING (
  opengeni_private.workspace_rls_visible(account_id, workspace_id)
  AND session_reference_visible(account_id, workspace_id, session_id)
);
CREATE POLICY session_opening_search_pattern ON session_opening_search AS RESTRICTIVE FOR SELECT
  USING (document ILIKE nullif(pg_catalog.current_setting('opengeni.session_opening_search_pattern', true), ''));
CREATE POLICY session_opening_search_insert ON session_opening_search FOR INSERT WITH CHECK (
  opengeni_private.workspace_rls_visible(account_id, workspace_id)
  AND EXISTS (SELECT FROM sessions s WHERE s.id = session_opening_search.session_id
    AND s.workspace_id = session_opening_search.workspace_id
    AND s.account_id = session_opening_search.account_id
    AND session_opening_search_document(s.title, s.initial_message) = session_opening_search.document)
);
CREATE POLICY session_opening_search_update ON session_opening_search FOR UPDATE
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND EXISTS (SELECT FROM sessions s WHERE s.id = session_opening_search.session_id
    AND s.workspace_id = session_opening_search.workspace_id
    AND s.account_id = session_opening_search.account_id
    AND session_opening_search_document(s.title, s.initial_message) = session_opening_search.document));
CREATE POLICY session_opening_search_relation_owner ON session_opening_search FOR ALL
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid = 'session_opening_search'::regclass)
    AND pg_catalog.current_setting('opengeni.session_opening_search_maintenance', true) = '1')
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid = 'session_opening_search'::regclass)
    AND pg_catalog.current_setting('opengeni.session_opening_search_maintenance', true) = '1');

DO $migration$
DECLARE
  owner_role name := current_user;
  application_role name;
BEGIN
  -- Runtime GUCs cannot access this arm; only the schema owner can. The
  -- backfill pins the source row against deletion through its FK and opens
  -- the canonical table's owner-only policies in its own transactions.
  EXECUTE format('CREATE POLICY session_opening_search_backfill_read ON sessions FOR SELECT TO %I USING (current_setting(%L, true) = %L)',
    owner_role, 'opengeni.session_opening_search_backfill', '1');
  EXECUTE format('CREATE POLICY session_opening_search_backfill_lock ON sessions FOR UPDATE TO %I USING (current_setting(%L, true) = %L) WITH CHECK (false)',
    owner_role, 'opengeni.session_opening_search_backfill', '1');

  REVOKE ALL ON TABLE session_opening_search FROM PUBLIC;
  FOR application_role IN
    SELECT role.rolname FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) AS configured(value) JOIN pg_roles role ON role.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE session_opening_search FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE session_opening_search TO %I', application_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION session_opening_search_document(text, text) TO %I', application_role);
  END LOOP;
END
$migration$;

CREATE FUNCTION mirror_session_opening_search() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  previous_pattern text;
  previous_maintenance text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.title, NEW.initial_message, NEW.account_id, NEW.workspace_id)
      IS NOT DISTINCT FROM (OLD.title, OLD.initial_message, OLD.account_id, OLD.workspace_id) THEN
      RETURN NEW;
    END IF;
  END IF;
  previous_pattern := current_setting('opengeni.session_opening_search_pattern', true);
  previous_maintenance := current_setting('opengeni.session_opening_search_maintenance', true);
  -- Upsert also checks SELECT. Let it see the old mirror, but only under
  -- the ordinary canonical session visibility policy.
  PERFORM set_config('opengeni.session_opening_search_pattern', '%', true);
  PERFORM set_config('opengeni.session_opening_search_maintenance', '1', true);
  INSERT INTO session_opening_search (account_id, workspace_id, session_id, document)
  VALUES (NEW.account_id, NEW.workspace_id, NEW.id, session_opening_search_document(NEW.title, NEW.initial_message))
  ON CONFLICT (workspace_id, session_id) DO UPDATE
  SET account_id = excluded.account_id, document = excluded.document;
  PERFORM set_config('opengeni.session_opening_search_pattern', coalesce(previous_pattern, ''), true);
  PERFORM set_config('opengeni.session_opening_search_maintenance', coalesce(previous_maintenance, ''), true);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION mirror_session_opening_search() FROM PUBLIC;

-- Owner routines can write sessions on an application connection. Do not
-- resolve that caller's temporary relations before the canonical projection.
DO $mirror_search_path$
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION mirror_session_opening_search() SET search_path = pg_catalog, %I, pg_temp',
    current_schema());
END
$mirror_search_path$;

CREATE TRIGGER sessions_opening_search_mirror
  AFTER INSERT OR UPDATE OF title, initial_message, account_id, workspace_id ON sessions
  FOR EACH ROW EXECUTE FUNCTION mirror_session_opening_search();
