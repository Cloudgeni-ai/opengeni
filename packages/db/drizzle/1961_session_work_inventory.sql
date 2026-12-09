-- deployment-mode: rolling
-- One inventory for the session-work reconciler (PEL-4126).
--
-- A session moves only when a workflow wake arrives. Lost wakes were repaired
-- by two special-case scanners, each with its own inventory: recovering turns
-- still owed a quiescence receipt or stranded by a worker death
-- (list_quiescence_receipt_wake_repairs_v1), and a pending child result on an
-- idle parent with no goal (list_pending_child_terminal_wake_repairs_v1).
-- Every other kind of stranded work (a queued prompt, an answered approval, a
-- requested compaction, any other machine input, an input wait that timed
-- out) had no repair at all.
--
-- The application now defines "this session has work" once
-- (`sessionHasWork`: the admission peek plus the producers' machine-input
-- wake policy) and one reconciler wakes every session that has work but no
-- wake. This inventory is its discovery: a superset of the sessions that can
-- have work, from the indexed places work lives, of sessions with no wake
-- pending or delivered in the last two minutes, no live attempt and no
-- attempt closed in the last two minutes. Discovery is not admission: the
-- reconciler rechecks `sessionHasWork` under the session locks.
--
-- Sources, each through a partial index:
--   * the current turn waiting to run again (recovering, waiting for
--     capacity), or requiring action with an answer recorded for it;
--   * a queued prompt;
--   * a pending machine input that may wake by itself: not a deferred child
--     notice, and a background command result only with an open input wait;
--   * an interruption not yet settled, or whose attempt is not quiesced;
--   * a requested compaction or an open input wait (1958's partial index;
--     both are rare at any moment, so it stays small);
--   * an armed goal continuation (1959's partial index): an active goal whose
--     continuation wake revision is ahead of the observed one.
-- A session's own direct Pause excludes it, except for DB-only settlement
-- work (a recovering projection or an open interruption): a direct pause is
-- never defeated by a descendant override. Ancestor and workspace pauses are
-- left to `sessionHasWork`.
--
-- Cutover. Work stranded before this migration is not woken: a turn
-- resuming weeks later, or an approval answered long ago finally running its
-- action, would act on stale context nobody expects any more. This migration
-- records its own time as the cutover (opengeni_private.session_work_cutover_v1(),
-- a constant the application reads too). A session is stranded before the
-- cutover while it was created before it and has since had no wake
-- registered or delivered, no attempt started, no prompt queued and no input
-- added other than a child's notice (`strandedBeforeCutoverSql` is the
-- application's copy of this predicate). The inventory leaves such a
-- session out unless it is directly paused: a wake under Pause only settles
-- (a missing quiescence receipt, a recovering projection parked idle) and
-- runs nothing, in this release and the previous one alike. The rest is
-- settled once, without running anything, through a settlement mode of the
-- inventory that only this release selects (by setting
-- opengeni.session_work_cutover_settlement for its transaction), so the
-- previous release's repair, which calls the inventory without it, can never
-- resume it. It selects quiet sessions only, and only what the reconciler
-- settles, so it empties:
--   * a current turn stranded before the cutover that would run again
--     (recovering, waiting for capacity without a live subscription capacity
--     waiter, whose own capacity transaction resumes it, or requiring action
--     with an answer since its current pause; an unanswered one waits for
--     its person and is not selected), with no direct Pause and no
--     worker-loss expiry marker for its execution. Under no Pause it is
--     stopped with the existing worker-loss outcome; a stop that declines
--     only because the attempt still owes a writer records the marker in
--     its own transaction, and a stop that fails is retried next lap; while
--     its attempt still owes its quiescence receipt, or while an ancestor's
--     or the workspace's Pause holds it, it gets the expiry marker instead
--     (both releases' claims stop a marked recovering turn instead of running
--     it, also after Resume), and a recovering one owing its receipt is
--     woken for it only when nothing else is pending;
--   * a pending schedule fire from before the cutover, stranded or not,
--     paused or not: it is superseded (the schedule's next fire runs
--     normally). A later settlement-only wake or a new message does not
--     make a weeks-old fire current, and every claim of this release drops
--     one before admission. A directly paused session selected for its fire
--     keeps its turn unmarked for the person's Resume.
--     Accepted rolling-window case: until every worker runs this release, a
--     claim of the previous release still delivers such a fire if that
--     exact session is claimed meanwhile, whether its person messages it or
--     one of the previous release's two repairs wakes it (an idle, goalless
--     parent with a pending child result, or a recovering turn its original
--     quiescence inventory still selects: one stranded after the cutover, or
--     directly paused). At worst one old fire
--     runs late as the session's own work. Dropping the fires here
--     instead would need a FORCE-RLS owner window on session_system_updates
--     and scheduled_task_runs and a SQL copy of
--     transition_scheduled_agent_run.
--     Accepted rolling-window case for recoveries, of the same kind: a page
--     of candidates the previous release's quiescence repair read before
--     this migration commits is processed by that worker in its own later
--     transactions, which do not know the cutover. A stranded recovery in
--     such a page can be woken once and resume. Only a session the
--     original inventory selected at that moment is affected, which is
--     exactly one the previous release would wake anyway; after the commit
--     neither release's repair lists it again. A write-side fence on the
--     wake outbox for one lap of the old binary is not worth it.
-- Queued prompts and other pending inputs stay where they are, visible and
-- recallable; the session's next wake (a new message, Resume, an unblocking
-- transaction) runs them as
-- before. Work stranded after the cutover is woken normally.
--
-- The routine keeps its historical name so its grant and every caller keep
-- working; a rename is a later contract step with the deferred-grant
-- protocol, together with dropping list_pending_child_terminal_wake_repairs_v1.
--
-- Rolling: CREATE OR REPLACE keeps owner, ACL and signature. Only this
-- release's reconciler selects the new inventory, by setting
-- opengeni.session_work_inventory = 'v2' for its listing transaction. The
-- previous release calls the same signature without it and gets its exact
-- original candidates (the last branch), so its quiescence repair behaves as
-- before while the deployment rolls, except that it no longer lists a
-- session the settlement owns (stranded before the cutover, not directly
-- paused): its wake would postdate the cutover and let the turn resume, or
-- stop a marked turn and then admit a weeks-old queued message. Its child-result scanner keeps its unchanged inventory. Each
-- attempt waits at most 300 ms for a
-- lock and retries a busy catalog after a short random pause. Every table the
-- three selections read already admits the 'wakes' maintenance claim
-- (1672-1676, 1801-1848, 1960). The cutover function is new and invoker-rights; only
-- the application roles may execute it. No new SECURITY DEFINER routine is
-- added: the previous release's runtime posture rejects an unknown callable
-- definer, so the settlement selection is a mode of the existing inventory.
-- The cutover's value is the migration's transaction time, inlined into the
-- inventory as the same literal; a replay keeps the recorded cutover.
DO $migration$
DECLARE
  data_schema constant text := current_schema();
  cutover timestamptz;
  application_role text;
  stranded_sql text;
  settlement_sql text;
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      IF pg_catalog.to_regprocedure('opengeni_private.session_work_cutover_v1()') IS NULL THEN
        cutover := pg_catalog.transaction_timestamp();
        EXECUTE pg_catalog.format($cutover$
CREATE FUNCTION opengeni_private.session_work_cutover_v1() RETURNS timestamp with time zone
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $body$ SELECT %1$L::pg_catalog.timestamptz $body$;
        $cutover$, cutover);
      ELSE
        EXECUTE 'SELECT opengeni_private.session_work_cutover_v1()' INTO cutover;
      END IF;
      REVOKE ALL ON FUNCTION opengeni_private.session_work_cutover_v1() FROM PUBLIC;
      FOR application_role IN
        SELECT r.rolname
        FROM pg_catalog.jsonb_array_elements_text(
          coalesce(nullif(pg_catalog.current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
        ) configured(value)
        JOIN pg_catalog.pg_roles r ON r.rolname = configured.value
        UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
      LOOP
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION opengeni_private.session_work_cutover_v1() TO %I', application_role);
      END LOOP;

      -- Stranded before the cutover, over the session, wake and latest-attempt
      -- rows (`strandedBeforeCutoverSql` is the application's copy).
      stranded_sql := pg_catalog.format($stranded$(session.created_at < %2$L::pg_catalog.timestamptz
      AND (wake.session_id IS NULL OR wake.updated_at < %2$L::pg_catalog.timestamptz)
      AND (latest.started_at IS NULL OR latest.started_at < %2$L::pg_catalog.timestamptz)
      AND NOT EXISTS (
        SELECT 1 FROM %1$I.session_turns queued
        WHERE queued.workspace_id = session.workspace_id AND queued.session_id = session.id
          AND queued.status = 'queued' AND queued.created_at >= %2$L::pg_catalog.timestamptz)
      AND NOT EXISTS (
        SELECT 1 FROM %1$I.session_system_updates input
        WHERE input.workspace_id = session.workspace_id AND input.session_id = session.id
          AND input.state = 'pending' AND input.created_at >= %2$L::pg_catalog.timestamptz
          AND input.kind NOT IN ('child_terminal_result', 'child_requires_action',
            'child_requires_action_resolved', 'child_paused', 'child_waiting_capacity',
            'child_progress')))$stranded$, data_schema, cutover);

      -- The current release's one-time settlement selection, over quiet
      -- sessions: those stranded before the cutover whose current turn would
      -- run again (recovering, waiting for capacity with no live capacity
      -- waiter, or requiring action with an answer; no direct Pause; no
      -- worker-loss expiry marker for its execution yet), and any with a
      -- schedule fire from before the
      -- cutover, stranded or not, paused or not. The
      -- inventory returns it instead of its ordinary candidates only when its
      -- caller set opengeni.session_work_cutover_settlement for the
      -- transaction, which only this release does: the previous release's
      -- repair never sees these sessions. It is a mode of the inventory, not a
      -- routine of its own, because a new SECURITY DEFINER routine cannot be
      -- granted to the runtime in the release that adds it (the previous
      -- release's runtime posture rejects an unknown callable definer).
      settlement_sql := pg_catalog.format($settle$
        WITH source AS MATERIALIZED (
          SELECT turn.workspace_id AS source_workspace_id, turn.session_id AS source_session_id
          FROM %1$I.session_turns turn
          WHERE turn.status IN ('recovering', 'waiting_capacity', 'requires_action')
            AND turn.created_at < %2$L::pg_catalog.timestamptz
            AND (p_after_workspace_id IS NULL OR
              (turn.workspace_id, turn.session_id) > (p_after_workspace_id, p_after_session_id))
          UNION
          SELECT fire.workspace_id, fire.session_id
          FROM %1$I.session_system_updates fire
          WHERE fire.state = 'pending' AND fire.kind = 'scheduled_occurrence'
            AND fire.created_at < %2$L::pg_catalog.timestamptz
            AND (p_after_workspace_id IS NULL OR
              (fire.workspace_id, fire.session_id) > (p_after_workspace_id, p_after_session_id))
        )
        SELECT session.account_id, session.workspace_id, session.id
        FROM (
          SELECT ordered.source_workspace_id, ordered.source_session_id
          FROM source ordered
          ORDER BY ordered.source_workspace_id, ordered.source_session_id
        ) source
        CROSS JOIN LATERAL (
          SELECT candidate.account_id, candidate.workspace_id, candidate.id,
            candidate.direct_control_state, candidate.content_archive_state,
            candidate.imported_archive_import_id, candidate.created_at, candidate.active_turn_id
          FROM %1$I.sessions candidate
          WHERE candidate.workspace_id = source.source_workspace_id
            AND candidate.id = source.source_session_id
          LIMIT 1
        ) session
        LEFT JOIN LATERAL (
          SELECT outbox.session_id, outbox.wake_revision, outbox.delivered_revision, outbox.updated_at
          FROM %1$I.session_workflow_wake_outbox outbox
          WHERE outbox.workspace_id = session.workspace_id AND outbox.session_id = session.id
          LIMIT 1
        ) wake ON true
        LEFT JOIN LATERAL (
          SELECT true AS running
          FROM %1$I.session_turn_attempts live
          WHERE live.workspace_id = session.workspace_id AND live.session_id = session.id
            AND live.state IN ('claimed', 'running')
          LIMIT 1
        ) live ON true
        LEFT JOIN LATERAL (
          SELECT latest.started_at, coalesce(latest.closed_at, latest.updated_at) AS closed_at
          FROM %1$I.session_turn_attempts latest
          WHERE latest.workspace_id = session.workspace_id AND latest.session_id = session.id
          ORDER BY latest.started_at DESC, latest.id DESC LIMIT 1
        ) latest ON true
        WHERE session.content_archive_state IS NULL AND session.imported_archive_import_id IS NULL
          -- Quiet, as the reconciler's locked recheck requires: a session
          -- still being woken or run is left to its own workflow.
          AND (wake.session_id IS NULL OR (wake.wake_revision = wake.delivered_revision
            AND wake.updated_at < now() - interval '2 minutes'))
          AND live.running IS NULL
          AND (latest.closed_at IS NULL OR latest.closed_at < now() - interval '2 minutes')
          -- A schedule fire from before the cutover on a quiet session is
          -- stale whatever else happened since (a settlement-only wake under
          -- Pause, from either release, a new message): it is dropped.
          AND (EXISTS (
              SELECT 1 FROM %1$I.session_system_updates fire
              WHERE fire.workspace_id = session.workspace_id AND fire.session_id = session.id
                AND fire.state = 'pending' AND fire.kind = 'scheduled_occurrence'
                AND fire.created_at < %2$L::pg_catalog.timestamptz)
            -- A current turn stranded before the cutover that would run
            -- again, not yet settled by it (no expiry marker for this
            -- execution). The reconciler settles every one it selects, so
            -- the selection empties.
            OR (%3$s AND session.direct_control_state IS DISTINCT FROM 'paused' AND EXISTS (
              SELECT 1 FROM %1$I.session_turns current_turn
              WHERE current_turn.workspace_id = session.workspace_id
                AND current_turn.id = session.active_turn_id
                AND (current_turn.status = 'recovering'
                  -- A turn parked on a live subscription capacity waiter is
                  -- resumed by that waiter's own capacity transaction.
                  OR (current_turn.status = 'waiting_capacity' AND NOT EXISTS (
                    SELECT 1 FROM %1$I.subscription_capacity_waiters waiter
                    WHERE waiter.workspace_id = session.workspace_id
                      AND waiter.session_id = session.id))
                  -- Answered since its current pause; an answer to an
                  -- earlier pause of the same turn does not count.
                  OR (current_turn.status = 'requires_action' AND EXISTS (
                    SELECT 1 FROM %1$I.session_events answer
                    WHERE answer.workspace_id = current_turn.workspace_id
                      AND answer.turn_id = current_turn.id
                      AND answer.type IN ('user.approvalDecision', 'user.humanInputResponse')
                      AND answer.sequence > (
                        SELECT paused.sequence FROM %1$I.session_events paused
                        WHERE paused.workspace_id = current_turn.workspace_id
                          AND paused.session_id = current_turn.session_id
                          AND paused.id = current_turn.trigger_event_id))))
                AND (current_turn.metadata -> 'workerLossResumeExpired' ->> 'executionGeneration')
                  IS DISTINCT FROM current_turn.execution_generation::text)))
        ORDER BY source.source_workspace_id, source.source_session_id LIMIT p_limit
      $settle$, data_schema, cutover, stranded_sql);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(p_limit integer, p_after_workspace_id uuid, p_after_session_id uuid) RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $body$
    #variable_conflict use_column
    DECLARE capability_id pg_catalog.uuid := gen_random_uuid();
      claim_needed constant boolean :=
        row_security_active('%1$I.sessions'::pg_catalog.regclass)
        OR row_security_active('%1$I.session_turns'::pg_catalog.regclass)
        OR row_security_active('%1$I.session_turn_attempts'::pg_catalog.regclass)
        OR row_security_active('%1$I.session_workflow_wake_outbox'::pg_catalog.regclass)
        OR row_security_active('%1$I.session_attempt_interruptions'::pg_catalog.regclass)
        OR row_security_active('%1$I.session_system_updates'::pg_catalog.regclass)
        OR row_security_active('%1$I.session_events'::pg_catalog.regclass)
        OR row_security_active('%1$I.subscription_capacity_waiters'::pg_catalog.regclass)
        OR row_security_active('%1$I.session_goals'::pg_catalog.regclass)
        OR row_security_active('%1$I.workspace_inference_controls'::pg_catalog.regclass);
    BEGIN
      IF p_limit < 1 OR p_limit > 100 THEN RAISE EXCEPTION 'invalid session work batch'; END IF;
      IF (p_after_workspace_id IS NULL) <> (p_after_session_id IS NULL) THEN
        RAISE EXCEPTION 'incomplete session work cursor';
      END IF;
      IF claim_needed THEN
        INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES
          (capability_id, pg_backend_pid(), pg_current_xact_id(), 'wakes');
      END IF;
      IF pg_catalog.current_setting('opengeni.session_work_cutover_settlement', true) = 'on' THEN
        RETURN QUERY
%4$s;
      ELSIF pg_catalog.current_setting('opengeni.session_work_inventory', true) = 'v2' THEN
      RETURN QUERY
        WITH source AS MATERIALIZED (
          SELECT turn.workspace_id AS source_workspace_id, turn.session_id AS source_session_id
          FROM %1$I.session_turns turn
          WHERE turn.status IN ('recovering', 'waiting_capacity')
            AND (p_after_workspace_id IS NULL OR
              (turn.workspace_id, turn.session_id) > (p_after_workspace_id, p_after_session_id))
          UNION
          -- A turn requiring action has work only once an answer is recorded
          -- for it (`pauseResponseTrigger` decides which one resumes it).
          SELECT turn.workspace_id, turn.session_id
          FROM %1$I.session_turns turn
          WHERE turn.status = 'requires_action'
            AND (p_after_workspace_id IS NULL OR
              (turn.workspace_id, turn.session_id) > (p_after_workspace_id, p_after_session_id))
            AND EXISTS (
              SELECT 1 FROM %1$I.session_events answer
              WHERE answer.workspace_id = turn.workspace_id AND answer.turn_id = turn.id
                AND answer.type IN ('user.approvalDecision', 'user.humanInputResponse'))
          UNION
          SELECT turn.workspace_id, turn.session_id
          FROM %1$I.session_turns turn
          WHERE turn.status = 'queued'
            AND (p_after_workspace_id IS NULL OR
              (turn.workspace_id, turn.session_id) > (p_after_workspace_id, p_after_session_id))
          UNION
          SELECT input.workspace_id, input.session_id
          FROM %1$I.session_system_updates input
          WHERE input.state = 'pending'
            AND input.kind NOT IN ('child_requires_action_resolved', 'child_paused', 'child_progress')
            AND (p_after_workspace_id IS NULL OR
              (input.workspace_id, input.session_id) > (p_after_workspace_id, p_after_session_id))
            AND (input.kind <> 'background_command_result' OR EXISTS (
              SELECT 1 FROM %1$I.sessions waiting
              WHERE waiting.workspace_id = input.workspace_id AND waiting.id = input.session_id
                AND waiting.input_wait_turn_id IS NOT NULL))
          UNION
          SELECT interruption.workspace_id, interruption.session_id
          FROM %1$I.session_attempt_interruptions interruption
          WHERE (interruption.state IN ('pending', 'delivered', 'acknowledged')
              OR NOT interruption.attempt_quiesced)
            AND (p_after_workspace_id IS NULL OR
              (interruption.workspace_id, interruption.session_id) > (p_after_workspace_id, p_after_session_id))
          UNION
          SELECT pending.workspace_id, pending.id
          FROM %1$I.sessions pending
          WHERE (pending.compact_requested OR pending.input_wait_turn_id IS NOT NULL)
            AND (p_after_workspace_id IS NULL OR
              (pending.workspace_id, pending.id) > (p_after_workspace_id, p_after_session_id))
          UNION
          -- An armed goal continuation: its workflow wake materializes it.
          SELECT goal.workspace_id, goal.session_id
          FROM %1$I.session_goals goal
          WHERE goal.status = 'active'
            AND goal.continuation_wake_revision > goal.continuation_observed_revision
            AND (p_after_workspace_id IS NULL OR
              (goal.workspace_id, goal.session_id) > (p_after_workspace_id, p_after_session_id))
        )
        -- Each candidate is looked up through its own keys (LIMIT keeps every
        -- lateral a parameterized index probe, so the plan cannot turn into a
        -- scan of sessions, attempts or wakes as their statistics change).
        -- Candidates are probed in cursor order and the page stops at its
        -- limit, so a sweep probes each discovered session once rather than
        -- every remaining one on every page.
        SELECT session.account_id, session.workspace_id, session.id
        FROM (
          SELECT ordered.source_workspace_id, ordered.source_session_id
          FROM source ordered
          ORDER BY ordered.source_workspace_id, ordered.source_session_id
        ) source
        CROSS JOIN LATERAL (
          SELECT candidate.account_id, candidate.workspace_id, candidate.id,
            candidate.status, candidate.direct_control_state,
            candidate.content_archive_state, candidate.imported_archive_import_id,
            candidate.created_at, candidate.active_turn_id
          FROM %1$I.sessions candidate
          WHERE candidate.workspace_id = source.source_workspace_id
            AND candidate.id = source.source_session_id
          LIMIT 1
        ) session
        LEFT JOIN LATERAL (
          SELECT outbox.session_id, outbox.wake_revision, outbox.delivered_revision, outbox.updated_at
          FROM %1$I.session_workflow_wake_outbox outbox
          WHERE outbox.workspace_id = session.workspace_id AND outbox.session_id = session.id
          LIMIT 1
        ) wake ON true
        LEFT JOIN LATERAL (
          SELECT true AS running
          FROM %1$I.session_turn_attempts live
          WHERE live.workspace_id = session.workspace_id AND live.session_id = session.id
            AND live.state IN ('claimed', 'running')
          LIMIT 1
        ) live ON true
        LEFT JOIN LATERAL (
          SELECT latest.started_at, coalesce(latest.closed_at, latest.updated_at) AS closed_at
          FROM %1$I.session_turn_attempts latest
          WHERE latest.workspace_id = session.workspace_id AND latest.session_id = session.id
          ORDER BY latest.started_at DESC, latest.id DESC LIMIT 1
        ) latest ON true
        WHERE session.content_archive_state IS NULL AND session.imported_archive_import_id IS NULL
          AND (wake.session_id IS NULL OR (wake.wake_revision = wake.delivered_revision
            AND wake.updated_at < now() - interval '2 minutes'))
          AND live.running IS NULL
          AND (latest.closed_at IS NULL OR latest.closed_at < now() - interval '2 minutes')
          AND (session.direct_control_state IS DISTINCT FROM 'paused'
            OR session.status = 'recovering'
            OR EXISTS (
              SELECT 1 FROM %1$I.session_attempt_interruptions open_interruption
              WHERE open_interruption.workspace_id = session.workspace_id
                AND open_interruption.session_id = session.id
                AND (open_interruption.state IN ('pending', 'delivered', 'acknowledged')
                  OR NOT open_interruption.attempt_quiesced)))
          -- Stranded before the cutover: woken only under a direct Pause, for
          -- settlement that runs nothing. The current release settles the
          -- rest once through the settlement mode above.
          AND (session.direct_control_state = 'paused' OR NOT %3$s)
        ORDER BY source.source_workspace_id, source.source_session_id LIMIT p_limit;
      ELSE
        -- The previous release's repair, which does not select the new
        -- inventory, keeps its exact original candidates (recovering turns
        -- owed a quiescence receipt or stranded by a worker death) while
        -- the deployment rolls.
        RETURN QUERY
        WITH candidate AS MATERIALIZED (
          SELECT session.account_id AS candidate_account_id,
            session.workspace_id AS candidate_workspace_id,
            session.id AS candidate_session_id,
            session.status = 'recovering' AS projection_recovering,
            session.admission_block IS NOT NULL AS admission_blocked,
            attempt.quiesced_at IS NOT NULL AS quiesced,
            attempt.outcome = 'lease_lost_recoverable' AS worker_death,
            (
              (turn.metadata -> 'sandboxSetupOutcomeUnknown') @> jsonb_build_object(
                'version', 1, 'reason', 'sandbox_command_start_outcome_unknown')
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupOutcomeUnknown' -> 'turnId') = 'string'
              AND turn.metadata -> 'sandboxSetupOutcomeUnknown' ->> 'turnId' <> ''
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupOutcomeUnknown' -> 'attemptId') = 'string'
              AND turn.metadata -> 'sandboxSetupOutcomeUnknown' ->> 'attemptId' <> ''
            ) IS TRUE OR (
              (turn.metadata -> 'sandboxSetupRecoveryExhausted') @> jsonb_build_object(
                'version', 1, 'reason', 'sandbox_command_start_recovery_exhausted',
                'setupOutcome', 'not_started', 'providerRecoveryCount', 5)
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupRecoveryExhausted' -> 'turnId') = 'string'
              AND turn.metadata -> 'sandboxSetupRecoveryExhausted' ->> 'turnId' <> ''
              AND jsonb_typeof(turn.metadata -> 'sandboxSetupRecoveryExhausted' -> 'attemptId') = 'string'
              AND turn.metadata -> 'sandboxSetupRecoveryExhausted' ->> 'attemptId' <> ''
            ) IS TRUE AS setup_blocked
          FROM %1$I.sessions session
          JOIN %1$I.session_turns turn ON turn.workspace_id = session.workspace_id
            AND turn.session_id = session.id AND turn.id = session.active_turn_id
          JOIN LATERAL (
            SELECT latest.id, latest.state, latest.outcome, latest.quiesced_at,
              coalesce(latest.closed_at, latest.updated_at) AS closed_at
            FROM %1$I.session_turn_attempts latest
            WHERE latest.account_id = session.account_id AND latest.workspace_id = turn.workspace_id AND latest.session_id = turn.session_id
              AND latest.turn_id = turn.id
            ORDER BY latest.execution_generation DESC, latest.updated_at DESC, latest.id DESC LIMIT 1
          ) attempt ON true
          LEFT JOIN %1$I.session_workflow_wake_outbox wake ON wake.workspace_id = session.workspace_id AND wake.session_id = session.id
          LEFT JOIN LATERAL (
            SELECT session_latest.started_at
            FROM %1$I.session_turn_attempts session_latest
            WHERE session_latest.workspace_id = session.workspace_id
              AND session_latest.session_id = session.id
            ORDER BY session_latest.started_at DESC, session_latest.id DESC LIMIT 1
          ) latest ON true
          WHERE turn.status = 'recovering' AND turn.active_attempt_id IS NULL
            AND attempt.state = 'closed' AND attempt.outcome IN ('interrupted_recoverable', 'lease_lost_recoverable')
            AND (attempt.quiesced_at IS NULL AND session.status = 'recovering'
              OR attempt.quiesced_at IS NOT NULL AND session.status NOT IN ('failed', 'cancelled'))
            AND attempt.closed_at < now() - interval '2 minutes'
            -- Except a session this release's one-time settlement owns:
            -- stranded before the cutover and not directly paused, marked
            -- expired or not. Waking an unmarked one would make its wake newer
            -- than the cutover, so the settlement would never select it and
            -- the next wake would resume it; waking a marked one would stop
            -- the turn and then admit a weeks-old queued message. This
            -- release's reconciler wakes such a session only when that is
            -- safe.
            AND NOT (%3$s AND session.direct_control_state IS DISTINCT FROM 'paused')
            AND (EXISTS (
              SELECT 1 FROM %1$I.session_attempt_interruptions interruption
              WHERE interruption.workspace_id = session.workspace_id AND interruption.session_id = session.id
                AND interruption.attempt_id = attempt.id AND interruption.state IN ('settled', 'rejected_stale'))
              OR EXISTS (
                SELECT 1 FROM %1$I.session_events event WHERE event.workspace_id = session.workspace_id
                  AND event.session_id = session.id AND event.turn_id = turn.id
                  AND event.turn_attempt_id = attempt.id AND event.type = 'turn.recovery.requested'))
            AND (wake.session_id IS NULL OR (wake.wake_revision = wake.delivered_revision
              AND wake.updated_at < now() - interval '2 minutes'))
            AND (p_after_workspace_id IS NULL OR
              (session.workspace_id, session.id) > (p_after_workspace_id, p_after_session_id))
        )
        SELECT candidate.candidate_account_id, candidate.candidate_workspace_id,
          candidate.candidate_session_id
        FROM candidate
        CROSS JOIN LATERAL (
          -- Each quiesced candidate walks only its own ancestry through the
          -- primary key. The bound and cycle guard match the canonical
          -- effective-control algebra (packages/db/src/session-control.ts)
          -- and 0633's backlog.
          WITH RECURSIVE ancestry AS (
            SELECT path_row.workspace_id AS ancestry_workspace_id,
              path_row.parent_session_id AS ancestry_parent_id,
              path_row.direct_control_state AS ancestry_direct_state,
              path_row.direct_pause_revision AS ancestry_pause_revision,
              path_row.subtree_run_override_revision AS ancestry_override_revision,
              0::integer AS ancestry_depth,
              ARRAY[path_row.id]::pg_catalog.uuid[] AS ancestry_path,
              false AS ancestry_cycle
            FROM %1$I.sessions path_row
            WHERE (candidate.quiesced OR candidate.worker_death)
              AND path_row.workspace_id = candidate.candidate_workspace_id
              AND path_row.id = candidate.candidate_session_id
            UNION ALL
            SELECT parent.workspace_id, parent.parent_session_id,
              parent.direct_control_state, parent.direct_pause_revision,
              parent.subtree_run_override_revision, child.ancestry_depth + 1,
              child.ancestry_path || parent.id, parent.id = ANY(child.ancestry_path)
            FROM ancestry child
            JOIN %1$I.sessions parent ON parent.workspace_id = child.ancestry_workspace_id
              AND parent.id = child.ancestry_parent_id
            WHERE child.ancestry_parent_id IS NOT NULL AND NOT child.ancestry_cycle
              AND child.ancestry_depth < 10000
          )
          SELECT (
            -- A session pause is defeated only by a strictly newer override
            -- on a strictly deeper (descendant-side) path row.
            EXISTS (
              SELECT 1 FROM ancestry pause
              WHERE NOT pause.ancestry_cycle
                AND pause.ancestry_direct_state = 'paused'
                AND pause.ancestry_pause_revision IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1 FROM ancestry override_row
                  WHERE override_row.ancestry_depth < pause.ancestry_depth
                    AND override_row.ancestry_override_revision > pause.ancestry_pause_revision))
            -- A workspace pause is defeated by any newer override on the path.
            OR (candidate.quiesced OR candidate.worker_death) AND EXISTS (
              SELECT 1 FROM %1$I.workspace_inference_controls control_row
              WHERE control_row.workspace_id = candidate.candidate_workspace_id
                AND control_row.workspace_state = 'paused'
                AND NOT EXISTS (
                  SELECT 1 FROM ancestry override_row
                  WHERE control_row.workspace_pause_revision IS NOT NULL
                    AND override_row.ancestry_override_revision > control_row.workspace_pause_revision))
          ) AS effectively_paused
        ) control
        -- A worker death passes the same pause and blocker filters as a
        -- quiesced turn: its wake is useful only to park it under Pause or
        -- to admit it; a blocked one is woken by its blocker's clearing.
        WHERE (NOT candidate.quiesced AND NOT candidate.worker_death)
          OR (control.effectively_paused AND candidate.projection_recovering)
          OR (NOT control.effectively_paused AND NOT candidate.admission_blocked
            AND NOT candidate.setup_blocked)
        ORDER BY candidate.candidate_workspace_id, candidate.candidate_session_id LIMIT p_limit;
      END IF;
      IF claim_needed THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim WHERE claim.id = capability_id;
      END IF;
    END $body$;
      $create$, data_schema, cutover, stranded_sql, settlement_sql);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
