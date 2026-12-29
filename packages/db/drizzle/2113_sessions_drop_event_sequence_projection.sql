-- deployment-mode: rolling
-- contract-step: "perf(db): allocate session event sequences from the event cursor" (#9068); from a release containing it, no binary reads or writes sessions.last_sequence, and lists take activity from the event cursor since 1878. A release without "fix(db): read Console activity from the session event cursor before retiring the projection" (#9179) still counts Console sessions by sessions.updated_at, so there those counts and last activity come out too low; accepted, because that is display only
-- online-safety-exception: explicit-lock: the column drop, the trigger changes and the view swap take ACCESS EXCLUSIVE on both tables anyway; locking sessions first matches event writers (session, then cursor), so a writer waits instead of deadlocking
-- Contract step of 1878: an event append stops rewriting the sessions row.
--
-- Until now every semantic event insert also updated sessions.last_sequence
-- (and usually updated_at) from the AFTER STATEMENT cursor trigger. sessions
-- is a wide row (large jsonb columns, most of them TOASTed) with dozens of
-- indexes and row triggers, so each of those updates was a non-HOT tuple
-- version: a new heap tuple, an entry in every index, every row trigger, and
-- the WAL for all of it, per event group. The event cursor already holds the
-- authoritative last sequence and (since 1878) the session's activity, and it
-- is locked by the same writer, so the projection carried no information.
--
-- This step:
-- * the cursor trigger no longer updates sessions;
-- * every SQL routine that allocated an event sequence from
--   sessions.last_sequence (visibility transition, fork, fork runtime setup,
--   refused-create discard, membership removal) reads and locks the event
--   cursor instead, after the session row (the canonical order);
-- * the guards that kept the projection consistent with the cursor
--   (prevent_session_event_projection_regression and the deferred
--   assert_session_event_projection_not_ahead constraint trigger) go with it;
-- * session-list hints for activity now come from the cursor: a cursor
--   activity change notifies, and sessions_list_update no longer watches
--   updated_at. Every sessions.updated_at change is still copied to the cursor
--   by sessions_mirror_activity_to_event_cursor (1878), so a session write
--   that only bumps its activity still sends exactly one hint;
-- * insights_audience_sessions is recreated without the column;
-- * connected_machine_audience_inventory files each person's machine notice
--   under the chat they used last. It ordered chats by sessions.updated_at,
--   which an event no longer advances, so it now orders them by the cursor's
--   activity_at like every other activity reader. Only that ORDER BY changes;
-- * sessions.last_sequence is dropped.
--
-- No data moves: the cursor has carried every session's last sequence since
-- it was introduced, and the BEFORE INSERT legacy normalizer keeps rebasing a
-- stale single-row writer onto the cursor.
--
-- Rolling: the previous release must contain #9068. It then allocates from
-- the cursor and never names sessions.last_sequence; every activity reader
-- except the Console takes activity from the cursor since 1878, and the list
-- hint payload is unchanged.
-- Accepted effect, display only: a release without #9179 counts Console
-- sessions, and shows their last activity, by sessions.updated_at. Events no
-- longer advance that, so both come out too low on that staff page while such
-- a release runs beside this schema, or after going back to it. Nothing stored
-- is wrong, and a release with #9179 shows the right numbers again.
-- No lock_timeout of its own, so the runner retries the short lock wait.
SET LOCAL statement_timeout = '5min';

LOCK TABLE sessions, session_event_cursors IN ACCESS EXCLUSIVE MODE;

-- Change these routines where they stand. Each replacement must match its
-- routine exactly once, so a routine that another migration changed at the same
-- place stops this one instead of losing that change. Owner, grants and pinned
-- search_path stay as they are.
DO $sequence_routines$
DECLARE
  edit record;
  definition text;
  old_text text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ('transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)', $old$
  event_row_sequence integer;
  visibility_write_capability_id uuid := gen_random_uuid();
$old$, $new$
  event_row_sequence integer;
  -- 2113: the session's event sequence, from its event cursor.
  session_sequence integer;
  visibility_write_capability_id uuid := gen_random_uuid();
$new$),
      ('transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)', $old$
  THEN RAISE EXCEPTION 'session visibility transition is owner-only'
    USING ERRCODE = '42501'; END IF;

$old$, $new$
  THEN RAISE EXCEPTION 'session visibility transition is owner-only'
    USING ERRCODE = '42501'; END IF;
  -- The event cursor allocates every event sequence; take it after the
  -- session row, in the order every event insert locks them.
  SELECT cursor.last_sequence INTO session_sequence FROM session_event_cursors cursor
  WHERE cursor.account_id = p_account_id AND cursor.workspace_id = p_workspace_id
    AND cursor.session_id = p_session_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session event cursor is missing'
    USING ERRCODE = '55000'; END IF;

$new$),
      ('transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)', $old$
      FOREACH cancelled_update_id IN ARRAY cancelled_update_ids LOOP
        session_row.last_sequence := session_row.last_sequence + 1;
        INSERT INTO session_events (
$old$, $new$
      FOREACH cancelled_update_id IN ARRAY cancelled_update_ids LOOP
        session_sequence := session_sequence + 1;
        INSERT INTO session_events (
$new$),
      ('transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)', $old$
        ) VALUES (
          p_account_id, p_workspace_id, p_session_id, session_row.last_sequence,
          'system.update.cancelled',
$old$, $new$
        ) VALUES (
          p_account_id, p_workspace_id, p_session_id, session_sequence,
          'system.update.cancelled',
$new$),
      ('transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)', $old$
        THEN '[]'::jsonb ELSE transition_target.initial_personal_connection_delegations END,
      last_sequence = session_row.last_sequence + 1,
      updated_at = clock_timestamp()
$old$, $new$
        THEN '[]'::jsonb ELSE transition_target.initial_personal_connection_delegations END,
      updated_at = clock_timestamp()
$new$),
      ('transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)', $old$
    ) VALUES (
      p_account_id, p_workspace_id, p_session_id, session_row.last_sequence + 1,
      'session.visibility.changed',
$old$, $new$
    ) VALUES (
      p_account_id, p_workspace_id, p_session_id, session_sequence + 1,
      'session.visibility.changed',
$new$),
      ('opengeni_private.configure_fork_session_runtime(uuid,uuid,uuid,uuid,text,jsonb,uuid,uuid,text)', $old$
  runtime_event_id := gen_random_uuid();
  runtime_event_sequence := destination_session.last_sequence + 1;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
$old$, $new$
  runtime_event_id := gen_random_uuid();
  -- 2113: the next sequence comes from the event cursor, locked after the
  -- session row as every event insert locks them.
  SELECT cursor.last_sequence + 1 INTO runtime_event_sequence
  FROM session_event_cursors cursor
  WHERE cursor.account_id = p_account_id
    AND cursor.workspace_id = p_workspace_id
    AND cursor.session_id = p_destination_session_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'session event cursor is missing' USING ERRCODE = '55000';
  END IF;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
$new$),
      ('opengeni_private.configure_fork_session_runtime(uuid,uuid,uuid,uuid,text,jsonb,uuid,uuid,text)', $old$
    ),
    last_sequence = runtime_event_sequence,
    updated_at = clock_timestamp()
$old$, $new$
    ),
    updated_at = clock_timestamp()
$new$),
      ('opengeni_private.discard_refused_session_create_v1(uuid,uuid)', $old$
        pg_catalog.hashtext('session-create:' || p_workspace_id::text || ':' || v_key));
      SELECT shell.last_sequence INTO v_last_sequence
      FROM sessions shell
      WHERE shell.workspace_id = p_workspace_id AND shell.id = p_session_id
$old$, $new$
        pg_catalog.hashtext('session-create:' || p_workspace_id::text || ':' || v_key));
      -- 2113: the shell's event sequence, from its event cursor.
      SELECT coalesce(cursor.last_sequence, 0) INTO v_last_sequence
      FROM sessions shell
      LEFT JOIN session_event_cursors cursor
        ON cursor.account_id = shell.account_id
       AND cursor.workspace_id = shell.workspace_id
       AND cursor.session_id = shell.id
      WHERE shell.workspace_id = p_workspace_id AND shell.id = p_session_id
