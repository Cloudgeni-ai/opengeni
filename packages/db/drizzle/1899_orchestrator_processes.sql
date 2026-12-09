-- deployment-mode: rolling
-- Processes that can run the Postgres orchestrator (docs/postgres-orchestrator.md
-- §3.1). Every API and worker process of this release upserts its row at
-- startup and every 30 s (every 5 s while a workspace move waits): whether its
-- Postgres engine runs and which waiting moves its last read of
-- orchestrator_workspace_engines contained. A move to Postgres becomes
-- effective only once every process seen in the last 90 s runs its engine and
-- has read the move.
-- A process deletes its row when it shuts down; rows unseen for a day are
-- deleted by the next registration.
--
--   process_id      random per process start
--   role            api, control or turn
--   release         OPENGENI_SERVER_VERSION, else the deployment revision
--   drain           OPENGENI_ORCHESTRATOR_DRAIN (false: never starts the engine)
--   engine_running  the Postgres engine runs in this process
--   list_read_at    database time of the last read of the workspace list
--   moves_seen      the moves to Postgres still waiting in that read, as
--                   '<workspace_id>@<requested_at in microseconds>' ('*' for a
--                   process with a Postgres primary, which routes every
--                   workspace to Postgres); a move is acknowledged by the
--                   processes whose moves_seen holds it, not by a clock
--   started_at      first registration; the oldest live control process with
--                   the engine reports the Temporal drain gauge
--
-- Content-free coordination state like orchestrator_cutover_marker, so its
-- policy admits every row to the runtime role. Only the primary key is indexed
-- and fillfactor leaves room, so the periodic upserts stay HOT. Rolling: a new
-- table the previous release never reads.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE orchestrator_processes (
  process_id text PRIMARY KEY,
  role text NOT NULL,
  release text NOT NULL,
  drain text NOT NULL,
  engine_running boolean NOT NULL,
  list_read_at timestamptz,
  moves_seen text[] NOT NULL DEFAULT '{}',
  seen_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz NOT NULL DEFAULT now()
) WITH (fillfactor = 50);
COMMENT ON TABLE orchestrator_processes IS
  'API and worker processes that can run the Postgres orchestrator: a workspace move to Postgres waits until every live one runs its engine and has read the move (docs/postgres-orchestrator.md §3.1).';

ALTER TABLE orchestrator_processes ENABLE ROW LEVEL SECURITY;
ALTER TABLE orchestrator_processes FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestrator_processes_coordination
  ON orchestrator_processes USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE orchestrator_processes FROM PUBLIC;
DO $orchestrator_processes_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE orchestrator_processes FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE orchestrator_processes TO %I',
      application_role);
  END LOOP;
END
$orchestrator_processes_grants$;
