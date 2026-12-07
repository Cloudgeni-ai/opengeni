-- deployment-mode: rolling
-- Postgres-native orchestrator: session loop leases, turn dispatch and the
-- cutover marker (docs/postgres-orchestrator.md §2.1, §2.2, §3).
--
-- orchestrator_sessions holds one row per session the Postgres engine has
-- coordinated or routed: which engine owns the session (backend), a fencing
-- epoch bumped by every claim and ownership flip, the control worker's lease,
-- the wake counters Temporal signals used to carry (wake, interruption,
-- approval, capacity, quiescence proof), quiescence proofs not yet
-- persisted, the durable timer (next_wake_at) and a recorded hold. Signals
-- bump a counter and make the row due; a loop reads its counters from here,
-- so a lost NOTIFY delays but never loses a wake.
--
-- orchestrator_turn_dispatches holds one row per runAgentTurn call (id = the
-- activity id, unique attempt id): queued, running, then completed, failed,
-- cancelled or lost, with the turn worker's lease, heartbeat details, a
-- cancellation request and whether the session loop processed the outcome.
--
-- orchestrator_cutover_marker records that the Postgres engine ran on this
-- database, so a Temporal-primary process keeps draining what it owns, and
-- when a process running the Temporal engine next to it was last seen (the
-- drain phase), so Postgres-only processes know when no Temporal turn can
-- still be running.
--
-- Rows are content-free coordination state: identifiers, counters, leases,
-- the turn input (ids and the trigger) and its result or failure, the same
-- data Temporal keeps in its own store today. Control and turn workers act
-- for every tenant by design (they claim due rows across accounts), so the
-- policies admit every row to the runtime role, like the Teams claim tables;
-- tenant data stays behind the RLS-scoped activities those workers call. A
-- row grants no authority: every attempt, claim and receipt is still fenced
-- by the session tables.
--
-- Hot rows are updated on every lease renewal and signal, so the tables keep
-- free space for HOT updates (lease renewal touches no indexed column) and
-- vacuum early.
--
-- Rolling: new tables only, which the previous release's posture check
-- tolerates and never reads. With the default OPENGENI_ORCHESTRATOR=temporal
-- no binary reads or writes them.
SET LOCAL lock_timeout = '5s';

CREATE TABLE orchestrator_sessions (
  session_id uuid PRIMARY KEY,
  -- Unknown to a Temporal run's peek fence (its input carries only the
  -- workspace and session); required before the Postgres engine owns the row.
  account_id uuid,
  workspace_id uuid NOT NULL,
  workflow_id text NOT NULL CHECK (octet_length(workflow_id) BETWEEN 1 AND 512),
  task_queue text NOT NULL CHECK (octet_length(task_queue) BETWEEN 1 AND 255),
  backend text NOT NULL CHECK (backend IN ('temporal', 'postgres')),
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  run_id text CHECK (run_id IS NULL OR octet_length(run_id) BETWEEN 1 AND 255),
  lease_owner text CHECK (lease_owner IS NULL OR octet_length(lease_owner) BETWEEN 1 AND 255),
  lease_expires_at timestamptz,
  wake_seq bigint NOT NULL DEFAULT 0,
  interruption_seq bigint NOT NULL DEFAULT 0,
  approval_seq bigint NOT NULL DEFAULT 0,
  capacity_seq bigint NOT NULL DEFAULT 0,
  proof_seq bigint NOT NULL DEFAULT 0,
  pending_quiescence_proofs jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(pending_quiescence_proofs) = 'array'),
  next_wake_at timestamptz,
  hold_until timestamptz,
  handover_requested_at timestamptz,
  temporal_seen_at timestamptz,
  last_signal_at timestamptz,
  -- Bumped when one of the session's turns settles (completed, failed,
  -- cancelled, lost). A loop that parks while its turn runs compares it, so a
  -- turn that settles during the park cannot leave the session asleep.
  dispatch_settled_seq bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orchestrator_sessions_lease_shape CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CONSTRAINT orchestrator_sessions_postgres_account CHECK (backend = 'temporal' OR account_id IS NOT NULL)
) WITH (
  fillfactor = 70,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.05
);
COMMENT ON TABLE orchestrator_sessions IS 'Postgres orchestrator: session owner engine, loop lease and epoch, wake counters and durable timer (docs/postgres-orchestrator.md).';
-- Claim path: due rows of one control queue owned by the Postgres engine
-- with no lease. A claimed row keeps next_wake_at (so its loop can be taken
-- over), so without the lease predicate every claim would step over every
-- live loop of the queue. Claim and release change lease_owner (one index
-- entry each); lease renewal and dispatch never do, so renewals stay HOT.
CREATE INDEX orchestrator_sessions_due_idx ON orchestrator_sessions (task_queue, next_wake_at)
  WHERE backend = 'postgres' AND next_wake_at IS NOT NULL AND lease_owner IS NULL;
