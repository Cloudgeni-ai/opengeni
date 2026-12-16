-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: both ADD COLUMNs take ACCESS EXCLUSIVE anyway and only change the catalog; locking sessions first matches event writers (session, then cursor), so a writer waits instead of deadlocking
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
-- * session_event_cursors.scheduled_task_id: the same value on the session's
--   event cursor row, where its activity lives (1878). A folded list in
--   activity order walks one automation's runs by activity there (1929's
--   partial index holds runs only, so ordinary chats' activity writes pay
--   nothing for it). A new cursor starts with its session's value, and a
--   sessions trigger copies every later change, in the same transaction.
--
-- Why a column: under row-level security PostgreSQL uses a condition as an
-- index condition only when it is leakproof. `metadata ->> ...` is not, so an
-- index on that expression is never used for the application role and every
-- lookup of one automation's runs scanned the whole workspace. Text equality
-- on a column is leakproof.
--
-- Existing runs are filled by 1926 in small batches while writers continue,
-- through 1925's helper index and the owner-only policy below, which 1927
-- drops; the copy trigger fills their cursors. This file only changes the
-- catalog: ADD COLUMN without a default rewrites nothing, so the table locks
-- last as long as the catalog update.
--
-- Rolling: the previous release neither names nor reads either column; its
-- inserts and metadata updates are filled by the triggers, and forks copy the
-- row through the same trigger. Both new trigger functions are SECURITY
-- INVOKER, so readiness checks of the previous release accept them.
SET LOCAL lock_timeout = '5s';

LOCK TABLE sessions, session_event_cursors IN ACCESS EXCLUSIVE MODE;

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS scheduled_task_id text;
COMMENT ON COLUMN sessions.scheduled_task_id IS 'The automation (metadata.scheduledTaskId) this chat is a run of; derived by trigger, never written directly.';
ALTER TABLE session_event_cursors ADD COLUMN IF NOT EXISTS scheduled_task_id text;
COMMENT ON COLUMN session_event_cursors.scheduled_task_id IS 'sessions.scheduled_task_id of this session, copied by trigger; never written directly.';

CREATE FUNCTION derive_session_scheduled_task_id() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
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

CREATE OR REPLACE FUNCTION initialize_session_event_cursors_for_inserted_sessions() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
BEGIN
  INSERT INTO session_event_cursors (
    session_id,
    account_id,
    workspace_id,
    last_sequence,
    activity_at,
    activity_xid,
    scheduled_task_id
  )
  -- A session row must exist before any event can reference it, so a newly
  -- inserted session has no durable event history yet. Some lifecycle
  -- functions pre-seed sessions.last_sequence for events they insert later in
  -- the same transaction; copying that future projection here would make the
  -- first real event look like a duplicate.
  -- 1878: the cursor starts with the session's activity.
  -- 1924: and with the automation it is a run of.
  SELECT id, account_id, workspace_id, 0, updated_at, activity_xid, scheduled_task_id
  FROM inserted_sessions
  ON CONFLICT (session_id) DO NOTHING;
  RETURN NULL;
END
$$;

-- Copies a change of sessions.scheduled_task_id to the session's event
-- cursor, with the same access rules as 1878's activity copy: it runs as the
-- writer, and a table-owner caller (a SECURITY DEFINER writer, or 1926's
-- fill) already holds the workspace tenancy fence and opens the
-- transaction-local fenced-access capability the owner's cursor policy asks
-- for. The value changes only with the columns it derives from, so this
-- fires rarely.
CREATE FUNCTION mirror_session_scheduled_task_to_event_cursor() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  fenced_access_capability_id uuid;
  attempt integer;
BEGIN
  FOR attempt IN 1..2 LOOP
    UPDATE session_event_cursors cursor
    SET scheduled_task_id = NEW.scheduled_task_id
    WHERE cursor.session_id = NEW.id
      AND cursor.workspace_id = NEW.workspace_id;
    IF FOUND THEN
      EXIT;
    END IF;
    IF attempt = 2 OR NOT pg_catalog.pg_has_role(
      current_user,
      (SELECT relation.relowner FROM pg_catalog.pg_class relation WHERE relation.oid = TG_RELID),
      'USAGE'
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event cursor is missing for a session automation change';
    END IF;
    fenced_access_capability_id :=
      opengeni_private.open_session_tenancy_fenced_access(
        session_tenancy_fence_target_schema()
      );
  END LOOP;
  IF fenced_access_capability_id IS NOT NULL THEN
    PERFORM opengeni_private.close_session_tenancy_fenced_access(
      fenced_access_capability_id
    );
  END IF;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION mirror_session_scheduled_task_to_event_cursor() FROM PUBLIC;

-- WHEN, not UPDATE OF: the BEFORE trigger derives the value without it being
-- a SET target.
CREATE TRIGGER sessions_mirror_scheduled_task_to_event_cursor
AFTER UPDATE ON sessions
FOR EACH ROW
WHEN (OLD.scheduled_task_id IS DISTINCT FROM NEW.scheduled_task_id)
EXECUTE FUNCTION mirror_session_scheduled_task_to_event_cursor();

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.initialize_session_event_cursors_for_inserted_sessions() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
  EXECUTE format(
    'ALTER FUNCTION %I.mirror_session_scheduled_task_to_event_cursor() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
END
$pin$;

-- 1926's batches read and write sessions as the migration owner, which FORCE
-- RLS otherwise binds to the GUC-scoped workspace policy. Only the exact
-- table owner with the transaction-local capability migrate.ts sets for that
-- file passes; the application role never does. Dropped by 1927.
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
