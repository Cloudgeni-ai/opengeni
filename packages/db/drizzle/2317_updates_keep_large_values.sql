-- deployment-mode: rolling
-- Every update of a turn or a model history row wrote the row's large values
-- again, also one that only set active = false. The read-only guard compared
-- to_jsonb(NEW) with to_jsonb(OLD) for a secret scrub, and outside a scrub its
-- marker is usually unset: NULL = 'v1' is NULL, so AND went on to that
-- comparison. Handing NEW over whole unpacks its large values into the row,
-- and PostgreSQL then stores them anew and leaves the old ones behind.
--
-- The marker now has its own IF, which NULL ends. The rules are the same.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION refuse_imported_archive_execution()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  archive_id text;
  archive_state text;
BEGIN
  -- 1091: a secret scrub may rewrite the text an archived or imported session
  -- keeps: only the content columns of its turns, model history and goal,
  -- with every other column unchanged. It never inserts, and attempts and
  -- the wake outbox stay refused, so new execution stays refused.
  IF TG_OP = 'UPDATE' THEN
    -- On its own: naming NEW whole below copies the row's large values.
    IF current_setting('opengeni.session_secret_redaction', true) = 'v1' THEN
      IF (TG_TABLE_NAME = 'session_turns'
          AND (to_jsonb(NEW) - ARRAY['prompt', 'model_context', 'metadata', 'goal_snapshot', 'updated_at'])
            IS NOT DISTINCT FROM
            (to_jsonb(OLD) - ARRAY['prompt', 'model_context', 'metadata', 'goal_snapshot', 'updated_at']))
        OR (TG_TABLE_NAME = 'session_history_items'
          AND (to_jsonb(NEW) - ARRAY['item', 'item_ordered', 'updated_at'])
            IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['item', 'item_ordered', 'updated_at']))
        OR (TG_TABLE_NAME = 'session_goals'
          AND (to_jsonb(NEW) - ARRAY['text', 'success_criteria', 'evidence', 'rationale',
              'paused_reason', 'updated_at'])
            IS NOT DISTINCT FROM
            (to_jsonb(OLD) - ARRAY['text', 'success_criteria', 'evidence', 'rationale',
              'paused_reason', 'updated_at']))
      THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  SELECT imported_archive_import_id, content_archive_state INTO archive_id, archive_state
  FROM sessions
  WHERE workspace_id = NEW.workspace_id AND id = NEW.session_id FOR NO KEY UPDATE;
  IF archive_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'OG002', MESSAGE = 'SESSION_IMPORTED_READ_ONLY';
  END IF;
  IF archive_state IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'OG002', MESSAGE = 'SESSION_ARCHIVED_READ_ONLY';
  END IF;
  RETURN NEW;
END;
$function$;

-- Replacing a function drops its settings.
DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION refuse_imported_archive_execution() SET search_path=pg_catalog,%I,pg_temp',
    current_schema());
END $pin$;
