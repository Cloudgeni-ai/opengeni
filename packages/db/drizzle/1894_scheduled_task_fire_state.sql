-- deployment-mode: rolling
-- Where each clock schedule's firing stands (docs/scheduled-task-access.md,
-- "Missed and repeated fires"). Temporal starts every fire it missed within
-- its 24-hour catch-up window as soon as it can, and a calendar schedule's
-- local time matches twice on the night clocks go back. A fire now claims
-- this row before it runs: a fire that is older than one period runs as the
-- one catch-up run, and every other fire that was already due by then merges
-- into it; a second fire at the same local minute is the same fire.
--
-- One row per scheduled task:
-- last_fire_at             nominal time of the last fire that ran
-- last_fire_local_time     calendar schedules: that fire's local wall time,
--                          to the minute, in the schedule's time zone
-- caught_up_through        when that fire ran as a catch-up: when it ran
-- temporal_spec_synced_at  when the API last wrote the task's Temporal spec,
--                          whose spring-forward fires cover a few years ahead
-- Rows hold no content and grant no authority.
--
-- Rolling: a new FORCE-RLS table with a policy, which the previous release's
-- posture check tolerates. That release runs every fire and never reads it.
-- No backfill: a task without a row has its first fire run, as before, and its
-- Temporal spec is written again by the API after that fire.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE scheduled_task_fire_state (
  task_id uuid NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  last_fire_at timestamptz,
  last_fire_local_time text,
  caught_up_through timestamptz,
  temporal_spec_synced_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scheduled_task_fire_state_pkey PRIMARY KEY (task_id),
  CONSTRAINT scheduled_task_fire_state_local_time_chk CHECK (
    last_fire_local_time IS NULL OR char_length(last_fire_local_time) <= 32
  )
);
COMMENT ON TABLE scheduled_task_fire_state IS 'Per clock schedule: the last fire that ran, the catch-up it covers and when its Temporal spec was written.';

ALTER TABLE scheduled_task_fire_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_task_fire_state FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON scheduled_task_fire_state
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE scheduled_task_fire_state FROM PUBLIC;
DO $opengeni_scheduled_task_fire_state_grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app') THEN
    REVOKE ALL ON TABLE scheduled_task_fire_state FROM opengeni_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE scheduled_task_fire_state TO opengeni_app;
  END IF;
END
$opengeni_scheduled_task_fire_state_grants$;
