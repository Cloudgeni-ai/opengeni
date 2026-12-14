-- deployment-mode: rolling
-- Per-workspace engine selection for the Postgres orchestrator
-- (docs/postgres-orchestrator.md §3.1). With the default
-- OPENGENI_ORCHESTRATOR=temporal, a workspace listed here with engine
-- 'postgres' runs its sessions, turns, jobs and user schedules on the Postgres
-- engine, next to Temporal in the same processes; every other workspace and
-- all deployment-wide work stays on Temporal. Operators change it with
-- scripts/operator/orchestrator-workspace-engine.ts, never through the API.
--
--   engine        the engine new work of the workspace goes to
--   state         moving until nothing of the workspace is left on the other
--                 engine, then settled; a settled 'temporal' row is deleted
--                 after a grace period, so an empty table means no workspace
--                 needs the Postgres engine
--   effective_at  when routing starts using `engine`: a move to Postgres
--                 waits until every Temporal-only process has seen the row
--                 and started its Postgres engine (peek fence and routing)
--
-- Like orchestrator_cutover_marker it is content-free, deployment-wide
-- coordination state that every process reads, so its policy admits every
-- row to the runtime role. The runtime only makes moves effective and settles
-- them (UPDATE of state, effective_at, settled_at and updated_at) and forgets
-- them (DELETE); starting one (INSERT, or changing engine or requested_at) is
-- the operator's, on the maintenance connection. Rolling: a new table that the previous release never reads, and
-- with an empty table no binary does anything new.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE orchestrator_workspace_engines (
  workspace_id uuid PRIMARY KEY,
  engine text NOT NULL CHECK (engine IN ('temporal', 'postgres')),
  state text NOT NULL CHECK (state IN ('moving', 'settled')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  effective_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE orchestrator_workspace_engines IS
  'Workspaces whose sessions, jobs and schedules run on the Postgres orchestrator while the deployment default is Temporal, and moves between the engines (docs/postgres-orchestrator.md §3.1).';

ALTER TABLE orchestrator_workspace_engines ENABLE ROW LEVEL SECURITY;
ALTER TABLE orchestrator_workspace_engines FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestrator_workspace_engines_coordination
  ON orchestrator_workspace_engines USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE orchestrator_workspace_engines FROM PUBLIC;
DO $orchestrator_workspace_engines_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE orchestrator_workspace_engines FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, DELETE ON TABLE orchestrator_workspace_engines TO %I',
      application_role);
    EXECUTE format(
      'GRANT UPDATE (state, effective_at, settled_at, updated_at) ON TABLE orchestrator_workspace_engines TO %I',
      application_role);
  END LOOP;
END
$orchestrator_workspace_engines_grants$;