$new$),
      ('opengeni_private.discard_refused_session_create_v1(uuid,uuid)', $old$
        AND shell.create_idempotency_key = v_key
      FOR UPDATE;
      IF NOT FOUND THEN
$old$, $new$
        AND shell.create_idempotency_key = v_key
      FOR UPDATE OF shell;
      IF NOT FOUND THEN
$new$),
      ('fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)', $old$
  destination_row.execution_context_turn_id := NULL;
  destination_row.last_sequence := 1;
  destination_row.queue_version := 0;
$old$, $new$
  destination_row.execution_context_turn_id := NULL;
  destination_row.queue_version := 0;
$new$),
      ('fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)', $old$
  destination_row.execution_context_turn_id := NULL;
  destination_row.last_sequence := 1;
  destination_row.queue_version := 0;
$old$, $new$
  destination_row.execution_context_turn_id := NULL;
  destination_row.queue_version := 0;
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
  LOOP
    SELECT affected.last_sequence,
      CASE WHEN affected.active_turn_id = cancelled_turn.id
$old$, $new$
  LOOP
    -- 2113: the sequence comes from the session's event cursor.
    SELECT cursor.last_sequence,
      CASE WHEN affected.active_turn_id = cancelled_turn.id
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
    FROM sessions affected
    WHERE affected.account_id = account_id_value
      AND affected.workspace_id = workspace_id_value
      AND affected.id = cancelled_turn.session_id;
    FOR cancelled_request IN
$old$, $new$
    FROM sessions affected
    JOIN session_event_cursors cursor
      ON cursor.account_id = affected.account_id
     AND cursor.workspace_id = affected.workspace_id
     AND cursor.session_id = affected.id
    WHERE affected.account_id = account_id_value
      AND affected.workspace_id = workspace_id_value
      AND affected.id = cancelled_turn.session_id
    FOR UPDATE OF cursor;
    FOR cancelled_request IN
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
    UPDATE sessions affected
    SET last_sequence = cancelled_sequence, updated_at = now_value
    WHERE affected.account_id = account_id_value
$old$, $new$
    UPDATE sessions affected
    SET updated_at = now_value
    WHERE affected.account_id = account_id_value
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
    UPDATE sessions affected
    SET last_sequence = affected.last_sequence + 1, updated_at = now_value
    FROM ended
$old$, $new$
    UPDATE sessions affected
    SET updated_at = now_value
    FROM ended
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
      AND affected.id = ended.session_id
    RETURNING affected.id AS session_id, affected.last_sequence,
      ended.id AS realtime_id, ended.operation_id,
$old$, $new$
      AND affected.id = ended.session_id
    RETURNING affected.id AS session_id,
      ended.id AS realtime_id, ended.operation_id,
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
  SELECT account_id_value, workspace_id_value, advanced.session_id,
    advanced.last_sequence, 'session.realtime.ended',
    pg_catalog.jsonb_build_object(
$old$, $new$
  SELECT account_id_value, workspace_id_value, advanced.session_id,
    cursor.last_sequence + 1, 'session.realtime.ended',
    pg_catalog.jsonb_build_object(
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
    ), now_value
  FROM advanced;
  UPDATE sessions affected
$old$, $new$
    ), now_value
  FROM advanced
  JOIN session_event_cursors cursor
    ON cursor.account_id = account_id_value
   AND cursor.workspace_id = workspace_id_value
   AND cursor.session_id = advanced.session_id;
  UPDATE sessions affected
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
        authority_epoch = owned.authority_epoch + 1,
        initial_personal_connection_delegations = '[]'::jsonb,
        last_sequence = owned.last_sequence + 1
      WHERE owned.account_id = account_id_value
$old$, $new$
        authority_epoch = owned.authority_epoch + 1,
        initial_personal_connection_delegations = '[]'::jsonb
      WHERE owned.account_id = account_id_value
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
        AND owned.owner_organization_membership_id = target_membership_id
      RETURNING owned.id, owned.workspace_id, owned.last_sequence,
        owned.authority_epoch
$old$, $new$
        AND owned.owner_organization_membership_id = target_membership_id
      RETURNING owned.id, owned.workspace_id,
        owned.authority_epoch
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
    SELECT account_id_value, advanced.workspace_id, advanced.id,
      advanced.last_sequence, 'session.authority.revoked',
      pg_catalog.jsonb_build_object(
$old$, $new$
    SELECT account_id_value, advanced.workspace_id, advanced.id,
      cursor.last_sequence + 1, 'session.authority.revoked',
      pg_catalog.jsonb_build_object(
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
      ), now_value
    FROM advanced;
  END IF;
$old$, $new$
      ), now_value
    FROM advanced
    JOIN session_event_cursors cursor
      ON cursor.account_id = account_id_value
     AND cursor.workspace_id = advanced.workspace_id
     AND cursor.session_id = advanced.id;
  END IF;
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
          LOOP
            SELECT affected.last_sequence,
              CASE WHEN affected.active_turn_id = cancelled_turn.id
$old$, $new$
          LOOP
            -- 2113: the sequence comes from the session's event cursor.
            SELECT cursor.last_sequence,
              CASE WHEN affected.active_turn_id = cancelled_turn.id
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
            FROM sessions affected
            WHERE affected.account_id = account_id_value
              AND affected.workspace_id = workspace_id_value
              AND affected.id = cancelled_turn.session_id;
            FOR cancelled_request IN
$old$, $new$
            FROM sessions affected
            JOIN session_event_cursors cursor
              ON cursor.account_id = affected.account_id
             AND cursor.workspace_id = affected.workspace_id
             AND cursor.session_id = affected.id
            WHERE affected.account_id = account_id_value
              AND affected.workspace_id = workspace_id_value
              AND affected.id = cancelled_turn.session_id
            FOR UPDATE OF cursor;
            FOR cancelled_request IN
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
            UPDATE sessions affected
            SET last_sequence = cancelled_sequence, updated_at = now_value
            WHERE affected.account_id = account_id_value
$old$, $new$
            UPDATE sessions affected
            SET updated_at = now_value
            WHERE affected.account_id = account_id_value
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
            UPDATE sessions affected
            SET last_sequence = affected.last_sequence + 1, updated_at = now_value
            FROM ended
$old$, $new$
            UPDATE sessions affected
            SET updated_at = now_value
            FROM ended
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
              AND affected.id = ended.session_id
            RETURNING affected.id AS session_id, affected.last_sequence,
              ended.id AS realtime_id, ended.operation_id,
$old$, $new$
              AND affected.id = ended.session_id
            RETURNING affected.id AS session_id,
              ended.id AS realtime_id, ended.operation_id,
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
          SELECT account_id_value, workspace_id_value, advanced.session_id,
            advanced.last_sequence, 'session.realtime.ended',
            pg_catalog.jsonb_build_object(
$old$, $new$
          SELECT account_id_value, workspace_id_value, advanced.session_id,
            cursor.last_sequence + 1, 'session.realtime.ended',
            pg_catalog.jsonb_build_object(
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
            ), now_value
          FROM advanced;
          UPDATE sessions affected
$old$, $new$
            ), now_value
          FROM advanced
          JOIN session_event_cursors cursor
            ON cursor.account_id = account_id_value
           AND cursor.workspace_id = workspace_id_value
           AND cursor.session_id = advanced.session_id;
          UPDATE sessions affected
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
              authority_epoch = owned.authority_epoch + 1,
              initial_personal_connection_delegations = '[]'::jsonb,
              last_sequence = owned.last_sequence + 1
            WHERE owned.account_id = account_id_value
$old$, $new$
              authority_epoch = owned.authority_epoch + 1,
              initial_personal_connection_delegations = '[]'::jsonb
            WHERE owned.account_id = account_id_value
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
              AND owned.owner_organization_membership_id = target.id
            RETURNING owned.id, owned.workspace_id, owned.last_sequence,
              owned.authority_epoch
$old$, $new$
              AND owned.owner_organization_membership_id = target.id
            RETURNING owned.id, owned.workspace_id,
              owned.authority_epoch
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
          SELECT account_id_value, advanced.workspace_id, advanced.id,
            advanced.last_sequence,
            CASE WHEN action_name = 'suspend'
$old$, $new$
          SELECT account_id_value, advanced.workspace_id, advanced.id,
            cursor.last_sequence + 1,
            CASE WHEN action_name = 'suspend'
$new$),
      ('organization_membership_command_0263(jsonb)', $old$
            ), now_value
          FROM advanced;
          INSERT INTO session_workflow_wake_outbox (
$old$, $new$
            ), now_value
          FROM advanced
          JOIN session_event_cursors cursor
            ON cursor.account_id = account_id_value
           AND cursor.workspace_id = advanced.workspace_id
           AND cursor.session_id = advanced.id;
          INSERT INTO session_workflow_wake_outbox (
$new$),
      ('advance_session_event_cursors_for_inserted_events()', $old$
        'sandbox.command.output.delta',
        'terminal.pty.output.delta'
      )) AS advances_activity,
      BOOL_OR(type NOT IN (
        'agent.message.delta',
        'agent.reasoning.delta',
        'sandbox.command.output.delta',
        'terminal.pty.output.delta',
$old$, $new$
        'sandbox.command.output.delta',
        'terminal.pty.output.delta',
$new$),
      ('advance_session_event_cursors_for_inserted_events()', $old$
        updated_at = pg_catalog.now(),
        -- 1878: the session's activity, stamped by the same events and with
        -- the same values as the sessions.updated_at projection below.
        activity_at = CASE WHEN inserted_group.advances_updated_at
$old$, $new$
        updated_at = pg_catalog.now(),
        -- 1878: the session's activity. 2113: the cursor alone carries an
        -- event's activity; the sessions row is no longer rewritten for it.
        activity_at = CASE WHEN inserted_group.advances_updated_at
$new$),
      ('advance_session_event_cursors_for_inserted_events()', $old$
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
$old$, $new$
        MESSAGE = 'session event cursor changed while applying an inserted event statement';
    END IF;
$new$),
      ('notify_session_list_change()', $old$
      ELSIF TG_TABLE_NAME IN ('session_background_commands', 'sandbox_retained_processes', 'session_turns') THEN
$old$, $new$
      ELSIF TG_TABLE_NAME = 'session_event_cursors' THEN
        workspace := NEW.workspace_id; session := NEW.session_id;
      ELSIF TG_TABLE_NAME IN ('session_background_commands', 'sandbox_retained_processes', 'session_turns') THEN
$new$)
    ) AS edits (routine, old_text, new_text)
  LOOP
    definition := pg_get_functiondef(edit.routine::regprocedure);
    old_text := btrim(edit.old_text, E'\n');
    IF cardinality(string_to_array(definition, old_text)) <> 2 THEN
      RAISE EXCEPTION '2113 does not recognize %', edit.routine
        USING ERRCODE = '55000', DETAIL = old_text;
    END IF;
    EXECUTE replace(definition, old_text, btrim(edit.new_text, E'\n'));
  END LOOP;
