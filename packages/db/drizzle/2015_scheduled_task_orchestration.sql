-- deployment-mode: rolling
-- User scheduled tasks on the Postgres orchestrator (docs/postgres-orchestrator.md
-- §2.4 and §3). With OPENGENI_ORCHESTRATOR=postgres a task's schedule is no
-- longer a Temporal Schedule: control workers tick due rows and start each
-- nominal fire as a job whose id is the workflow id Temporal gives that
-- action (`<temporal schedule id>-workflow-<UTC second>Z`).
--
-- scheduled_task_orchestration holds one row per task the orchestrator has
-- taken over (a task without a row is still owned by Temporal), readable and
-- writable only inside the task's workspace scope:
--   backend               temporal or postgres, the recorded owner; a
--                         handover flips it in one compare-and-set
--   temporal_schedule_id  the task's Temporal schedule id, the fire key prefix
--   applied_schedule, overlap_policy, paused
--                         the schedule as last applied by a sync, like a
--                         Temporal Schedule's spec, policy and state; the
--                         tick reads this copy, never the live task row
--   applied_clock_revision
--                         the task's clock revision (migration 2009) read
--                         with that schedule; its fires carry it, so a fire
--                         of the applied schedule after a timing edit
--                         committed is obsolete, as a fire of a Temporal
--                         spec written before the edit is
--   processed_through, spec_updated_at, buffered_fire_at, remaining_actions
--                         the Temporal scheduler's LastProcessedTime,
--                         UpdateTime, BUFFER_ONE entry and remaining actions
--   running_fire_key      the last started fire, for the overlap policies
--   handover              an unfinished handover's resumable state
-- It is a side table rather than columns on scheduled_tasks: that table has
-- many BEFORE UPDATE triggers and change notifications, and the tick writes
-- its row on every fire.
--
-- scheduled_task_orchestration_claims holds, for each of those rows, only
-- what a tick or the handover sweep needs to find work across workspaces:
-- the task, account and workspace ids, the owner, when the tick next looks at
-- the task (next_fire_at), a tick's short claim (claim_until) and whether a
-- handover is unfinished. Every write to a task's orchestration row writes
-- its claims row in the same transaction. Like the 1886 coordination tables
-- (and the Teams claim tables), it is content-free coordination state that
-- control workers read for every tenant by design, so its policy admits
-- every row to the runtime role; the schedule itself and the task stay
-- behind workspace RLS, which the tick enters per claimed task. No SECURITY
-- DEFINER routine is involved: a release that does not know a definer
-- rejects the runtime's EXECUTE on it, and provisioning grants EXECUTE on
-- every private function, so a definer here would break both a rolling
-- deploy beside the previous release and a rollback to it.
--
-- Rolling: new tables only, which the previous release's readiness tolerates
-- (FORCE RLS with a policy, not owned by the runtime) and never reads; with
-- the default OPENGENI_ORCHESTRATOR=temporal no binary reads or writes them.
-- The foreign key to scheduled_tasks is added last, on its own: it takes a
-- SHARE ROW EXCLUSIVE lock on scheduled_tasks, which blocks that table's
-- writers until this transaction commits, so it is taken only right before
-- the commit, waits at most 200 ms per attempt (a busy table is retried after
-- a short random pause) and is added NOT VALID, then validated (the table is
-- new and empty, so neither scans anything).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE scheduled_task_orchestration (
  task_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  backend text NOT NULL CHECK (backend IN ('temporal', 'postgres')),
  temporal_schedule_id text NOT NULL CHECK (length(temporal_schedule_id) BETWEEN 1 AND 512),
  applied_schedule jsonb NOT NULL CHECK (jsonb_typeof(applied_schedule) = 'object'),
  overlap_policy text NOT NULL CHECK (overlap_policy IN ('skip', 'buffer_one', 'allow_all')),
  paused boolean NOT NULL DEFAULT false,
  applied_clock_revision integer NOT NULL DEFAULT 0 CHECK (applied_clock_revision >= 0),
  processed_through timestamptz NOT NULL,
  spec_updated_at timestamptz NOT NULL,
  buffered_fire_at timestamptz,
  running_fire_key text CHECK (length(running_fire_key) BETWEEN 1 AND 600),
  remaining_actions integer CHECK (remaining_actions >= 0),
  handover jsonb CHECK (handover IS NULL OR jsonb_typeof(handover) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE scheduled_task_orchestration IS
  'Postgres orchestrator state of a scheduled task: owning backend, the applied schedule and the Temporal-scheduler bookkeeping its tick advances (docs/postgres-orchestrator.md §2.4).';

CREATE TABLE scheduled_task_orchestration_claims (
  task_id uuid PRIMARY KEY
    REFERENCES scheduled_task_orchestration(task_id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  backend text NOT NULL CHECK (backend IN ('temporal', 'postgres')),
  next_fire_at timestamptz,
  claim_until timestamptz,
  handover_pending boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05
);
-- The tick's claim: due rows the Postgres orchestrator owns.
CREATE INDEX scheduled_task_orchestration_claims_due_idx
  ON scheduled_task_orchestration_claims (next_fire_at, task_id)
  WHERE backend = 'postgres' AND next_fire_at IS NOT NULL;
COMMENT ON TABLE scheduled_task_orchestration_claims IS
  'Content-free claim and owner state of a scheduled_task_orchestration row, read across workspaces by the Postgres orchestrator''s tick and handover sweep (docs/postgres-orchestrator.md §2.4).';

ALTER TABLE scheduled_task_orchestration ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_task_orchestration FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON scheduled_task_orchestration
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
ALTER TABLE scheduled_task_orchestration_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_task_orchestration_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY scheduled_task_orchestration_claims_coordination
  ON scheduled_task_orchestration_claims USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE scheduled_task_orchestration FROM PUBLIC;
REVOKE ALL ON TABLE scheduled_task_orchestration_claims FROM PUBLIC;
DO $scheduled_task_orchestration_grants$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    -- Older databases can still have default grants for newly created tables.
    EXECUTE format('REVOKE ALL ON TABLE scheduled_task_orchestration FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE scheduled_task_orchestration TO %I',
      application_role);
    EXECUTE format('REVOKE ALL ON TABLE scheduled_task_orchestration_claims FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE scheduled_task_orchestration_claims TO %I',
      application_role);
  END LOOP;
END
$scheduled_task_orchestration_grants$;

-- Last (see the header): a deleted task takes its orchestration row along.
DO $scheduled_task_orchestration_task_fk$
DECLARE attempt integer;
BEGIN
  FOR attempt IN 1..25 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '200ms', true);
      ALTER TABLE scheduled_task_orchestration
        ADD CONSTRAINT scheduled_task_orchestration_task_fk FOREIGN KEY (task_id)
        REFERENCES scheduled_tasks(id) ON DELETE CASCADE NOT VALID;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 25 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$scheduled_task_orchestration_task_fk$;
ALTER TABLE scheduled_task_orchestration
  VALIDATE CONSTRAINT scheduled_task_orchestration_task_fk;
