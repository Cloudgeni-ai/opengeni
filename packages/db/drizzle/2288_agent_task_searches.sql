-- deployment-mode: rolling
-- Who must hear of a task is worked out by one search of the workspace at a
-- time (docs/design/agent-tasks.md). This keeps how far the last one had seen.
--
-- A chat that stops writes nothing here. The search asks the chats' own
-- activity (session_event_cursors, 1878) what was written since, by transaction
-- ID, so that a transaction that commits late isn't missed either.
--
-- Rolling: a new table, a nullable column on a table that nothing writes yet,
-- and a function that the runtime may not call until a later release grants it.
-- contract-step: the previous release is unaffected; every revoke below is on what this file creates.

ALTER TABLE agent_task_counters ADD COLUMN changed_xid xid8;
COMMENT ON COLUMN agent_task_counters.changed_xid IS 'The last transaction that wrote tasks in the workspace.';

CREATE TABLE agent_task_searches (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  -- Every transaction before this one had ended when the last search began.
  seen_xid xid8 NOT NULL DEFAULT '0',
  searched_at timestamptz,
  rest_until timestamptz NOT NULL DEFAULT '-infinity',
  CONSTRAINT agent_task_searches_pkey PRIMARY KEY (workspace_id),
  CONSTRAINT agent_task_searches_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE agent_task_searches IS 'How far the last search for task news in a workspace had seen, and when the next may start.';

ALTER TABLE agent_task_searches ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_task_searches FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON agent_task_searches
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE agent_task_searches FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE agent_task_searches FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE agent_task_searches TO %I', application_role);
  END LOOP;
END
$grants$;

DO $migration$
DECLARE
  data_schema constant text := current_schema();
  owner_role name;
  counters text;
  searches text;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;

  counters := pg_catalog.format('select:%I.agent_task_counters', data_schema);
  searches := pg_catalog.format('select:%I.agent_task_searches', data_schema);
  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  VALUES ('agent_task_searches', counters), ('agent_task_searches', searches)
  ON CONFLICT DO NOTHING;
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON agent_task_counters FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, counters);
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON agent_task_searches FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, searches);

  -- Workspaces where a search may start now. Whether anything has changed there
  -- is asked per workspace, under its own access.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.list_agent_task_searches_v1(p_limit integer)
    RETURNS TABLE(account_id uuid, workspace_id uuid)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    #variable_conflict use_column
    DECLARE
      maintenance_claim uuid := opengeni_private.maintenance_claim_open('agent_task_searches');
    BEGIN
      RETURN QUERY
      SELECT C.account_id, C.workspace_id
      FROM agent_task_counters C
      JOIN workspaces W ON W.id = C.workspace_id
      LEFT JOIN agent_task_searches S ON S.workspace_id = C.workspace_id
      WHERE W.settings -> 'agentTasksEnabled' = 'true'::jsonb
        AND (S.rest_until IS NULL OR S.rest_until <= clock_timestamp())
      ORDER BY S.rest_until NULLS FIRST, C.workspace_id
      LIMIT least(greatest(p_limit, 0), 1000);
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
    $body$
  $definition$, data_schema);
  REVOKE ALL ON FUNCTION opengeni_private.list_agent_task_searches_v1(integer) FROM PUBLIC;
END
$migration$;
