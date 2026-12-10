-- deployment-mode: rolling
-- contract-step: #8600 (migration 1878) moved every list, filter and activity read to the event cursor, and #8602 removed the last fence on the event trigger advancing sessions.last_sequence; the previous release must contain both before this ships
-- Event appends stop writing the wide sessions row. Until now every semantic
-- event statement also ran UPDATE sessions SET last_sequence, updated_at: a
-- non-HOT write of the widest row, firing every sessions row trigger and
-- taking its row lock even when the caller held only KEY SHARE. Since 1878 the
-- session's activity lives on its compact event cursor row, stamped by this
-- same trigger, and the cursor has always been the sequence authority.
--
-- * advance_session_event_cursors_for_inserted_events keeps advancing the
--   cursor and stamping its activity, and no longer updates sessions.
--   sessions.last_sequence becomes a lagging compatibility column: legacy SQL
--   writers that allocate from it are still rebased by
--   normalize_legacy_session_event_sequence_from_cursor, and any write of it is
--   still clamped to the cursor by prevent_session_event_projection_regression.
--   sessions.updated_at is now the time of the session row's own last change;
--   activity is read from the cursor (1878).
-- * Live list invalidation followed activity through the sessions update
--   triggers. The cursor now raises the same per-session hint itself when its
--   activity or unread boundary moves. A session write that mirrors activity
--   to the cursor raises an identical payload in the same transaction, which
--   NOTIFY folds into one.
-- * connected_machine_audience_inventory files each person's machine notice
--   under the chat they used last. It ordered chats by sessions.updated_at,
--   which an event no longer advances, so it now orders them by the cursor's
--   activity_at like every other activity reader. Only that ORDER BY changes.
--
-- Rolling: the previous release reads activity and sequence from the cursor
-- and treats sessions.last_sequence only as a value that may lag it. Rollback
-- re-applies 1878's function body.
SET LOCAL lock_timeout = '5s';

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
        -- The session's activity (1878). sessions.updated_at and last_sequence
        -- are no longer written by event appends (1963).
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

CREATE OR REPLACE FUNCTION notify_session_list_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  workspace uuid;
  session uuid;
  subject text;
  all_scopes boolean := false;
BEGIN
  IF TG_TABLE_NAME = 'sessions' THEN
    IF TG_OP = 'DELETE' THEN
      workspace := OLD.workspace_id;
      all_scopes := true;
    ELSE
      workspace := NEW.workspace_id;
      session := NEW.id;
      IF TG_OP = 'UPDATE' THEN
        -- The former audience cannot resolve a revoked row. A workspace-only
        -- reconciliation hint removes it without disclosing the private ID.
        all_scopes := ROW(OLD.visibility, OLD.owner_subject_id, OLD.channel_id,
          OLD.parent_session_id, OLD.root_session_id, OLD.site_access_root_id,
          OLD.scope_subject_id, OLD.created_by_kind, OLD.created_by_subject_id, OLD.site_id)
          IS DISTINCT FROM ROW(NEW.visibility, NEW.owner_subject_id, NEW.channel_id,
          NEW.parent_session_id, NEW.root_session_id, NEW.site_access_root_id,
          NEW.scope_subject_id, NEW.created_by_kind, NEW.created_by_subject_id, NEW.site_id);
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'session_pins' THEN
    IF TG_OP = 'DELETE' THEN
      workspace := OLD.workspace_id; subject := OLD.subject_id; session := OLD.session_id;
    ELSE
      workspace := NEW.workspace_id; subject := NEW.subject_id; session := NEW.session_id;
    END IF;
  ELSIF TG_TABLE_NAME IN ('session_background_commands', 'sandbox_retained_processes',
      'session_turns', 'session_event_cursors') THEN
    IF TG_OP = 'DELETE' THEN
      workspace := OLD.workspace_id; session := OLD.session_id;
    ELSE
      workspace := NEW.workspace_id; session := NEW.session_id;
    END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN workspace := OLD.workspace_id;
    ELSE workspace := NEW.workspace_id;
    END IF;
    all_scopes := true;
  END IF;
  IF workspace IS NOT NULL THEN
    PERFORM pg_notify('opengeni_session_lists', json_build_object(
      'schema', TG_TABLE_SCHEMA, 'workspaceId', workspace,
      'sessionId', CASE WHEN all_scopes THEN NULL ELSE session END,
      'subjectId', subject, 'all', all_scopes OR session IS NULL)::text);
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS session_event_cursors_list_activity ON session_event_cursors;
CREATE TRIGGER session_event_cursors_list_activity
AFTER UPDATE OF activity_xid, last_meaningful_sequence ON session_event_cursors
FOR EACH ROW
WHEN (
  OLD.activity_xid IS DISTINCT FROM NEW.activity_xid
  OR OLD.last_meaningful_sequence IS DISTINCT FROM NEW.last_meaningful_sequence
)
EXECUTE FUNCTION notify_session_list_change();

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.advance_session_event_cursors_for_inserted_events() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
END
$pin$;

DO $inventory$
DECLARE
  anchor constant text :=
    'ORDER BY session.workspace_id = p_workspace_id DESC, session.updated_at DESC, session.id';
  replacement constant text :=
    'ORDER BY session.workspace_id = p_workspace_id DESC, (SELECT cursor.activity_at'
    || ' FROM session_event_cursors cursor WHERE cursor.session_id = session.id'
    || ' AND cursor.workspace_id = session.workspace_id) DESC NULLS LAST, session.id';
  definition text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.%s', pg_catalog.current_schema(),
    'connected_machine_audience_inventory(uuid, uuid, uuid, text, text, boolean)')::regprocedure);
  IF strpos(definition, replacement) > 0 THEN
    RETURN;
  END IF;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'connected machine audience inventory drift' USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(definition, anchor, replacement);
END
$inventory$;
