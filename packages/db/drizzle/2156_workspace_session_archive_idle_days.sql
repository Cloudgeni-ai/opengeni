-- deployment-mode: rolling
-- Each workspace may choose how long its chats can be idle before they are
-- archived (workspaces.settings.sessionArchiveIdleDays, whole days). The idle
-- archive's candidate routine now takes the cutoff from each chat's own
-- workspace, both when it lists candidates and when it rechecks one chat under
-- its write lock:
--
--   workspace's own days, else p_idle_seconds (the deployment's standard),
--   never more than opengeni.session_archive_max_idle_seconds when the caller
--   set it for its transaction (the deployment's maximum), and never less than
--   an hour, as before.
--
-- The cutoffs are computed once per workspace, not per chat. A stored value
-- that is not a whole number of days from 1 to 9999 counts as unset.
--
-- A chat a person archived may still carry keep_live: their Archive outranks
-- the mark, which stays stored so Undo returns the chat exactly as it was and
-- is cleared when the chat is stored or restored. Until now Archive refused a
-- kept chat, so no such row exists yet.
--
-- Everything else is 1870's routine, unchanged.
--
-- Rolling: the previous release's worker calls the same signature without the
-- maximum, so it already follows every workspace's own time and never archives
-- a chat before it. Only the new API writes that setting, and it refuses values
-- above the maximum, so an old worker needs no cap of its own. CREATE OR
-- REPLACE keeps the owner, ACL, signature and SET clauses and takes no table
-- lock. workspaces has no row-level security, so the session_archive
-- maintenance claim needs no new grant to read it.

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
    SELECT clock_timestamp() AS checked_at,
      nullif(pg_catalog.current_setting(
        'opengeni.session_archive_max_idle_seconds', true), '')::bigint AS max_seconds
  ), stored AS (
    SELECT W.id AS workspace_id,
      CASE WHEN W.settings ->> 'sessionArchiveIdleDays' ~ '^[1-9][0-9]{0,3}$'
        THEN (W.settings ->> 'sessionArchiveIdleDays')::bigint * 86400 END AS own_seconds
    FROM workspaces W
    WHERE p_session_id IS NULL
      OR W.id = (SELECT X.workspace_id FROM sessions X WHERE X.id = p_session_id)
  ), cutoffs AS MATERIALIZED (
    SELECT I.workspace_id,
      P.checked_at - make_interval(secs => greatest(
        -- No maximum from the caller (NULL) leaves the workspace's time as it is.
        least(coalesce(I.own_seconds, p_idle_seconds), P.max_seconds), 3600)) AS cutoff,
      P.checked_at - interval '13 seconds' AS requested_before
    FROM stored I, params P
  )
  SELECT S.account_id, S.workspace_id, S.id
  FROM sessions S JOIN cutoffs P ON P.workspace_id = S.workspace_id
  WHERE S.content_archive_state IS NULL
    AND (p_session_id IS NULL OR S.id = p_session_id)
    -- A person's Archive outranks the mark that keeps a chat from idle archiving.
    AND (S.archived_at IS NOT NULL OR NOT S.keep_live)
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