END
$sequence_routines$;


-- Activity hints come from the cursor, which every event append and (through
-- the 1878 mirror trigger) every session activity change updates.
DROP TRIGGER sessions_list_update ON sessions;
CREATE TRIGGER sessions_list_update
AFTER UPDATE OF status, active_turn_id, title, title_source, model, reasoning_effort, channel_id,
  parent_session_id, root_session_id, visibility, owner_subject_id, site_access_root_id,
  admission_block, direct_control_state, direct_pause_revision, subtree_run_override_revision,
  input_wait_until, input_wait_turn_id, input_wait_reason, content_archive_state, metadata
ON sessions
FOR EACH ROW
WHEN (
  OLD.status IS DISTINCT FROM NEW.status
  OR OLD.active_turn_id IS DISTINCT FROM NEW.active_turn_id
  OR OLD.title IS DISTINCT FROM NEW.title
  OR OLD.title_source IS DISTINCT FROM NEW.title_source
  OR OLD.model IS DISTINCT FROM NEW.model
  OR OLD.reasoning_effort IS DISTINCT FROM NEW.reasoning_effort
  OR OLD.channel_id IS DISTINCT FROM NEW.channel_id
  OR OLD.parent_session_id IS DISTINCT FROM NEW.parent_session_id
  OR OLD.root_session_id IS DISTINCT FROM NEW.root_session_id
  OR OLD.visibility IS DISTINCT FROM NEW.visibility
  OR OLD.owner_subject_id IS DISTINCT FROM NEW.owner_subject_id
  OR OLD.site_access_root_id IS DISTINCT FROM NEW.site_access_root_id
  OR OLD.admission_block IS DISTINCT FROM NEW.admission_block
  OR OLD.direct_control_state IS DISTINCT FROM NEW.direct_control_state
  OR OLD.direct_pause_revision IS DISTINCT FROM NEW.direct_pause_revision
  OR OLD.subtree_run_override_revision IS DISTINCT FROM NEW.subtree_run_override_revision
  OR OLD.input_wait_until IS DISTINCT FROM NEW.input_wait_until
  OR OLD.input_wait_turn_id IS DISTINCT FROM NEW.input_wait_turn_id
  OR OLD.input_wait_reason IS DISTINCT FROM NEW.input_wait_reason
  OR OLD.content_archive_state IS DISTINCT FROM NEW.content_archive_state
  OR (OLD.metadata -> 'scheduledTaskId') IS DISTINCT FROM (NEW.metadata -> 'scheduledTaskId')
  OR (OLD.metadata -> '_opengeniSiteOrigin') IS DISTINCT FROM (NEW.metadata -> '_opengeniSiteOrigin')
)
EXECUTE FUNCTION notify_session_list_change();

