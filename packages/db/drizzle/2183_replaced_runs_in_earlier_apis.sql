-- deployment-mode: rolling
-- A schedule keeps at most one run waiting for capacity: a newer occurrence
-- replaces the older one, which is recorded `skipped` with error
-- `scheduled_replaced_by_newer_run` (PR 9402). An API from before that
-- release doesn't know the error. Running beside newer workers, or after an
-- API rollback, it would
--
-- * count those runs toward "The last 3 scheduled runs failed or were
--   skipped" and tell the owner about a schedule that is fine, and
-- * take the replaced turn's end for the end of a Slack task and close the
--   thread, so the newer run's answer never reaches it.
--
-- Both rules hold here for every release's write. The current release already
-- leaves these runs out by itself, so the triggers don't change what it writes,
-- except that a thread whose chat became private stays open too.
-- The triggers are SECURITY INVOKER, read only what the writing statement
-- could read under its own row security, and never fail the write. JIT is off:
-- row security inflates the cost estimate, and compiling would take far longer
-- than the few index reads.

-- A review that would tell the owner about a streak stays clear when, without
-- the replaced runs, too few failed or skipped runs are left to tell them
-- about: three for a schedule that runs at least hourly and runs again, one
-- for any other (scheduledTaskBlockerCadence). The run counts as reviewed. A
-- review only becomes `notified` from `clear`, so no open notice is dropped.
-- BEFORE INSERT also covers INSERT ... ON CONFLICT DO UPDATE, the only way a
-- review is written: its EXCLUDED row carries what this trigger returns.
CREATE OR REPLACE FUNCTION opengeni_private.blocker_review_leaves_out_replaced_runs_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    SET jit TO 'off'
    AS $$
DECLARE
  v_replaced bigint;
  v_others bigint;
  v_threshold integer;
BEGIN
  SELECT count(*) FILTER (WHERE run.error = 'scheduled_replaced_by_newer_run'),
      count(*) FILTER (WHERE run.error IS DISTINCT FROM 'scheduled_replaced_by_newer_run')
    INTO v_replaced, v_others
  FROM scheduled_task_runs run
  JOIN scheduled_task_runs first_run
    ON first_run.id = NEW.blocked_run_id AND first_run.workspace_id = NEW.workspace_id
      AND first_run.task_id = NEW.task_id
  JOIN scheduled_task_runs last_run
    ON last_run.id = NEW.reviewed_run_id AND last_run.workspace_id = NEW.workspace_id
      AND last_run.task_id = NEW.task_id
  WHERE run.workspace_id = NEW.workspace_id AND run.task_id = NEW.task_id
    AND run.account_id = NEW.account_id
    AND run.trigger_type IN ('scheduled', 'event') AND run.action_kind = 'agent_turn'
    AND (run.error IS NULL
      OR run.error NOT IN ('chain_limit', 'duplicate_agent_run', 'owner_only_event'))
    AND (run.created_at, run.id) >= (first_run.created_at, first_run.id)
    AND (run.created_at, run.id) <= (last_run.created_at, last_run.id);
  IF v_replaced = 0 THEN
    RETURN NEW;
  END IF;
  SELECT CASE
      WHEN settings.once AND settings.completed_at IS NOT NULL THEN 1
      WHEN task.schedule ->> 'type' = 'interval'
        AND (task.schedule ->> 'everySeconds')::numeric <= 3600
        AND (task.schedule ->> 'endAt' IS NULL
          OR last_run.created_at + make_interval(secs => (task.schedule ->> 'everySeconds')::double precision)
            <= (task.schedule ->> 'endAt')::timestamptz)
      THEN 3
      ELSE 1 END
    INTO v_threshold
  FROM scheduled_tasks task
  JOIN scheduled_task_runs last_run
    ON last_run.id = NEW.reviewed_run_id AND last_run.workspace_id = task.workspace_id
  LEFT JOIN scheduled_task_event_settings settings
    ON settings.workspace_id = task.workspace_id AND settings.task_id = task.id
      AND settings.account_id = task.account_id
  WHERE task.workspace_id = NEW.workspace_id AND task.id = NEW.task_id;
  IF v_others < v_threshold THEN
    NEW.state := 'clear';
    NEW.reason := NULL;
    NEW.message := NULL;
    NEW.blocked_run_id := NULL;
    NEW.blocked_since := NULL;
    NEW.notice_session_id := NULL;
    NEW.notice_key := NULL;
    NEW.notice_pending := NULL;
    NEW.notice_payload := NULL;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'replaced runs not left out of blocker review %: %', NEW.task_id, SQLERRM;
  RETURN NEW;
