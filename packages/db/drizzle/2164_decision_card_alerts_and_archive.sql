-- deployment-mode: rolling
-- What decision cards needed from a release that knows them everywhere:
--
-- 1. The runtime role may call sync_decision_card_pushes_v1, which 2143 created
--    withheld, so a decision that lands first in a person's stack alerts their
--    phone. The previous release already accepts it granted or withheld and
--    checks it before each use, so its alerts start with this grant too.
--
-- 2. A chat with a card its person hasn't answered is no longer archived for
--    being idle, like a chat with a pending question. Until now the card left
--    the stack with its chat, without a word to anyone. The routine is 2156's,
--    with that one condition added. Its maintenance claim gets the grant and
--    the owner-only policy to read decision_cards (1800); the table's
--    restrictive policy passes through the chat, which the claim already sees.
--
-- Rolling: the previous release calls the same signature and gets fewer
-- candidates. CREATE OR REPLACE keeps the owner, ACL and signature and takes
-- no table lock. The policy holds ACCESS EXCLUSIVE on decision_cards alone, and
-- waits at most 300 ms for it on each attempt. Rerunning changes nothing.

DO $decision_card_runtime_grant$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.sync_decision_card_pushes_v1(uuid) TO %I',
      application_role);
  END LOOP;
END $decision_card_runtime_grant$;

DO $decision_card_archive_claim$
DECLARE
  owner_role name;
  capability constant text := pg_catalog.format('select:%I.decision_cards', current_schema());
  attempt integer;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  VALUES ('session_archive', capability)
  ON CONFLICT DO NOTHING;
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy existing
        WHERE existing.polrelid = 'decision_cards'::regclass
          AND existing.polname = 'zz_maintenance_claim_select'
      ) THEN
        EXECUTE pg_catalog.format(
          'CREATE POLICY zz_maintenance_claim_select ON decision_cards FOR SELECT TO %I '
          'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
          owner_role, capability);
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END $decision_card_archive_claim$;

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
 SET plan_cache_mode TO 'force_custom_plan'
 SET jit TO 'off'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_archive');
BEGIN
  RETURN QUERY
  WITH params AS (
    SELECT clock_timestamp() AS checked_at,
      nullif(pg_catalog.current_setting(
        'opengeni.session_archive_max_idle_seconds', true), '')::bigint AS max_seconds,
      -- Only the workspaces that chose a time of their own, by id.
      (SELECT jsonb_object_agg(W.id, W.settings ->> 'sessionArchiveIdleDays')
        FROM workspaces W
        WHERE W.settings ->> 'sessionArchiveIdleDays' ~ '^[1-9][0-9]{0,3}$'
          AND (p_session_id IS NULL
            OR W.id = (SELECT X.workspace_id FROM sessions X WHERE X.id = p_session_id))
      ) AS own_days
  )
  SELECT S.account_id, S.workspace_id, S.id
  FROM sessions S CROSS JOIN params I CROSS JOIN LATERAL (
    SELECT I.checked_at - make_interval(secs => greatest(
        -- No maximum from the caller (NULL) leaves the workspace's time as it is.
        least(coalesce((I.own_days ->> S.workspace_id::text)::bigint * 86400, p_idle_seconds),
          I.max_seconds), 3600)) AS cutoff,
      I.checked_at - interval '13 seconds' AS requested_before
    -- Computed once per chat, not again in every condition below.
    OFFSET 0
  ) P
  WHERE S.content_archive_state IS NULL
    AND (p_session_id IS NULL OR S.id = p_session_id)
    -- A person's Archive outranks the mark that keeps a chat from idle archiving.
    AND (S.archived_at IS NOT NULL OR NOT S.keep_live)
    AND S.imported_archive_import_id IS NULL
    AND (S.archived_at IS NOT NULL OR S.content_restore_requested_at IS NULL
      OR S.content_restore_requested_at < P.cutoff)
    AND (S.archived_at < P.requested_before
      OR (S.archived_at IS NULL AND S.created_at < P.cutoff))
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
    -- Nor may a card its person hasn't answered. An archive a person asked for
    -- has already taken the chat's cards out of every stack.
    AND (S.archived_at IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM decision_cards D
      WHERE D.workspace_id = S.workspace_id AND D.session_id = S.id AND D.state = 'waiting'))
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
  -- Ascending puts unset archived_at last: a person's Archive comes first.
  ORDER BY S.archived_at, S.created_at, S.id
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
