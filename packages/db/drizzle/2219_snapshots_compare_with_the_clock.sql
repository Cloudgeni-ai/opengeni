-- deployment-mode: rolling
-- An attempt's Skill snapshot and its instruction snapshot are made by the first
-- request that needs them; the next ones read the stored row and check it. One
-- of the checks refuses a row from the future, and measured that against the
-- start of the reading transaction. Of two requests at the same time, the one
-- that began first can get the attempt's lock last. It then found a row made
-- after its own start and failed with "failed canonical integrity checks",
-- although nothing was wrong with the row.
--
-- The check now compares with the clock. A row that really is from the future is
-- still refused, and so is every other fault.
--
-- Each replacement must match its routine exactly once, so a routine that
-- another migration changed at the same place stops this one instead of losing
-- that change. Owner, grants and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $snapshots_compare_with_the_clock$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ('preference_registry_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
        'snapshot.created_at > transaction_timestamp()',
        'snapshot.created_at > clock_timestamp()'),
      ('preference_registry_accepted_snapshot_for_recovery(uuid,uuid,uuid,uuid,integer,text,timestamptz)',
        'frozen.created_at > transaction_timestamp()',
        'frozen.created_at > clock_timestamp()'),
      ('workspace_instruction_policy_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
        'snapshot.created_at > transaction_timestamp()',
        'snapshot.created_at > clock_timestamp()')
    ) AS edits(signature, old_text, new_text)
  LOOP
    -- Resolve in this deployment's own data schema: a dedicated-schema
    -- migration run also carries `public` on its search path.
    routine := pg_catalog.to_regprocedure(
      pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || edit.signature
    );
    IF routine IS NULL THEN
      RAISE EXCEPTION '% is missing', edit.signature USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.pg_get_functiondef(routine);
    -- Already changed: running this file again changes nothing.
    CONTINUE WHEN pg_catalog.strpos(definition, edit.new_text) > 0;
    IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, edit.old_text, ''))
      <> pg_catalog.length(edit.old_text)
    THEN
      RAISE EXCEPTION '% is not the expected definition', edit.signature
        USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(definition, edit.old_text, edit.new_text);
  END LOOP;
END
$snapshots_compare_with_the_clock$;
