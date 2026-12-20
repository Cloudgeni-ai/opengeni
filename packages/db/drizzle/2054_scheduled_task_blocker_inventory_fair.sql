-- deployment-mode: rolling
-- Schedule blocker reviews reach every schedule that needs one.
--
-- list_scheduled_task_blocker_reviews hands the blocker review the schedules
-- whose newest run it has not judged yet, at most p_limit at a time, oldest
-- task.updated_at first. Two things let a few schedules hold every place:
--
--   1. The inventory took the newest run of any kind, but the review leaves
--      out runs that are not blockers (the chain limit leaving events out,
--      another automation of the same agent taking a delivery, an event only
--      the owner may see skipping a chat shared with the workspace) and
--      records the newest run it does judge. A schedule whose newest run is
--      one of those was therefore listed again at every pass, forever.
--   2. The order never moved: a schedule listed again kept its place, so
--      p_limit such schedules with older updated_at kept every other schedule
--      out, including one whose owner should be told it is blocked.
--
-- The inventory now leaves out the same runs the review does, and lists the
-- schedules reviewed longest ago first (never reviewed first, then by the
-- review's updated_at, which every review and notice delivery sets), so a
-- schedule listed again goes to the back and every listed schedule is
-- reached within a bounded number of passes.
--
-- Unchanged: the argument check, which schedules are listed otherwise, the
-- tenancy fence inventory around the read, and the returned columns.
-- CREATE OR REPLACE keeps the routine's OID, owner, grants and signature. Its
-- language, SECURITY DEFINER and search_path are restated exactly as it has
-- them on every install since 1866 (`{{schema}}` stands for this install's
-- data schema), so runtime posture is unchanged. The migration takes no table
-- lock and no advisory lock. Statements already running keep their plan;
-- later calls use the new body.
SET LOCAL lock_timeout = '5s';

DO $scheduled_task_blocker_inventory_fair$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.list_scheduled_task_blocker_reviews(p_limit integer) RETURNS TABLE(id uuid, workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    DECLARE inventory_id uuid;
    BEGIN
      IF p_limit < 1 OR p_limit > 100 THEN
        RAISE EXCEPTION 'Invalid schedule blocker inventory bound' USING ERRCODE = '22023';
      END IF;
      inventory_id := opengeni_private.open_session_tenancy_fence_inventory({{schema}}.session_tenancy_fence_target_schema());
      RETURN QUERY SELECT task.id, task.workspace_id
        FROM {{schema}}.scheduled_tasks task
        LEFT JOIN {{schema}}.scheduled_task_blocker_reviews review
          ON review.task_id = task.id AND review.workspace_id = task.workspace_id
        LEFT JOIN LATERAL (
          SELECT run.id, run.status FROM {{schema}}.scheduled_task_runs run
          WHERE run.workspace_id = task.workspace_id AND run.task_id = task.id
            AND run.account_id = task.account_id
            AND run.trigger_type IN ('scheduled', 'event') AND run.action_kind = 'agent_turn'
            AND (run.error IS NULL
              OR run.error NOT IN ('chain_limit', 'duplicate_agent_run', 'owner_only_event'))
          ORDER BY run.created_at DESC, run.id DESC LIMIT 1
        ) latest ON true
        WHERE review.notice_pending IS NOT NULL
          OR (task.deleted_at IS NOT NULL AND review.state IN ('notified', 'paused'))
          OR (task.deleted_at IS NULL AND review.state = 'paused' AND task.status = 'active')
          OR (task.deleted_at IS NULL AND review.state = 'notified' AND task.status <> 'active')
          OR (task.deleted_at IS NULL AND task.status = 'active'
            AND latest.status IN ('succeeded', 'failed', 'skipped')
            AND latest.id IS DISTINCT FROM review.reviewed_run_id
            AND (latest.status <> 'succeeded' OR review.state = 'notified'))
        ORDER BY review.updated_at NULLS FIRST, task.updated_at, task.id LIMIT p_limit;
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
    EXCEPTION WHEN OTHERS THEN
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
      RAISE;
    END
    $$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$scheduled_task_blocker_inventory_fair$;
