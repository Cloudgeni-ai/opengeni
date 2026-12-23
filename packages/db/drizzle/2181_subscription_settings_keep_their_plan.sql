-- deployment-mode: rolling
-- subscription_effective_settings was LANGUAGE sql with its own search_path.
-- PostgreSQL cannot inline such a function, and plans its query again in every
-- statement that calls it: about ten times the work of running it. One read of
-- the client configuration calls it once or more, depending on which
-- subscription providers are enabled.
--
-- The same query now runs from PL/pgSQL, which keeps its plan for as long as
-- the connection lives. plan_cache_mode makes that start at the first call
-- rather than the sixth. The query looks up at most two rows by unique key
-- (account_id, workspace_id), so one plan suits every caller. PostgreSQL still
-- plans again when the role, row security, the table or its statistics change.
--
-- Only the language and that setting change. The query text, arguments, result,
-- search_path, STABLE, caller's rights, owner and grants stay as they were, so
-- old and new code can run side by side.
--
-- Rollback: a new migration that runs CREATE OR REPLACE FUNCTION with the
-- definition from 0977_baseline_01.sql (LANGUAGE sql STABLE) and the
-- installation's search_path. That also drops the plan_cache_mode setting.
SET LOCAL lock_timeout = '5s';

DO $keep_plan$
DECLARE
  routine regprocedure := 'subscription_effective_settings(uuid,uuid)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(routine);
  body text;
  language_name text;
BEGIN
  SELECT procedure.prosrc, language.lanname INTO STRICT body, language_name
    FROM pg_catalog.pg_proc procedure
    JOIN pg_catalog.pg_language language ON language.oid = procedure.prolang
    WHERE procedure.oid = routine;
  IF language_name = 'plpgsql' THEN
    RETURN;
  END IF;

  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, E'\n LANGUAGE sql\n'), 1)
      IS DISTINCT FROM 2
    OR pg_catalog.array_length(pg_catalog.string_to_array(definition, body), 1)
      IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION '% is not the SQL function 2181 expects', routine;
  END IF;

  definition := pg_catalog.replace(
    definition,
    body,
    E'\nBEGIN\n  RETURN (\n'
      || pg_catalog.regexp_replace(body, ';?\s*$', '')
      || E'\n  );\nEND\n'
  );
  EXECUTE pg_catalog.replace(
    definition,
    E'\n LANGUAGE sql\n',
    E'\n LANGUAGE plpgsql\n SET plan_cache_mode TO ''force_generic_plan''\n'
  );
END;
$keep_plan$;
