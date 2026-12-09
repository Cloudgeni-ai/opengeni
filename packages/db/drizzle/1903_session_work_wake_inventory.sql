-- deployment-mode: rolling
-- Extend the existing identity-only dispatcher capability, preserving its
-- owner, grants and signature. Only the new caller requests the broader
-- inventory; old workers keep their exact child-only inventory while rolling.
-- Keep pg_temp explicitly last even on installs that already applied 1931.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1min';

DO $migration$
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.list_pending_child_terminal_wake_repairs_v1(
  p_limit integer, p_after_workspace_id uuid, p_after_session_id uuid
) RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
SET plan_cache_mode TO 'force_generic_plan'
SET join_collapse_limit TO '1'
AS $body$
DECLARE
  capability_id pg_catalog.uuid := gen_random_uuid();
  claim_needed constant boolean := row_security_active('%1$I.sessions'::pg_catalog.regclass)
    OR row_security_active('%1$I.session_turns'::pg_catalog.regclass)
    OR row_security_active('%1$I.session_system_updates'::pg_catalog.regclass)
    OR row_security_active('%1$I.session_attempt_interruptions'::pg_catalog.regclass)
    OR row_security_active('%1$I.session_system_update_outbox'::pg_catalog.regclass)
    OR row_security_active('%1$I.session_workflow_wake_outbox'::pg_catalog.regclass)
    OR row_security_active('%1$I.session_goals'::pg_catalog.regclass);
  first_key constant pg_catalog.uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN RAISE EXCEPTION 'invalid session work batch'; END IF;
  IF (p_after_workspace_id IS NULL) <> (p_after_session_id IS NULL) THEN
    RAISE EXCEPTION 'incomplete session work cursor';
  END IF;
  IF claim_needed THEN
    INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES
      (capability_id, pg_backend_pid(), pg_current_xact_id(), 'wakes');
  END IF;
  IF current_setting('opengeni.session_work_wake_inventory', true) = '1' THEN
    RETURN QUERY
    WITH work_ids AS NOT MATERIALIZED (
      SELECT turn.workspace_id, turn.session_id FROM %1$I.session_turns turn
      WHERE turn.status = 'queued'
        AND (turn.workspace_id, turn.session_id) >
          (coalesce(p_after_workspace_id, first_key), coalesce(p_after_session_id, first_key))
      UNION ALL
      SELECT input.workspace_id, input.session_id FROM %1$I.session_system_updates input
      WHERE input.state = 'pending'
        AND input.kind NOT IN ('child_requires_action_resolved', 'child_paused', 'child_progress')
        AND (input.workspace_id, input.session_id) >
          (coalesce(p_after_workspace_id, first_key), coalesce(p_after_session_id, first_key))
      UNION ALL
      SELECT interruption.workspace_id, interruption.session_id FROM %1$I.session_attempt_interruptions interruption
      WHERE interruption.state IN ('pending', 'delivered', 'acknowledged')
        AND (interruption.workspace_id, interruption.session_id) >
          (coalesce(p_after_workspace_id, first_key), coalesce(p_after_session_id, first_key))
      UNION ALL
      SELECT turn.workspace_id, turn.session_id FROM %1$I.session_turns turn
      WHERE turn.status IN ('running', 'requires_action', 'recovering', 'waiting_capacity')
        AND (turn.workspace_id, turn.session_id) >
          (coalesce(p_after_workspace_id, first_key), coalesce(p_after_session_id, first_key))
        AND turn.status IN ('requires_action', 'recovering')
      UNION ALL
      SELECT session.workspace_id, session.id FROM %1$I.sessions session
      WHERE (session.compact_requested OR session.input_wait_until IS NOT NULL)
        AND (session.workspace_id, session.id) >
          (coalesce(p_after_workspace_id, first_key), coalesce(p_after_session_id, first_key))
      UNION ALL
      SELECT goal.workspace_id, goal.session_id FROM %1$I.session_goals goal
      WHERE goal.status = 'active' AND goal.continuation_wake_revision > goal.continuation_observed_revision
        AND (goal.workspace_id, goal.session_id) >
          (coalesce(p_after_workspace_id, first_key), coalesce(p_after_session_id, first_key))
    )
    -- Check wake debt in keyset order, before counting a candidate against
    -- the page. Lateral lookup keeps the indexed work edges as the driver
    -- instead of hashing every session and wake in the deployment.
    SELECT DISTINCT ON (work.workspace_id, work.session_id)
      eligible.account_id, work.workspace_id, work.session_id
    FROM work_ids work
    CROSS JOIN LATERAL (
      SELECT session.account_id FROM %1$I.sessions session
      WHERE session.workspace_id = work.workspace_id AND session.id = work.session_id
        AND session.content_archive_state IS NULL AND session.imported_archive_import_id IS NULL
        AND session.status NOT IN ('failed', 'cancelled')
        AND NOT EXISTS (SELECT 1 FROM %1$I.session_workflow_wake_outbox wake
          WHERE wake.workspace_id = work.workspace_id AND wake.session_id = work.session_id
            AND wake.wake_revision > wake.delivered_revision)
      OFFSET 0
    ) eligible
    ORDER BY work.workspace_id, work.session_id LIMIT p_limit;
  ELSE
    RETURN QUERY
    SELECT DISTINCT input.account_id, input.workspace_id, input.session_id
    FROM %1$I.session_system_updates input
    JOIN %1$I.sessions parent ON parent.account_id = input.account_id
      AND parent.workspace_id = input.workspace_id AND parent.id = input.session_id
    JOIN %1$I.session_system_update_outbox producer
      ON producer.account_id = input.account_id AND producer.workspace_id = input.workspace_id
      AND producer.target_session_id = input.session_id AND producer.dedupe_key = input.dedupe_key
      AND producer.source_id = input.source_id AND producer.kind = 'child_terminal_result'
      AND producer.status = 'delivered'
    JOIN %1$I.sessions child ON child.account_id = input.account_id
      AND child.workspace_id = input.workspace_id AND child.id = producer.source_session_id
      AND child.parent_session_id = input.session_id AND child.id::text = input.source_id
    LEFT JOIN %1$I.session_workflow_wake_outbox wake
      ON wake.account_id = input.account_id AND wake.workspace_id = input.workspace_id
      AND wake.session_id = input.session_id
    WHERE input.state = 'pending' AND input.kind = 'child_terminal_result'
      AND input.payload ->> 'childSessionId' = input.source_id
      AND parent.status = 'idle' AND parent.active_turn_id IS NULL AND parent.admission_block IS NULL
      AND NOT EXISTS (SELECT 1 FROM %1$I.session_goals goal
        WHERE goal.workspace_id = input.workspace_id AND goal.session_id = input.session_id)
      AND (wake.session_id IS NULL OR wake.wake_revision = wake.delivered_revision)
      AND (p_after_workspace_id IS NULL OR
        (input.workspace_id, input.session_id) > (p_after_workspace_id, p_after_session_id))
    ORDER BY input.workspace_id, input.session_id, input.account_id LIMIT p_limit;
  END IF;
  IF claim_needed THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim WHERE claim.id = capability_id;
  END IF;
END $body$;
  $create$, current_schema());
END
$migration$;
