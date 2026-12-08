-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: one short update of the compact event cursor table, one row per session (not per event); both tables are held exclusively for that statement only
-- online-safety-exception: explicit-lock: the cursor ALTER, the sessions trigger and the RLS window take ACCESS EXCLUSIVE on both tables anyway; locking sessions first matches event writers (session, then cursor), so a writer waits instead of deadlocking
-- A session's activity (when something last happened in it, and the xid of
-- the transaction that did it) moves to its compact event cursor row, next to
-- last_sequence. Lists, filters and the public updatedAt read it from there.
-- Today every semantic event append also rewrites the wide sessions row
-- (last_sequence and updated_at): a non-HOT update across every sessions
-- index and row trigger, under the session row lock. The follow-up contract
-- step drops that projection write, so an event append only writes the
-- cursor row it already locks.
--
-- This expand step:
-- * adds session_event_cursors.activity_at and activity_xid;
-- * the event cursor trigger stamps them, in the cursor update it already
--   makes, for the same events that advance sessions.updated_at, with the
--   same values (greatest of the old time and the statement time; the
--   writer's xid);
-- * a new sessions trigger copies every other activity change (a session
--   write that sets updated_at, a channel move that restamps activity_xid)
--   to the cursor, so the cursor always carries the latest activity;
-- * new cursors start with their session's activity;
-- * existing cursors are backfilled from their session.
--
-- Rolling: the previous release keeps reading and writing sessions.updated_at
-- and sessions.last_sequence, which the event trigger still maintains; new
-- binaries read the cursor, which matches them. The sessions trigger takes
-- the cursor lock after the session row lock, the canonical event-writer
-- order (session, then cursor). The new trigger function is SECURITY
-- INVOKER, so readiness checks of the previous release accept it.
-- The migration owner is NOSUPERUSER NOBYPASSRLS, so FORCE RLS is lifted for
-- the backfill and restored before commit; those locks exclude every other
-- reader and writer of both tables until commit.
-- Event writers lock a session before its cursor. This migration needs both
-- tables exclusively (the cursor ALTER, the sessions trigger, the RLS window),
-- so it takes them first and in that order: locking the cursor table first
-- would deadlock with a writer that holds its session and waits for its cursor.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

LOCK TABLE sessions, session_event_cursors IN ACCESS EXCLUSIVE MODE;

ALTER TABLE session_event_cursors
  ADD COLUMN IF NOT EXISTS activity_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS activity_xid xid8;

CREATE OR REPLACE FUNCTION advance_session_event_cursors_for_inserted_events() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  fenced_access_capability_id uuid;
  inserted_group record;
  current_sequence integer;
BEGIN
  PERFORM pg_catalog.set_config(
    'opengeni.session_variable_set_attachments_v1',
    '1',
    true
  );
  fenced_access_capability_id :=
    opengeni_private.open_session_tenancy_fenced_access(
      session_tenancy_fence_target_schema()
    );
  FOR inserted_group IN
    SELECT
      account_id,
      workspace_id,
      session_id,
      MIN(sequence)::integer AS first_sequence,
      MAX(sequence)::integer AS last_sequence,
      MAX(sequence) FILTER (WHERE "event".type in ('agent.message.completed', 'turn.completed', 'turn.failed', 'session.requiresAction', 'session.humanInput.requested', 'tool.auth_needed', 'credential.auth_needed', 'goal.completed', 'goal.paused', 'goal.progress', 'goal.rewrite.proposed', 'rig.setup.failed', 'sandbox.operation.failed', 'sandbox.box.lost', 'workspace.revision.degraded', 'machine.op.failed', 'machine.link.lost', 'session.event.envelope_omitted')
    and "event".duplicate_of_event_id is null
    and ("event".turn_association is null or "event".turn_association = 'current')
    and ("event".type <> 'agent.message.completed' or coalesce("event".payload ->> 'text', '') <> '')
    and ("event".type <> 'agent.message.completed' or coalesce("event".payload ->> 'phase', '') <> 'commentary')
    -- 1289: an answer that is the no-reply token is nothing for the person.
    and ("event".type <> 'agent.message.completed'
      or not opengeni_private.no_reply_text_v1("event".payload ->> 'text'))
    and ("event".type <> 'turn.completed'
      or not opengeni_private.no_reply_text_v1("event".payload ->> 'output')
      or coalesce("event".payload ->> 'reply', '') <> '')
    and ("event".type <> 'turn.completed' or ("event".payload ->> 'segmentLimit') = 'session_usage_limit' or (
      not ("event".payload ?| array['maintenance', 'segmentLimit'])
      and ((
        coalesce(nullif("event".payload -> 'output', 'null'::jsonb), "event".payload -> 'result') is not null
        and coalesce(nullif("event".payload -> 'output', 'null'::jsonb), "event".payload -> 'result') not in ('null'::jsonb, '""'::jsonb)
      ) or coalesce("event".payload ->> 'reply', '') <> '')
    )))::integer AS last_meaningful_sequence,
      COUNT(*)::integer AS sequence_count,
      COUNT(DISTINCT sequence)::integer AS distinct_sequence_count,
      BOOL_OR(type NOT IN (
        'agent.message.delta',
        'agent.reasoning.delta',
        'sandbox.command.output.delta',
        'terminal.pty.output.delta'
      )) AS advances_activity,
      BOOL_OR(type NOT IN (
        'agent.message.delta',
        'agent.reasoning.delta',
        'sandbox.command.output.delta',
        'terminal.pty.output.delta',
        'sandbox.box.created',
        'sandbox.box.terminated',
        'sandbox.box.snapshot',
        'sandbox.env.drift',
        'session.route.reconciled',
        'workspace.revision.captured',
        'machine.op.recovered',
        'machine.link.restored',
        'machine.runner.restarted'
      )) AS advances_updated_at
    FROM inserted_session_events event
    GROUP BY account_id, workspace_id, session_id
    ORDER BY workspace_id, session_id
  LOOP
    SELECT last_sequence
    INTO current_sequence
    FROM session_event_cursors
    WHERE account_id = inserted_group.account_id
      AND workspace_id = inserted_group.workspace_id
      AND session_id = inserted_group.session_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event cursor is missing for an inserted event';
    END IF;
    IF inserted_group.distinct_sequence_count <> inserted_group.sequence_count
      OR inserted_group.first_sequence <> current_sequence + 1
      OR inserted_group.last_sequence <> current_sequence + inserted_group.sequence_count
    THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event insert does not exactly continue the durable cursor',
        DETAIL = pg_catalog.format(
          'workspace_id=%s session_id=%s current=%s first=%s last=%s count=%s distinct=%s',
          inserted_group.workspace_id,
          inserted_group.session_id,
          current_sequence,
          inserted_group.first_sequence,
          inserted_group.last_sequence,
          inserted_group.sequence_count,
          inserted_group.distinct_sequence_count
        );
    END IF;

    UPDATE session_event_cursors
    SET last_sequence = inserted_group.last_sequence,
        last_meaningful_sequence = greatest(last_meaningful_sequence, coalesce(inserted_group.last_meaningful_sequence, 0)),
        revision = revision + 1,
        updated_at = pg_catalog.now(),
        -- 1878: the session's activity, stamped by the same events and with
        -- the same values as the sessions.updated_at projection below.
        activity_at = CASE WHEN inserted_group.advances_updated_at
          THEN greatest(coalesce(activity_at, '-infinity'::timestamptz), statement_timestamp())
          ELSE activity_at END,
        activity_xid = CASE WHEN inserted_group.advances_updated_at
          THEN pg_current_xact_id()
          ELSE activity_xid END
    WHERE account_id = inserted_group.account_id
      AND workspace_id = inserted_group.workspace_id
      AND session_id = inserted_group.session_id
      AND last_sequence = current_sequence;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = '40001',
        MESSAGE = 'session event cursor changed while applying an inserted event statement';
    END IF;

    -- The wide column remains a semantic compatibility projection only. Raw
    -- batches leave it untouched; semantic SQL functions and old binaries are
    -- synchronized here even when they started from a stale projection.
    IF inserted_group.advances_activity THEN
      IF inserted_group.advances_updated_at THEN
        UPDATE sessions session
        SET last_sequence = inserted_group.last_sequence,
            updated_at = greatest(session.updated_at, statement_timestamp())
        WHERE session.account_id = inserted_group.account_id
          AND session.workspace_id = inserted_group.workspace_id
          AND session.id = inserted_group.session_id;
      ELSE
        UPDATE sessions session
        SET last_sequence = inserted_group.last_sequence
        WHERE session.account_id = inserted_group.account_id
          AND session.workspace_id = inserted_group.workspace_id
          AND session.id = inserted_group.session_id;
      END IF;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING
          ERRCODE = '55000',
          MESSAGE = 'session projection is missing for an inserted semantic event';
      END IF;
    END IF;
  END LOOP;
  PERFORM opengeni_private.close_session_tenancy_fenced_access(
    fenced_access_capability_id
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  IF fenced_access_capability_id IS NOT NULL THEN
    PERFORM opengeni_private.close_session_tenancy_fenced_access(
      fenced_access_capability_id
    );
  END IF;
  RAISE;
END
$$;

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
    activity_xid
  )
  -- A session row must exist before any event can reference it, so a newly
  -- inserted session has no durable event history yet. Some lifecycle
  -- functions pre-seed sessions.last_sequence for events they insert later in
  -- the same transaction; copying that future projection here would make the
  -- first real event look like a duplicate.
  -- 1878: the cursor starts with the session's activity.
  SELECT id, account_id, workspace_id, 0, updated_at, activity_xid
  FROM inserted_sessions
  ON CONFLICT (session_id) DO NOTHING;
  RETURN NULL;
END
$$;

-- Copies a session write's activity change to its event cursor. It runs as
-- the writer: the runtime role sees the cursor under the same workspace
-- policies as the session it just updated. A SECURITY DEFINER caller runs as
-- the table owner, which already holds the workspace tenancy fence (every
-- session write requires it), and opens the transaction-local fenced-access
-- capability the owner's cursor policy asks for. No exception block: it would
-- open a subtransaction per session write, and an error rolls the capability
-- row back with everything else.
CREATE OR REPLACE FUNCTION mirror_session_activity_to_event_cursor() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  fenced_access_capability_id uuid;
  attempt integer;
BEGIN
  FOR attempt IN 1..2 LOOP
    UPDATE session_event_cursors cursor
    SET activity_at = CASE WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at
          THEN NEW.updated_at
          ELSE coalesce(cursor.activity_at, NEW.updated_at) END,
        activity_xid = NEW.activity_xid
    WHERE cursor.session_id = NEW.id
      AND cursor.workspace_id = NEW.workspace_id
      AND (cursor.activity_at, cursor.activity_xid) IS DISTINCT FROM (
        CASE WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at
          THEN NEW.updated_at
          ELSE coalesce(cursor.activity_at, NEW.updated_at) END,
        NEW.activity_xid
      );
    -- Updated, or visible and already current (the event trigger stamps
    -- the cursor itself before it writes the session).
    IF FOUND OR EXISTS (
      SELECT 1 FROM session_event_cursors cursor
      WHERE cursor.session_id = NEW.id
        AND cursor.workspace_id = NEW.workspace_id
    ) THEN
      EXIT;
    END IF;
    IF attempt = 2 OR NOT pg_catalog.pg_has_role(
      current_user,
      (SELECT relation.relowner FROM pg_catalog.pg_class relation WHERE relation.oid = TG_RELID),
      'USAGE'
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event cursor is missing for a session activity change';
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

REVOKE ALL ON FUNCTION mirror_session_activity_to_event_cursor() FROM PUBLIC;

-- WHEN, not UPDATE OF: the BEFORE trigger restamps activity_xid without it
-- being a SET target.
CREATE TRIGGER sessions_mirror_activity_to_event_cursor
AFTER UPDATE ON sessions
FOR EACH ROW
WHEN (
  OLD.updated_at IS DISTINCT FROM NEW.updated_at
  OR OLD.activity_xid IS DISTINCT FROM NEW.activity_xid
)
EXECUTE FUNCTION mirror_session_activity_to_event_cursor();

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.advance_session_event_cursors_for_inserted_events() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
  EXECUTE format(
    'ALTER FUNCTION %I.initialize_session_event_cursors_for_inserted_sessions() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
  EXECUTE format(
    'ALTER FUNCTION %I.mirror_session_activity_to_event_cursor() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
END
$pin$;

ALTER TABLE session_event_cursors NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sessions NO FORCE ROW LEVEL SECURITY;
UPDATE session_event_cursors cursor
SET activity_at = session.updated_at,
    activity_xid = session.activity_xid
FROM sessions session
WHERE session.id = cursor.session_id
  AND session.workspace_id = cursor.workspace_id
  AND cursor.activity_xid IS NULL;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE session_event_cursors FORCE ROW LEVEL SECURITY;
