-- deployment-mode: rolling
-- Where a finished code call's answer went (2292), and the list of chats with
-- answers to write, move or delete. Nothing moves until a deployment turns that on.
--
-- Rolling: two nullable columns that the previous release never writes, and a
-- function that the runtime may not call until a later release or an operator
-- grants it. The new lifecycle check holds for every row the old one allows, so
-- it needs no scan here; 2296 validates it.
-- contract-step: the previous release is unaffected; the replaced check only allows more, and the revoke is on what this file creates.

ALTER TABLE session_attempt_codemode_calls
  ADD COLUMN result_file_id uuid,
  ADD COLUMN result_expired_at timestamptz,
  ADD CONSTRAINT session_attempt_codemode_calls_result_file_fk FOREIGN KEY (session_id, result_file_id)
    REFERENCES session_codemode_answer_files(session_id, id)
    -- Deleting a chat removes both, in either order.
    DEFERRABLE INITIALLY DEFERRED NOT VALID,
  DROP CONSTRAINT session_attempt_codemode_calls_lifecycle_check,
  ADD CONSTRAINT session_attempt_codemode_calls_lifecycle_check CHECK ((((state = ANY (ARRAY['queued'::text, 'waiting_for_approval'::text])) AND ((state <> 'waiting_for_approval'::text) OR (approval_request_id IS NOT NULL)) AND (claim_id IS NULL) AND (claimed_at IS NULL) AND (execution_started_at IS NULL) AND (claim_expires_at IS NULL) AND (completed_at IS NULL) AND (result IS NULL) AND (error_code IS NULL) AND (error_message IS NULL)) OR ((state = 'running'::text) AND (claim_id IS NOT NULL) AND (claimed_at IS NOT NULL) AND (claim_expires_at IS NOT NULL) AND (completed_at IS NULL) AND (result IS NULL) AND (error_code IS NULL) AND (error_message IS NULL)) OR ((state = 'completed'::text) AND (claim_id IS NOT NULL) AND (claimed_at IS NOT NULL) AND (execution_started_at IS NOT NULL) AND (claim_expires_at IS NOT NULL) AND (completed_at IS NOT NULL) AND ((result IS NOT NULL) OR (result_file_id IS NOT NULL) OR (result_expired_at IS NOT NULL)) AND (error_code IS NULL) AND (error_message IS NULL)) OR ((state = 'failed'::text) AND (claim_id IS NOT NULL) AND (claimed_at IS NOT NULL) AND (claim_expires_at IS NOT NULL) AND (completed_at IS NOT NULL) AND (result IS NULL) AND (error_code IS NOT NULL) AND (error_message IS NOT NULL)) OR ((state = 'outcome_unknown'::text) AND (claim_id IS NOT NULL) AND (claimed_at IS NOT NULL) AND (execution_started_at IS NOT NULL) AND (claim_expires_at IS NOT NULL) AND (completed_at IS NOT NULL) AND (result IS NULL) AND (error_code IS NOT NULL) AND (error_message IS NOT NULL)) OR ((state = 'cancelled'::text) AND (claim_id IS NULL) AND (claimed_at IS NULL) AND (execution_started_at IS NULL) AND (claim_expires_at IS NULL) AND (completed_at IS NOT NULL) AND (result IS NULL) AND (error_code IS NOT NULL) AND (error_message IS NOT NULL)))) NOT VALID;
COMMENT ON COLUMN session_attempt_codemode_calls.result_file_id IS
  'The file that also holds this answer or, when result is NULL, the only one that does.';
COMMENT ON COLUMN session_attempt_codemode_calls.result_expired_at IS
  'When the moved answer was deleted. The rest of the row stays.';

DO $migration$
DECLARE
  data_schema constant text := current_schema();
  owner_role name;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;

  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  SELECT 'codemode_answers', pg_catalog.format(granted.kind || ':%I.' || granted.relation, data_schema)
  FROM (VALUES ('select', 'sessions'), ('visibility', 'sessions'), ('select', 'session_turns'),
    ('select', 'session_attempt_codemode_calls'), ('select', 'session_codemode_answer_files')
  ) granted(kind, relation)
  ON CONFLICT DO NOTHING;
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON session_attempt_codemode_calls FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, pg_catalog.format('select:%I.session_attempt_codemode_calls', data_schema));

  -- Chats with something to do, the longest waiting first, ids only: answers to
  -- write (when p_ended_before is given), compared files to move (p_move), files
  -- past their time, and files whose writer never finished.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.list_codemode_answer_work_v1(
      p_ended_before timestamptz, p_move boolean, p_skip uuid[], p_limit integer)
    RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    SET plan_cache_mode TO 'force_custom_plan'
    SET jit TO 'off'
    AS $body$
    #variable_conflict use_column
    DECLARE
      maintenance_claim uuid := opengeni_private.maintenance_claim_open('codemode_answers');
    BEGIN
      RETURN QUERY
      WITH waiting AS (
        (SELECT C.account_id, C.workspace_id, C.session_id, C.completed_at AS since
          FROM session_attempt_codemode_calls C
          JOIN session_turns T ON T.id = C.turn_id AND T.session_id = C.session_id
          JOIN sessions S ON S.id = C.session_id AND S.content_archive_state IS NULL
          WHERE p_ended_before IS NOT NULL AND C.completed_at < p_ended_before
            AND C.session_id <> ALL (coalesce(p_skip, '{}'))
            AND C.state = 'completed' AND C.result IS NOT NULL AND C.result_file_id IS NULL
            AND T.status IN ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
            AND T.finished_at < p_ended_before
          ORDER BY C.completed_at LIMIT 20000)
        UNION ALL
        SELECT F.account_id, F.workspace_id, F.session_id, F.created_at
          FROM session_codemode_answer_files F
          JOIN sessions S ON S.id = F.session_id
          WHERE F.session_id <> ALL (coalesce(p_skip, '{}'))
            AND ((F.compared_at IS NULL AND F.created_at < clock_timestamp() - interval '2 hours')
              OR (S.content_archive_state IS NULL AND (F.expires_at <= clock_timestamp()
                OR (p_move AND F.compared_at IS NOT NULL AND F.moved_at IS NULL))))
      )
      SELECT W.account_id, W.workspace_id, W.session_id
      FROM waiting W
      GROUP BY W.account_id, W.workspace_id, W.session_id
      ORDER BY min(W.since), W.session_id
      LIMIT least(greatest(p_limit, 0), 10000);
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
    $body$
  $definition$, data_schema);
  REVOKE ALL ON FUNCTION opengeni_private.list_codemode_answer_work_v1(timestamptz, boolean, uuid[], integer) FROM PUBLIC;
END
$migration$;
