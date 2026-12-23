-- deployment-mode: rolling
-- Suspending or offboarding a member, and removing one from a workspace, cancel
-- the turns that person started and the turns in their own chats. Such a chat's
-- status was settled only when its active turn was among them. A chat whose
-- cancelled turns were all still waiting kept `queued` with nothing left to run,
-- and nothing changed it until its next message.
--
-- The status now follows what is left in every chat that lost a turn and has no
-- active one, as in the other ways to cancel: `queued` while somebody else's
-- turn waits, else `idle`. A chat with a running attempt is left to that
-- attempt, as before. A status that changed is recorded as
-- `session.status.changed`, so open chats and lists show it at once.
--
-- Each replacement must match its routine exactly once, so a routine that
-- another migration changed at the same place stops this one instead of losing
-- that change. Owner, grants and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $cancelled_turns_settle_their_chat$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ('organization_membership_command_0263(jsonb)', $old$            status = CASE
              WHEN affected.active_turn_id = ANY(cancelled_turn_ids) THEN
                CASE WHEN EXISTS (
                  SELECT 1 FROM session_turns queued
                  WHERE queued.account_id = affected.account_id
                    AND queued.workspace_id = affected.workspace_id
                    AND queued.session_id = affected.id
                    AND queued.status = 'queued'
                ) THEN 'queued' ELSE 'idle' END
              ELSE affected.status
            END,
            queue_head_position = COALESCE((
              SELECT min(queued.position)::bigint FROM session_turns queued
              WHERE queued.account_id = affected.account_id
                AND queued.workspace_id = affected.workspace_id
                AND queued.session_id = affected.id
                AND queued.status = 'queued'
            ), 0),
            queue_tail_position = COALESCE((
              SELECT max(queued.position)::bigint FROM session_turns queued
              WHERE queued.account_id = affected.account_id
                AND queued.workspace_id = affected.workspace_id
                AND queued.session_id = affected.id
                AND queued.status = 'queued'
            ), 0),
            queue_version = affected.queue_version + 1,
            updated_at = now_value
          WHERE affected.account_id = account_id_value
            AND affected.workspace_id = workspace_id_value
            AND EXISTS (
              SELECT 1 FROM session_turns cancelled
              WHERE cancelled.account_id = affected.account_id
                AND cancelled.workspace_id = affected.workspace_id
                AND cancelled.session_id = affected.id
                AND cancelled.id = ANY(cancelled_turn_ids)
            );
$old$, $new$            queue_head_position = COALESCE((
              SELECT min(queued.position)::bigint FROM session_turns queued
              WHERE queued.account_id = affected.account_id
                AND queued.workspace_id = affected.workspace_id
                AND queued.session_id = affected.id
                AND queued.status = 'queued'
            ), 0),
            queue_tail_position = COALESCE((
              SELECT max(queued.position)::bigint FROM session_turns queued
              WHERE queued.account_id = affected.account_id
                AND queued.workspace_id = affected.workspace_id
                AND queued.session_id = affected.id
                AND queued.status = 'queued'
            ), 0),
            queue_version = affected.queue_version + 1,
            updated_at = now_value
          WHERE affected.account_id = account_id_value
            AND affected.workspace_id = workspace_id_value
            AND EXISTS (
              SELECT 1 FROM session_turns cancelled
              WHERE cancelled.account_id = affected.account_id
                AND cancelled.workspace_id = affected.workspace_id
                AND cancelled.session_id = affected.id
                AND cancelled.id = ANY(cancelled_turn_ids)
            );
          -- 2150: a chat that lost a turn and has no active one follows what is left.
          WITH settled AS (
            UPDATE sessions affected
            SET status = remaining.status
            FROM (
              SELECT chat.id, CASE WHEN EXISTS (
                  SELECT 1 FROM session_turns queued
                  WHERE queued.account_id = chat.account_id
                    AND queued.workspace_id = chat.workspace_id
                    AND queued.session_id = chat.id
                    AND queued.status = 'queued'
                ) THEN 'queued' ELSE 'idle' END AS status
              FROM sessions chat
              WHERE chat.account_id = account_id_value
                AND chat.workspace_id = workspace_id_value
                AND chat.active_turn_id IS NULL
                AND chat.status IN (
                  'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
                )
                AND EXISTS (
                  SELECT 1 FROM session_turns cancelled
                  WHERE cancelled.account_id = chat.account_id
                    AND cancelled.workspace_id = chat.workspace_id
                    AND cancelled.session_id = chat.id
                    AND cancelled.id = ANY(cancelled_turn_ids)
                )
            ) remaining
            WHERE affected.id = remaining.id AND affected.status <> remaining.status
            RETURNING affected.id AS session_id, affected.status AS status
          )
          INSERT INTO session_events (
            account_id, workspace_id, session_id, sequence, type, payload, occurred_at
          )
          SELECT account_id_value, workspace_id_value, settled.session_id,
            cursor.last_sequence + 1, 'session.status.changed',
            pg_catalog.jsonb_build_object(
              'status', settled.status, 'reason', 'authority_changed'
            ), now_value
          FROM settled
          JOIN session_event_cursors cursor
            ON cursor.account_id = account_id_value
           AND cursor.workspace_id = workspace_id_value
           AND cursor.session_id = settled.session_id;
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$    status = CASE
      WHEN affected.active_turn_id = ANY(cancelled_turn_ids) THEN
        CASE WHEN EXISTS (
          SELECT 1 FROM session_turns queued
          WHERE queued.account_id = affected.account_id
            AND queued.workspace_id = affected.workspace_id
            AND queued.session_id = affected.id
            AND queued.status = 'queued'
        ) THEN 'queued' ELSE 'idle' END
      ELSE affected.status
    END,
    queue_head_position = COALESCE((
      SELECT min(queued.position)::bigint FROM session_turns queued
      WHERE queued.account_id = affected.account_id
        AND queued.workspace_id = affected.workspace_id
        AND queued.session_id = affected.id
        AND queued.status = 'queued'
    ), 0),
    queue_tail_position = COALESCE((
      SELECT max(queued.position)::bigint FROM session_turns queued
      WHERE queued.account_id = affected.account_id
        AND queued.workspace_id = affected.workspace_id
        AND queued.session_id = affected.id
        AND queued.status = 'queued'
    ), 0),
    queue_version = affected.queue_version + 1,
    updated_at = now_value
  WHERE affected.account_id = account_id_value
    AND affected.workspace_id = workspace_id_value
    AND EXISTS (
      SELECT 1 FROM session_turns cancelled
      WHERE cancelled.account_id = affected.account_id
        AND cancelled.workspace_id = affected.workspace_id
        AND cancelled.session_id = affected.id
        AND cancelled.id = ANY(cancelled_turn_ids)
    );
$old$, $new$    queue_head_position = COALESCE((
      SELECT min(queued.position)::bigint FROM session_turns queued
      WHERE queued.account_id = affected.account_id
        AND queued.workspace_id = affected.workspace_id
        AND queued.session_id = affected.id
        AND queued.status = 'queued'
    ), 0),
    queue_tail_position = COALESCE((
      SELECT max(queued.position)::bigint FROM session_turns queued
      WHERE queued.account_id = affected.account_id
        AND queued.workspace_id = affected.workspace_id
        AND queued.session_id = affected.id
        AND queued.status = 'queued'
    ), 0),
    queue_version = affected.queue_version + 1,
    updated_at = now_value
  WHERE affected.account_id = account_id_value
    AND affected.workspace_id = workspace_id_value
    AND EXISTS (
      SELECT 1 FROM session_turns cancelled
      WHERE cancelled.account_id = affected.account_id
        AND cancelled.workspace_id = affected.workspace_id
        AND cancelled.session_id = affected.id
        AND cancelled.id = ANY(cancelled_turn_ids)
    );
  -- 2150: a chat that lost a turn and has no active one follows what is left.
  WITH settled AS (
    UPDATE sessions affected
    SET status = remaining.status
    FROM (
      SELECT chat.id, CASE WHEN EXISTS (
          SELECT 1 FROM session_turns queued
          WHERE queued.account_id = chat.account_id
            AND queued.workspace_id = chat.workspace_id
            AND queued.session_id = chat.id
            AND queued.status = 'queued'
        ) THEN 'queued' ELSE 'idle' END AS status
      FROM sessions chat
      WHERE chat.account_id = account_id_value
        AND chat.workspace_id = workspace_id_value
        AND chat.active_turn_id IS NULL
        AND chat.status IN (
          'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
        )
        AND EXISTS (
          SELECT 1 FROM session_turns cancelled
          WHERE cancelled.account_id = chat.account_id
            AND cancelled.workspace_id = chat.workspace_id
            AND cancelled.session_id = chat.id
            AND cancelled.id = ANY(cancelled_turn_ids)
        )
    ) remaining
    WHERE affected.id = remaining.id AND affected.status <> remaining.status
    RETURNING affected.id AS session_id, affected.status AS status
  )
  INSERT INTO session_events (
    account_id, workspace_id, session_id, sequence, type, payload, occurred_at
  )
  SELECT account_id_value, workspace_id_value, settled.session_id,
    cursor.last_sequence + 1, 'session.status.changed',
    pg_catalog.jsonb_build_object(
      'status', settled.status, 'reason', 'authority_changed'
    ), now_value
  FROM settled
  JOIN session_event_cursors cursor
    ON cursor.account_id = account_id_value
   AND cursor.workspace_id = workspace_id_value
   AND cursor.session_id = settled.session_id;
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
$cancelled_turns_settle_their_chat$;