END $$;

-- A Slack thread closed as `cancelled` stays open when the only turns that
-- ended since its last delivered event are replaced ones: the newer run
-- answers there. A failed delivery (a close with an error code), a turn that
-- failed, answered or was stopped otherwise still closes it.
CREATE OR REPLACE FUNCTION opengeni_private.slack_delivery_stays_open_for_newer_run_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    SET jit TO 'off'
    AS $$
DECLARE
  v_replaced bigint;
  v_others bigint;
BEGIN
  SELECT count(*) FILTER (WHERE ended.replaced), count(*) FILTER (WHERE NOT ended.replaced)
    INTO v_replaced, v_others
  FROM (
    SELECT done.type = 'turn.cancelled' AND EXISTS (
      SELECT 1 FROM session_turns turn
      JOIN scheduled_task_runs run
        ON run.workspace_id = turn.workspace_id AND run.id = turn.scheduled_task_run_id
      WHERE turn.workspace_id = done.workspace_id AND turn.id = done.turn_id
        AND run.status = 'skipped' AND run.error = 'scheduled_replaced_by_newer_run'
    ) AS replaced
    FROM session_events done
    WHERE done.workspace_id = NEW.workspace_id AND done.session_id = NEW.session_id
      AND done.sequence > OLD.last_delivered_session_event_sequence
      AND done.sequence <= NEW.last_delivered_session_event_sequence
      AND (done.type IN ('turn.failed', 'turn.cancelled')
        OR (done.type = 'turn.completed' AND coalesce(done.payload ->> 'output', '') ~ '\S'))
      AND (done.turn_association IS NULL OR done.turn_association = 'current')
      AND done.duplicate_of_event_id IS NULL
  ) ended;
  IF v_replaced > 0 AND v_others = 0 THEN
    NEW.terminal_delivery_state := 'open';
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'slack delivery % not kept open for a newer run: %', NEW.id, SQLERRM;
  RETURN NEW;
END $$;

DO $search_paths$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.blocker_review_leaves_out_replaced_runs_v1() SET search_path = pg_catalog, %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION opengeni_private.slack_delivery_stays_open_for_newer_run_v1() SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$search_paths$;
REVOKE ALL ON FUNCTION opengeni_private.blocker_review_leaves_out_replaced_runs_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.slack_delivery_stays_open_for_newer_run_v1() FROM PUBLIC;

SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS scheduled_task_blocker_reviews_leave_out_replaced_runs_v1 ON scheduled_task_blocker_reviews;
CREATE TRIGGER scheduled_task_blocker_reviews_leave_out_replaced_runs_v1
  BEFORE INSERT ON scheduled_task_blocker_reviews
  FOR EACH ROW
  WHEN (NEW.state = 'notified' AND NEW.reason IS DISTINCT FROM 'scheduled_previous_run_paused')
  EXECUTE FUNCTION opengeni_private.blocker_review_leaves_out_replaced_runs_v1();

-- BEFORE triggers fire in name order: a delivery that
-- slack_interactions_delivery_stays_open_for_wake_v1 (1532) kept open no
-- longer matches this one's WHEN.
DROP TRIGGER IF EXISTS slack_interactions_delivery_stays_open_newer_run_v1 ON slack_interactions;
CREATE TRIGGER slack_interactions_delivery_stays_open_newer_run_v1
  BEFORE UPDATE OF terminal_delivery_state ON slack_interactions
  FOR EACH ROW
  WHEN (OLD.terminal_delivery_state = 'open' AND NEW.terminal_delivery_state = 'cancelled'
    AND NEW.delivery_last_error_code IS NULL)
  EXECUTE FUNCTION opengeni_private.slack_delivery_stays_open_for_newer_run_v1();
