-- deployment-mode: rolling
-- The automations that exist right now, deployment-wide, for the control
-- worker's opengeni_automations{trigger_kind,status} gauge. Counts only,
-- nothing that names an organization, workspace, task or person.
--
-- opengeni_private.summarize_automation_inventory_v1() returns one row for
-- every trigger kind and status, always all eight, so an emptied class reads
-- 0 instead of disappearing:
--   * trigger_kind: `event` when the automation has event trigger settings,
--     otherwise its schedule type: `once`, `manual`, or `clock` (interval and
--     calendar schedules). These are the kinds the run counter
--     (opengeni_automation_runs_total) uses for a run's trigger, where
--     `manual`, `retry` and `repair` also name how one run started.
--   * status: the automation's own `active` or `paused`. Deleted automations
--     (deleted_at) are not counted.
--
-- scheduled_tasks and scheduled_task_event_settings are row-secured even for
-- their owner, so the summary reads inside the transaction's session
-- inventory window, through the existing exhausted_schedule_inventory_read
-- owner policy both tables already have (as 1485 does for turns).
--
-- Runtime EXECUTE is withheld for one release
-- (DEFERRED_RUNTIME_PRIVATE_ROUTINES): the previous release does not know this
-- definer and would refuse a runtime grant on it. Until a later migration
-- grants it, the control worker finds it unavailable and does not export the
-- gauge.
--
-- Rolling: a new definer nobody can call yet; the previous release never
-- reads it.
SET LOCAL lock_timeout = '5s';

DO $automation_inventory$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.summarize_automation_inventory_v1()
    RETURNS TABLE (
      trigger_kind text,
      status text,
      count bigint
    )
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    #variable_conflict use_column
    DECLARE inventory_id uuid;
    BEGIN
      inventory_id := opengeni_private.open_session_tenancy_fence_inventory(
        %1$I.session_tenancy_fence_target_schema());
      RETURN QUERY
      WITH kinds(trigger_kind) AS (
        VALUES ('clock'::text), ('event'::text), ('manual'::text), ('once'::text)
      ), statuses(status) AS (
        VALUES ('active'::text), ('paused'::text)
      ), classified AS (
        SELECT
          CASE
            WHEN EXISTS (
              SELECT 1 FROM scheduled_task_event_settings event
              WHERE event.workspace_id = task.workspace_id AND event.task_id = task.id
            ) THEN 'event'
            WHEN task.schedule->>'type' IN ('once', 'manual') THEN task.schedule->>'type'
            ELSE 'clock'
          END AS trigger_kind,
          task.status
        FROM scheduled_tasks task
        WHERE task.deleted_at IS NULL
      )
      SELECT kinds.trigger_kind, statuses.status, count(classified.status)::bigint
      FROM kinds
      CROSS JOIN statuses
      LEFT JOIN classified
        ON classified.trigger_kind = kinds.trigger_kind AND classified.status = statuses.status
      GROUP BY kinds.trigger_kind, statuses.status
      ORDER BY kinds.trigger_kind, statuses.status;
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
    EXCEPTION WHEN OTHERS THEN
      PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
      RAISE;
    END
    $body$
  $definition$, data_schema);
END
$automation_inventory$;

REVOKE ALL ON FUNCTION opengeni_private.summarize_automation_inventory_v1() FROM PUBLIC;
