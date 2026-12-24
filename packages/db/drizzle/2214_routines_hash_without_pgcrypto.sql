-- deployment-mode: rolling
-- An installation can keep its tables in a schema of its own while pgcrypto
-- lives in `public`. Nine routines could not hash there: eight call digest()
-- with a pinned search_path that leaves `public` out, and
-- activate_session_tenancy_product() looks for digest() in the installation's
-- schema. Each call stopped with "function digest(...) does not exist".
--
-- They now call sha256(), which PostgreSQL has built in. It returns the same
-- bytes as digest(..., 'sha256'), so every stored hash still matches, and the
-- pinned search paths stay as narrow as they are.
--
-- Functions only: no table is locked, rewritten or scanned. Owners, grants and
-- settings stay as they are, and the previous release calls them the same way.
SET LOCAL lock_timeout = '5s';

DO $builtin_sha256$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  digest_call constant text := '(("[^"]+"|\m[a-z_][a-z0-9_]*)\.)?\mdigest\s*\(';
  algorithm constant text := ',\s*''sha256''\s*\)';
  target record;
  routine oid;
  definition text;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      (data_schema, 'accept_turn_personal_resource_attachment', 1),
      (data_schema, 'activate_session_tenancy_product', 2),
      (data_schema, 'admit_scheduled_task_run_connection_authorities', 1),
      (data_schema, 'bind_scheduled_task_run_connection_authorities', 2),
      (data_schema, 'digest_turn_personal_resource_snapshot', 1),
      (data_schema, 'mutate_self_personal_github_repository_selection', 1),
      (data_schema, 'resolve_accepted_connection_use', 2),
      ('opengeni_private', 'capture_accepted_turn_connection_authorities', 4),
      ('opengeni_private', 'capture_scheduled_turn_connection_authorities', 1)
    ) AS expected(schema_name, routine_name, calls)
  LOOP
    -- STRICT: each name has exactly one routine.
    SELECT candidate.oid INTO STRICT routine
    FROM pg_catalog.pg_proc candidate
    WHERE candidate.pronamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(target.schema_name))
      AND candidate.proname = target.routine_name;
    definition := pg_catalog.pg_get_functiondef(routine);
    -- Already changed: running this file again changes nothing.
    CONTINUE WHEN pg_catalog.regexp_count(definition, digest_call) = 0
      AND pg_catalog.regexp_count(definition, '\msha256\s*\(') = target.calls;
    IF pg_catalog.regexp_count(definition, digest_call) <> target.calls
      OR pg_catalog.regexp_count(definition, algorithm) <> target.calls
    THEN
      RAISE EXCEPTION '%() is not the expected definition', target.routine_name
        USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.regexp_replace(definition, digest_call, 'pg_catalog.sha256(', 'g');
    definition := pg_catalog.regexp_replace(definition, algorithm, ')', 'g');
    EXECUTE definition;
  END LOOP;
END
$builtin_sha256$;