-- Takeover path: leased rows of one queue, read on the claim poll (at most
-- once per sweep interval) for leases a crashed control worker left behind.
-- Keyed on the queue only (the expiry is checked on the row), so renewals
-- stay HOT.
CREATE INDEX orchestrator_sessions_leased_idx ON orchestrator_sessions (task_queue)
  WHERE backend = 'postgres' AND lease_owner IS NOT NULL;
-- Cutover: sessions whose owner was asked to hand over.
CREATE INDEX orchestrator_sessions_handover_idx ON orchestrator_sessions (handover_requested_at)
  WHERE handover_requested_at IS NOT NULL;
-- Retention: idle rows (no lease, no timer), oldest first, checked against
-- the sessions table and removed once their session is gone. Keyed by
-- (updated_at, session_id), the order the retention pass pages in, so a page
-- seeks to its cursor even where many rows share one updated_at.
CREATE INDEX orchestrator_sessions_idle_idx ON orchestrator_sessions (updated_at, session_id)
  WHERE lease_owner IS NULL AND next_wake_at IS NULL;
-- Rollback and drain check: Temporal-owned rows still owed a Temporal start
-- (few, and only after a rollback flip), read by the migration sweep of
-- processes that run the Temporal engine and by the drain-check gauge.
CREATE INDEX orchestrator_sessions_temporal_owed_idx ON orchestrator_sessions (task_queue, next_wake_at)
  WHERE backend = 'temporal' AND next_wake_at IS NOT NULL;
-- Cutover: the migration sweep finds a running Temporal workflow's row by its id.
CREATE INDEX orchestrator_sessions_workflow_idx ON orchestrator_sessions (workflow_id);

CREATE TABLE orchestrator_turn_dispatches (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL,
  session_id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  workflow_id text NOT NULL CHECK (octet_length(workflow_id) BETWEEN 1 AND 512),
  workflow_run_id text NOT NULL CHECK (octet_length(workflow_run_id) BETWEEN 1 AND 255),
  coordinator_epoch bigint NOT NULL,
  task_queue text NOT NULL CHECK (octet_length(task_queue) BETWEEN 1 AND 255),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'lost')),
  input jsonb NOT NULL,
  result jsonb,
  failure jsonb,
  worker_lease_owner text CHECK (worker_lease_owner IS NULL OR octet_length(worker_lease_owner) BETWEEN 1 AND 255),
  worker_lease_expires_at timestamptz,
  heartbeat_details jsonb,
  heartbeat_at timestamptz,
  cancel_requested_at timestamptz,
  outcome_processed_at timestamptz,
  queued_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orchestrator_turn_dispatches_attempt_uq UNIQUE (attempt_id),
  CONSTRAINT orchestrator_turn_dispatches_terminal_shape CHECK (
    (state IN ('queued', 'running')) = (finished_at IS NULL)
  )
) WITH (
  fillfactor = 70,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.05
);
COMMENT ON TABLE orchestrator_turn_dispatches IS 'Postgres orchestrator: one row per runAgentTurn call, its turn-worker lease, cancellation and outcome (docs/postgres-orchestrator.md).';
-- Pickup and backlog: queued turns of one turn queue, oldest first.
CREATE INDEX orchestrator_turn_dispatches_queued_idx ON orchestrator_turn_dispatches (task_queue, queued_at)
  WHERE state = 'queued';