CREATE TRIGGER session_event_cursors_list_activity_update
AFTER UPDATE OF activity_at ON session_event_cursors
FOR EACH ROW
WHEN (OLD.activity_at IS DISTINCT FROM NEW.activity_at)
EXECUTE FUNCTION notify_session_list_change();

DROP TRIGGER sessions_event_projection_cursor_guard ON sessions;
DROP TRIGGER sessions_prevent_event_projection_regression ON sessions;
DROP FUNCTION assert_session_event_projection_not_ahead() RESTRICT;
DROP FUNCTION prevent_session_event_projection_regression() RESTRICT;

-- Remove just the dropped column from the invoker/barrier projection (as 1286
-- did). Dropping the view with RESTRICT refuses unexpected schema-bound
-- readers. Its column list is the current one minus last_sequence, and its
-- exact effective table grants are restored.
DO $view$
DECLARE
  data_schema text := current_schema();
  view_oid oid;
  view_owner oid;
  view_acl aclitem[];
  view_columns text;
  grant_row record;
  grantee_sql text;
BEGIN
  SELECT c.oid, c.relowner, coalesce(c.relacl, acldefault('r', c.relowner))
    INTO STRICT view_oid, view_owner, view_acl
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = data_schema AND c.relname = 'insights_audience_sessions';
  IF pg_get_userbyid(view_owner) <> current_user THEN
    RAISE EXCEPTION 'Insights view must have the migration owner before contraction'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = view_oid AND attacl IS NOT NULL) THEN
    RAISE EXCEPTION 'Insights view column grants require explicit review before contraction'
      USING ERRCODE = '55000';
  END IF;
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO STRICT view_columns
  FROM pg_attribute
  WHERE attrelid = view_oid AND attnum > 0 AND NOT attisdropped AND attname <> 'last_sequence';
  EXECUTE format('DROP VIEW %I.insights_audience_sessions RESTRICT', data_schema);
  EXECUTE format($create_view$
CREATE VIEW %1$I.insights_audience_sessions WITH (security_invoker='true', security_barrier='true') AS
 SELECT %2$s
   FROM %1$I.sessions
  WHERE %1$I.session_site_actor_visible(site_id, site_access_root_id, root_session_id, site_viewer_principal, site_owner_subject_id);
$create_view$, data_schema, view_columns);
  FOR grant_row IN
    SELECT DISTINCT acl.grantee FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE c.oid = format('%I.insights_audience_sessions', data_schema)::regclass
      AND acl.grantee <> view_owner
  LOOP
    grantee_sql := CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC'
      ELSE quote_ident(pg_get_userbyid(grant_row.grantee)) END;
    EXECUTE format('REVOKE ALL ON TABLE %I.insights_audience_sessions FROM %s', data_schema, grantee_sql);
  END LOOP;
  FOR grant_row IN SELECT * FROM aclexplode(view_acl) WHERE grantee <> view_owner LOOP
    grantee_sql := CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC'
      ELSE quote_ident(pg_get_userbyid(grant_row.grantee)) END;
    EXECUTE format('GRANT %s ON TABLE %I.insights_audience_sessions TO %s%s',
      grant_row.privilege_type, data_schema, grantee_sql,
      CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END
$view$;

DO $inventory$
DECLARE
  anchor constant text :=
    'ORDER BY session.workspace_id = p_workspace_id DESC, session.updated_at DESC, session.id';
  definition text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.%s', pg_catalog.current_schema(),
    'connected_machine_audience_inventory(uuid, uuid, uuid, text, text, boolean)')::regprocedure);
  IF strpos(definition, '(SELECT cursor.activity_at') > 0 THEN
    RETURN;
  END IF;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION '2113 connected machine audience inventory drift' USING ERRCODE = '55000';
  END IF;
  definition := replace(definition, anchor,
    'ORDER BY session.workspace_id = p_workspace_id DESC, (SELECT cursor.activity_at'
    || ' FROM session_event_cursors cursor WHERE cursor.session_id = session.id'
    || ' AND cursor.workspace_id = session.workspace_id) DESC NULLS LAST, session.id');
  EXECUTE definition;
END
$inventory$;

ALTER TABLE sessions DROP COLUMN last_sequence RESTRICT;
