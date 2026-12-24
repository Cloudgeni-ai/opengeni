-- deployment-mode: rolling
-- Removing, suspending or offboarding a member, changing who can use a
-- Connected Machine, and an agent recording or releasing a work claim no longer
-- deadlock with a stream-delta append to a running chat they change.
--
-- Every session event writer locks session -> event cursor -> turn -> attempt.
-- These routines reached the turn or the attempt first and the cursor only
-- when they wrote their first event or session change. A semantic event writer
-- never noticed, because its session lock conflicts with theirs. A delta
-- append holds the session FOR KEY SHARE, which does not:
--
--   delta append   holds the cursor             waits for the turn or attempt
--   this routine   holds the turn or attempt    waits for the cursor
--
-- They now lock the cursors of the sessions they are about to change right
-- after those sessions, in UUID order and before any turn or attempt:
--
--   * the two routines that prepare a membership teardown, so the command that
--     follows in the same transaction holds every cursor it writes;
--   * change_connected_machine_audience, which took neither lock and held the
--     attempt through the foreign key of the interruption it inserts;
--   * the authority check that both work-claim writers start with. They update
--     the session after it.
--
-- The append path is unchanged.
--
-- Each replacement must match its routine exactly once, so a routine that
-- another migration changed at the same place stops this one instead of losing
-- that change. Owner, grants and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $event_cursor_lock_order$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ('prepare_workspace_membership_removal_settlements(jsonb)', $old$
  ORDER BY affected.id
  FOR NO KEY UPDATE;
  PERFORM 1 FROM session_turns turn_row
$old$, $new$
  ORDER BY affected.id
  FOR NO KEY UPDATE;
  -- 2120: the event cursors of the same sessions, before any turn, in the
  -- order every event writer takes them.
  PERFORM 1 FROM session_event_cursors event_cursor
  WHERE event_cursor.account_id = account_id_value
    AND event_cursor.workspace_id = workspace_id_value
    AND event_cursor.session_id IN (
      SELECT affected.id FROM sessions affected
      WHERE affected.account_id = account_id_value
        AND affected.workspace_id = workspace_id_value
        AND (
          (target_membership_id IS NOT NULL
            AND affected.owner_organization_membership_id = target_membership_id)
          OR EXISTS (
            SELECT 1 FROM session_turns initiated
            WHERE initiated.session_id = affected.id
              AND initiated.initiating_human_subject_id = target_subject
          )
        )
    )
  ORDER BY event_cursor.session_id
  FOR UPDATE;
  PERFORM 1 FROM session_turns turn_row
$new$),
      ('prepare_organization_membership_protocol_settlements(jsonb)', $old$
    ORDER BY affected.id
    FOR NO KEY UPDATE;
    PERFORM 1 FROM session_turns turn_row
$old$, $new$
    ORDER BY affected.id
    FOR NO KEY UPDATE;
    -- 2120: the event cursors of the same sessions, before any turn, in the
    -- order every event writer takes them.
    PERFORM 1 FROM session_event_cursors event_cursor
    WHERE event_cursor.account_id = account_id_value
      AND event_cursor.workspace_id = workspace_id_value
      AND event_cursor.session_id IN (
        SELECT affected.id FROM sessions affected
        WHERE affected.account_id = account_id_value
          AND affected.workspace_id = workspace_id_value
          AND (
            affected.owner_organization_membership_id = target.id
            OR EXISTS (
              SELECT 1 FROM session_turns initiated
              WHERE initiated.session_id = affected.id
                AND initiated.initiating_human_subject_id = target.subject_id
            )
          )
      )
    ORDER BY event_cursor.session_id
    FOR UPDATE;
    PERFORM 1 FROM session_turns turn_row
$new$),
      ('change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', $old$
    PERFORM pg_catalog.set_config('opengeni.workspace_id', touched_workspace_id::text, true);

    -- Stop the turns that may no longer use the machine, for good. The worker
$old$, $new$
    PERFORM pg_catalog.set_config('opengeni.workspace_id', touched_workspace_id::text, true);

    -- 2120: the sessions changed below and then their event cursors, before
    -- the interruptions reference an attempt, in the order every event writer
    -- takes them.
    PERFORM 1 FROM sessions affected
    WHERE affected.account_id = p_account_id
      AND affected.workspace_id = touched_workspace_id
      AND affected.id = ANY(move_ids || stop_ids)
    ORDER BY affected.id
    FOR NO KEY UPDATE;
    PERFORM 1 FROM session_event_cursors event_cursor
    WHERE event_cursor.account_id = p_account_id
      AND event_cursor.workspace_id = touched_workspace_id
      AND event_cursor.session_id = ANY(move_ids || stop_ids)
    ORDER BY event_cursor.session_id
    FOR UPDATE;

    -- Stop the turns that may no longer use the machine, for good. The worker
$new$),
      ('resolve_session_work_claim_attempt_authority(uuid,uuid,uuid,uuid,uuid,integer)', $old$
  SELECT turn.* INTO turn_row FROM session_turns turn
  WHERE turn.account_id = p_account_id
$old$, $new$
  -- 2120: the session's event cursor before its turn, in the order every event
  -- writer takes them.
  PERFORM 1 FROM session_event_cursors event_cursor
  WHERE event_cursor.account_id = p_account_id
    AND event_cursor.workspace_id = p_workspace_id
    AND event_cursor.session_id = p_session_id
  FOR UPDATE;

  SELECT turn.* INTO turn_row FROM session_turns turn
  WHERE turn.account_id = p_account_id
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
$event_cursor_lock_order$;