-- Running turns by worker: lease renewal and completion find their rows by
-- owner and id, and the sweeper reads them all (the lease expiry is checked
-- on the row, so renewals stay HOT). Keyed rather than bare, so a generic
-- plan that picks this index for a completion does not filter every running
-- turn.
CREATE INDEX orchestrator_turn_dispatches_running_idx ON orchestrator_turn_dispatches (worker_lease_owner, id)
  WHERE state = 'running';
-- Re-attach: a session's dispatch whose outcome no loop has processed yet,
-- or that still runs after its loop stopped observing it (TRY_CANCEL). The
-- predicate matches the router's and the rollback flip's "open dispatch"
-- check, which otherwise scans the whole table per call.
CREATE INDEX orchestrator_turn_dispatches_unprocessed_idx ON orchestrator_turn_dispatches (session_id, queued_at)
  WHERE outcome_processed_at IS NULL OR state IN ('queued', 'running');
-- Retention: processed dispatches are removed after a while.
CREATE INDEX orchestrator_turn_dispatches_processed_idx ON orchestrator_turn_dispatches (outcome_processed_at)
  WHERE outcome_processed_at IS NOT NULL;
-- Compaction: processed dispatches that still carry their input and result
-- (a compacted row leaves this index, so the sweep never re-reads it).
CREATE INDEX orchestrator_turn_dispatches_compact_idx ON orchestrator_turn_dispatches (outcome_processed_at)
  WHERE outcome_processed_at IS NOT NULL AND input <> 'null'::jsonb;

CREATE TABLE orchestrator_cutover_marker (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  first_postgres_start_at timestamptz NOT NULL DEFAULT now(),
  last_postgres_start_at timestamptz NOT NULL DEFAULT now(),
  -- Refreshed by processes that run both engines; null until one ran.
  temporal_engine_seen_at timestamptz,
  -- Refreshed by running session coordinators, so the API can tell whether
  -- any coordinator is alive while Postgres-owned sessions are due.
  coordinator_seen_at timestamptz
);
COMMENT ON TABLE orchestrator_cutover_marker IS 'Set once the Postgres orchestrator ran on this database, so Temporal-primary processes keep draining it (OPENGENI_ORCHESTRATOR_DRAIN=auto).';

ALTER TABLE orchestrator_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE orchestrator_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE orchestrator_turn_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE orchestrator_turn_dispatches FORCE ROW LEVEL SECURITY;
ALTER TABLE orchestrator_cutover_marker ENABLE ROW LEVEL SECURITY;
ALTER TABLE orchestrator_cutover_marker FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestrator_sessions_coordination ON orchestrator_sessions USING (true) WITH CHECK (true);
CREATE POLICY orchestrator_turn_dispatches_coordination ON orchestrator_turn_dispatches USING (true) WITH CHECK (true);
CREATE POLICY orchestrator_cutover_marker_coordination ON orchestrator_cutover_marker USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE orchestrator_sessions FROM PUBLIC;
REVOKE ALL ON TABLE orchestrator_turn_dispatches FROM PUBLIC;
REVOKE ALL ON TABLE orchestrator_cutover_marker FROM PUBLIC;

DO $orchestrator_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE orchestrator_sessions FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE orchestrator_sessions TO %I', application_role);
    EXECUTE format('REVOKE ALL ON TABLE orchestrator_turn_dispatches FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE orchestrator_turn_dispatches TO %I', application_role);
    EXECUTE format('REVOKE ALL ON TABLE orchestrator_cutover_marker FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE orchestrator_cutover_marker TO %I', application_role);
  END LOOP;
END
$orchestrator_grants$;
