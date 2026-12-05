-- deployment-mode: rolling
-- The automation a session is a run of, as a plain column:
--
-- * sessions.scheduled_task_id: metadata.scheduledTaskId when the scheduler
--   started the chat (created by service `scheduler`, with the same
--   scheduledTaskId in its immutable creator context), else NULL. Any caller
--   can put that key in a chat's metadata; only the scheduler's own
--   provenance makes a chat a run, as for the scheduled Slack bot
--   (isTrustedScheduledSlackBotSession). Forks drop the key. Session lists
--   that fold repeat runs into one row per automation (scheduledRuns=group)
--   look runs up by it.
-- * A BEFORE trigger derives it on every insert and on every update of the
--   columns it reads or of itself, so no writer sets it and it can never
--   disagree with them.
--
-- Why a column: under row-level security PostgreSQL uses a condition as an
-- index condition only when it is leakproof. `metadata ->> ...` is not, so an
-- index on that expression is never used for the application role and every
-- lookup of one automation's runs scanned the whole workspace. Text equality
-- on a column is leakproof.
--
-- Existing runs are filled by 1792 in small batches while writers continue,
-- through 1791's helper index and the owner-only policy below, which 1793
-- drops. This file only changes the catalog: ADD COLUMN without a default
-- rewrites nothing, so its table lock lasts as long as the catalog update.
--
-- Rolling: the previous release neither names nor reads the column; its
-- inserts and metadata updates are filled by the trigger, and forks copy the
-- row through the same trigger.
SET LOCAL lock_timeout = '5s';

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS scheduled_task_id text;
COMMENT ON COLUMN sessions.scheduled_task_id IS 'The automation (metadata.scheduledTaskId) this chat is a run of; derived by trigger, never written directly.';

CREATE FUNCTION derive_session_scheduled_task_id() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  NEW.scheduled_task_id := CASE
    WHEN NEW.created_by_kind = 'service'
      AND NEW.created_by_subject_id = 'scheduler'
      AND jsonb_typeof(NEW.metadata -> 'scheduledTaskId') = 'string'
      AND NEW.created_by_context ->> 'scheduledTaskId' = NEW.metadata ->> 'scheduledTaskId'
    THEN nullif(NEW.metadata ->> 'scheduledTaskId', '')
  END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION derive_session_scheduled_task_id() FROM PUBLIC;
CREATE TRIGGER sessions_scheduled_task_id
  BEFORE INSERT OR UPDATE OF metadata, created_by_kind, created_by_subject_id,
    created_by_context, scheduled_task_id ON sessions
  FOR EACH ROW EXECUTE FUNCTION derive_session_scheduled_task_id();

-- 1792's batches read and write sessions as the migration owner, which FORCE
-- RLS otherwise binds to the GUC-scoped workspace policy. Only the exact
-- table owner with the transaction-local capability migrate.ts sets for that
-- file passes; the application role never does. Dropped by 1793.
CREATE POLICY sessions_scheduled_task_id_backfill ON sessions
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND pg_catalog.current_setting('opengeni.sessions_scheduled_task_id_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND pg_catalog.current_setting('opengeni.sessions_scheduled_task_id_backfill', true) = '1'
  );
