-- deployment-mode: rolling
-- Two commands that change many chats took a row that belongs to a chat before
-- the chat itself. Everybody else takes the chat first, so each could deadlock
-- (40P01) with one ordinary write to such a chat:
--
--   voice calls   Removing, suspending or offboarding a member ends the calls
--                 they are in. The chat of such a call was locked only after
--                 the call when the member neither owns it nor started a turn
--                 in it. A call's heartbeat and its end lock chat -> call.
--   machines      Changing who can use a Connected Machine, and removing one,
--                 locked the machine and then the chats that use it. Pointing
--                 a chat at a machine locks chat -> machine.
--
-- Both now lock those chats first:
--
--   * the two routines that prepare a membership teardown also lock the chats,
--     and their event cursors, that the member has an active call in. The
--     command that follows in the same transaction locks the calls;
--   * change_connected_machine_audience locks the chats that use the machine
--     between the tenancy fences and the machine;
--   * list_scoped_machine_dependent_sessions, which removing a machine now
--     calls before it locks the machine, takes the tenancy fences before the
--     chats, as a visibility change does, locks them in UUID order, and locks
--     the ones in other workspaces also when the owner is bound by row
--     security. It returns the same rows in the same order.
--
-- Each replacement must match its routine exactly once, so a routine that
-- another migration changed at the same place stops this one instead of losing
-- that change. Owner, grants and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $session_before_call_and_machine$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ('prepare_workspace_membership_removal_settlements(jsonb)', $old$
        SELECT 1 FROM session_turns initiated
        WHERE initiated.session_id = affected.id
          AND initiated.initiating_human_subject_id = target_subject
      )
    )
  ORDER BY affected.id
  FOR NO KEY UPDATE;
$old$, $new$
        SELECT 1 FROM session_turns initiated
        WHERE initiated.session_id = affected.id
          AND initiated.initiating_human_subject_id = target_subject
      )
      -- 2122: and those of the calls the command ends, before the calls.
      OR affected.id IN (
        SELECT realtime.session_id FROM session_realtime_modes realtime
        WHERE realtime.account_id = account_id_value
          AND realtime.workspace_id = workspace_id_value
          AND realtime.owner_subject_id = target_subject
          AND realtime.state = 'active'
      )
    )
  ORDER BY affected.id
  FOR NO KEY UPDATE;
$new$),
      ('prepare_workspace_membership_removal_settlements(jsonb)', $old$
              AND initiated.initiating_human_subject_id = target_subject
          )
        )
    )
  ORDER BY event_cursor.session_id
$old$, $new$
              AND initiated.initiating_human_subject_id = target_subject
          )
          OR affected.id IN (
            SELECT realtime.session_id FROM session_realtime_modes realtime
            WHERE realtime.account_id = account_id_value
              AND realtime.workspace_id = workspace_id_value
              AND realtime.owner_subject_id = target_subject
              AND realtime.state = 'active'
          )
        )
    )
  ORDER BY event_cursor.session_id
$new$),
      ('prepare_organization_membership_protocol_settlements(jsonb)', $old$
          SELECT 1 FROM session_turns initiated
          WHERE initiated.session_id = affected.id
            AND initiated.initiating_human_subject_id = target.subject_id
        )
      )
    ORDER BY affected.id
    FOR NO KEY UPDATE;
$old$, $new$
          SELECT 1 FROM session_turns initiated
          WHERE initiated.session_id = affected.id
            AND initiated.initiating_human_subject_id = target.subject_id
        )
        -- 2122: and those of the calls the command ends, before the calls.
        OR affected.id IN (
          SELECT realtime.session_id FROM session_realtime_modes realtime
          WHERE realtime.account_id = account_id_value
            AND realtime.workspace_id = workspace_id_value
            AND realtime.owner_subject_id = target.subject_id
            AND realtime.state = 'active'
        )
      )
    ORDER BY affected.id
    FOR NO KEY UPDATE;
$new$),
      ('prepare_organization_membership_protocol_settlements(jsonb)', $old$
                AND initiated.initiating_human_subject_id = target.subject_id
            )
          )
      )
    ORDER BY event_cursor.session_id
$old$, $new$
                AND initiated.initiating_human_subject_id = target.subject_id
            )
            OR affected.id IN (
              SELECT realtime.session_id FROM session_realtime_modes realtime
              WHERE realtime.account_id = account_id_value
                AND realtime.workspace_id = workspace_id_value
                AND realtime.owner_subject_id = target.subject_id
                AND realtime.state = 'active'
            )
          )
      )
    ORDER BY event_cursor.session_id
$new$),
      ('change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', $old$
    PERFORM acquire_session_tenancy_fence(touched_workspace_id);
  END LOOP;

  SELECT enrollment.* INTO enrollment_row FROM enrollments enrollment
$old$, $new$
    PERFORM acquire_session_tenancy_fence(touched_workspace_id);
  END LOOP;

  -- 2122: then the chats that use the machine, before the machine, as every
  -- writer that points a chat at one takes them.
  FOREACH touched_workspace_id IN ARRAY touched_workspace_ids LOOP
    PERFORM pg_catalog.set_config('opengeni.workspace_id', touched_workspace_id::text, true);
    PERFORM 1 FROM sessions dependent
    WHERE dependent.account_id = p_account_id
      AND dependent.workspace_id = touched_workspace_id
      AND (dependent.active_sandbox_id = sandbox_id_value
        OR (dependent.sandbox_group_id = sandbox_id_value
          AND dependent.sandbox_backend = 'selfhosted'))
    ORDER BY dependent.id
    FOR NO KEY UPDATE;
  END LOOP;
  PERFORM pg_catalog.set_config('opengeni.workspace_id', p_workspace_id::text, true);

  SELECT enrollment.* INTO enrollment_row FROM enrollments enrollment
$new$),
      ('list_scoped_machine_dependent_sessions(uuid,uuid,uuid)', $old$
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'read')
  ON CONFLICT DO NOTHING;
  RETURN QUERY
    SELECT session.id, session.title, session.active_turn_id, session.sandbox_backend
    FROM sessions session
    WHERE session.account_id = p_account_id
      AND (session.active_sandbox_id = p_sandbox_id
        OR session.sandbox_group_id = p_sandbox_id)
    ORDER BY session.created_at, session.id
    FOR NO KEY UPDATE;
  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'read';
$old$, $new$
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'write')
  ON CONFLICT DO NOTHING;
  -- 2122: the fences, then the sessions in the order every other command that
  -- locks many takes them. A row lock needs the 'write' capability.
  PERFORM acquire_scoped_machine_session_tenancy_fences(
    p_account_id, p_sandbox_id
  );
  RETURN QUERY
    SELECT locked.id, locked.title, locked.active_turn_id, locked.sandbox_backend
    FROM (
      SELECT session.id, session.title, session.active_turn_id,
        session.sandbox_backend, session.created_at
      FROM sessions session
      WHERE session.account_id = p_account_id
        AND (session.active_sandbox_id = p_sandbox_id
          OR session.sandbox_group_id = p_sandbox_id)
      ORDER BY session.id
      FOR NO KEY UPDATE
    ) locked
    ORDER BY locked.created_at, locked.id;
  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'write';
$new$)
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
$session_before_call_and_machine$;
