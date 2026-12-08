-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=500 lock-timeout=5s statement-timeout=120s
-- online-safety-exception: unbatched-data: each transaction fills at most 500 runs selected by LIMIT through 1925's partial index, committing before the next batch; it locks only those rows.
-- Fills sessions.scheduled_task_id (1924) for the runs the scheduler started
-- before the trigger existed, 500 per transaction, while writers continue.
-- Candidates come from 1925's partial index; the statement selects exactly
-- the rows 1924's trigger derives a value for (the update names the column,
-- so the trigger runs and sets the same value), and the loop ends when none
-- remain. Each batch first takes the shared workspace tenancy fence of every
-- workspace it touches, in workspace order and before any row lock, as every
-- session writer does. 1924's copy trigger fills each run's event cursor in
-- the same transaction, after its session row lock, the event writers' order;
-- that fenced owner write opens the cursor policy's capability. The fill
-- changes no column the activity stamp or list notifications watch, so no
-- chat moves in any list.
--
-- sessions is FORCE RLS: migrate.ts runs this file with
-- opengeni.sessions_scheduled_task_id_backfill = 1 in each batch
-- transaction, the owner-only policy 1924 creates; the statement sets the
-- same transaction-local value again where the RLS backfill guard reads it.
WITH capability AS MATERIALIZED (
  SELECT pg_catalog.set_config('opengeni.sessions_scheduled_task_id_backfill', '1', true) AS active
), target AS MATERIALIZED (
  SELECT run.id, run.workspace_id
  FROM capability, sessions run
  WHERE capability.active = '1'
    AND run.scheduled_task_id IS NULL
    AND run.created_by_kind = 'service'
    AND run.created_by_subject_id = 'scheduler'
    AND (run.metadata ->> 'scheduledTaskId') IS NOT NULL
    AND jsonb_typeof(run.metadata -> 'scheduledTaskId') = 'string'
    AND run.metadata ->> 'scheduledTaskId' <> ''
    AND run.created_by_context ->> 'scheduledTaskId' = run.metadata ->> 'scheduledTaskId'
  ORDER BY run.id
  LIMIT 500
), fenced AS MATERIALIZED (
  SELECT count(pg_advisory_xact_lock_shared(
    hashtextextended('session-tenancy:' || fence.workspace_id::text, 0))) AS workspaces
  FROM (SELECT DISTINCT target.workspace_id FROM target ORDER BY target.workspace_id) fence
), filled AS (
  UPDATE sessions
  SET scheduled_task_id = sessions.metadata ->> 'scheduledTaskId'
  FROM target, fenced
  WHERE sessions.id = target.id
    AND sessions.workspace_id = target.workspace_id
    AND fenced.workspaces >= 0
  RETURNING sessions.id
)
SELECT id FROM filled
