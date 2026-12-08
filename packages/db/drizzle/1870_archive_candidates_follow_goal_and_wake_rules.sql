-- deployment-mode: rolling
-- The idle archive kept two kinds of chat live forever, although neither can
-- run again by itself. It refused a chat with an active goal and a chat with
-- any pending machine input other than a passive command result; the rest of
-- the system treats these two cases as stopped:
--
--   An active goal in a failed chat. A person's failed turn (and a pre-claim
--   or exhausted re-dispatch failure) leaves the goal row active on purpose,
--   so the next message revives the chat and the goal continues
--   (docs/goals.md, "Pauses and failures"). Every read shows that goal as
--   paused (projectGoalStoppedBySessionFailure), goal Resume refuses it, and
--   nothing continues it until a message arrives. A paused goal never kept a
--   chat live, so this one does not either.
--
--   A child's notice the chat would not be woken by. A child lifecycle notice
--   wakes its parent only when the parent is not failed and has an active
--   goal, or (child result or question) no goal at all, or (question) a
--   completed goal; a current input wait is refused separately below
--   (childNoticeMayWake in addSessionSystemUpdateWithSourceMutation,
--   docs/durable-agent-inputs.md). Deferred notices never wake it. Otherwise
--   the notice stays pending until new intent arrives and rides along with
--   that turn, exactly like a passive command result, which already did not
--   block.
--
-- Everything else is unchanged: a stored chat keeps its goal row and its
-- pending notices (the bundle restores them), so a restored chat continues
-- exactly where it stopped. Chats a person archived keep the stricter rule,
-- because their stop step settles every pending input before they are stored.
-- Chats whose goal is active and not failed, Paused chats holding a parked
-- turn, a wait or an agent's message, and chats with any input that can wake
-- them still stay live.
--
-- Chats already held by these two rules qualify on the archive's next pass;
-- no data changes here. The child lifecycle kinds below are
-- CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS (@opengeni/contracts), pinned by
-- packages/db/test/session-archive-wake-rules.test.ts.
--
-- Rolling: the previous release calls the same signature and only gets more
-- candidates, each re-checked under the chat's write lock by this same
-- routine. CREATE OR REPLACE keeps the owner, ACL, signature and SET clauses,
-- takes no table lock, and opens the same maintenance claim (1800), whose
-- registry already lists every table the body reads.

DO $migration$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.session_archive_candidates(p_idle_seconds bigint, p_limit integer, p_session_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_archive');
BEGIN
  RETURN QUERY
  WITH params AS (
    SELECT clock_timestamp() - make_interval(secs => greatest(p_idle_seconds, 3600)) AS cutoff,
      clock_timestamp() - interval '13 seconds' AS requested_before
  )
  SELECT S.account_id, S.workspace_id, S.id
  FROM sessions S, params P
  WHERE S.content_archive_state IS NULL
    AND (p_session_id IS NULL OR S.id = p_session_id)
    AND NOT S.keep_live
    AND S.imported_archive_import_id IS NULL
    AND (S.archived_at IS NOT NULL OR S.content_restore_requested_at IS NULL
      OR S.content_restore_requested_at < P.cutoff)
    AND (S.archived_at < P.requested_before OR S.created_at < P.cutoff)
    AND ((p_session_id IS NULL AND S.archived_at < P.requested_before) OR (
    S.status IN ('idle', 'failed', 'cancelled')
    AND S.active_turn_id IS NULL
    AND S.input_wait_until IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM session_turns T
      WHERE T.workspace_id = S.workspace_id AND T.session_id = S.id
        AND (T.status IN ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
          OR (S.archived_at IS NULL AND greatest(T.created_at, T.updated_at) >= P.cutoff)))
    AND NOT EXISTS (
      SELECT 1 FROM session_human_input_requests H
      WHERE H.workspace_id = S.workspace_id AND H.session_id = S.id AND H.status = 'pending')
    -- An active goal in a failed chat reads as paused and cannot continue.
    AND NOT EXISTS (
      SELECT 1 FROM session_goals G
      WHERE G.workspace_id = S.workspace_id AND G.session_id = S.id AND G.status = 'active'
        AND S.status <> 'failed')
    AND NOT EXISTS (
      SELECT 1 FROM session_system_updates U
      WHERE U.workspace_id = S.workspace_id AND U.session_id = S.id AND U.state = 'pending'
        AND (S.archived_at IS NOT NULL OR (
          U.kind <> 'background_command_result'
          AND (U.kind NOT IN ('child_terminal_result', 'child_requires_action',
              'child_requires_action_resolved', 'child_paused', 'child_waiting_capacity',
              'child_progress')
            -- A child's notice blocks only when it would wake this chat.
            OR (S.status <> 'failed'
              AND U.kind IN ('child_terminal_result', 'child_requires_action',
                'child_waiting_capacity')
              AND (EXISTS (
                  SELECT 1 FROM session_goals G
                  WHERE G.workspace_id = S.workspace_id AND G.session_id = S.id
                    AND G.status = 'active')
                OR (U.kind IN ('child_terminal_result', 'child_requires_action')
                  AND NOT EXISTS (
                    SELECT 1 FROM session_goals G
                    WHERE G.workspace_id = S.workspace_id AND G.session_id = S.id))
                OR (U.kind = 'child_requires_action'
                  AND EXISTS (
                    SELECT 1 FROM session_goals G
                    WHERE G.workspace_id = S.workspace_id AND G.session_id = S.id
                      AND G.status = 'completed'))))))))
    AND NOT EXISTS (
      SELECT 1 FROM session_system_update_outbox O
      WHERE O.workspace_id = S.workspace_id AND O.target_session_id = S.id
        AND O.status = 'pending')
    AND NOT EXISTS (
      SELECT 1 FROM session_background_commands B
      WHERE B.workspace_id = S.workspace_id AND B.session_id = S.id
        AND B.state IN ('running', 'stopping'))
    AND NOT EXISTS (
      SELECT 1 FROM sessions C
      WHERE C.workspace_id = S.workspace_id AND C.parent_session_id = S.id
        AND C.content_archive_state IS NULL
        AND (C.status NOT IN ('idle', 'failed', 'cancelled')
          OR (S.archived_at IS NULL AND (
            C.created_at >= P.cutoff
            OR EXISTS (
              SELECT 1 FROM session_turns CT
              WHERE CT.workspace_id = C.workspace_id AND CT.session_id = C.id
                AND greatest(CT.created_at, CT.updated_at) >= P.cutoff)))))))
    AND NOT EXISTS (
      SELECT 1 FROM scheduled_tasks K
      WHERE K.workspace_id = S.workspace_id AND K.reusable_session_id = S.id
        AND K.deleted_at IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM site_auth_connections A
      WHERE A.workspace_id = S.workspace_id AND A.maintenance_session_id = S.id)
  ORDER BY S.archived_at IS NULL, S.archived_at, S.created_at, S.id
  LIMIT least(greatest(p_limit, 0), 100);
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);

      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
