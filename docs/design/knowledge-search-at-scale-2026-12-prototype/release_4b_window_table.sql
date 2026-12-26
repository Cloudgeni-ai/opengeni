-- deployment-mode: rolling
-- Release 4b (prototype): the window table and prune routine, granted at
-- creation because the previous release (4a) already registers the routine.
CREATE TABLE opengeni_private.knowledge_search_windows (
  handle uuid PRIMARY KEY,
  data_schema text NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  reader_digest text NOT NULL,
  query_hash text NOT NULL,
  window_version integer NOT NULL,
  path text NOT NULL,
  entry_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX knowledge_search_windows_expiry
  ON opengeni_private.knowledge_search_windows (data_schema, expires_at);
REVOKE ALL ON TABLE opengeni_private.knowledge_search_windows FROM PUBLIC;

DO $knowledge_search_windows$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.prune_knowledge_search_windows_v1(p_limit integer)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_pruned integer;
    BEGIN
      DELETE FROM opengeni_private.knowledge_search_windows w
      WHERE w.handle IN (
        SELECT expired.handle
        FROM opengeni_private.knowledge_search_windows expired
        WHERE expired.data_schema = %1$L
          AND expired.expires_at < pg_catalog.now()
        ORDER BY expired.expires_at
        LIMIT least(greatest(coalesce(p_limit, 1), 1), 10000)
        FOR UPDATE SKIP LOCKED);
      GET DIAGNOSTICS v_pruned = ROW_COUNT;
      RETURN v_pruned;
    END
    $body$
  $definition$, data_schema);
END
$knowledge_search_windows$;

REVOKE ALL ON FUNCTION opengeni_private.prune_knowledge_search_windows_v1(integer) FROM PUBLIC;

DO $knowledge_search_windows_runtime_grant$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.prune_knowledge_search_windows_v1(integer) TO %I',
      application_role
    );
  END LOOP;
END $knowledge_search_windows_runtime_grant$;
