-- deployment-mode: rolling
-- When every sandbox host is full, a turn that could not get a sandbox parks
-- as recovering and waits here for its place in line instead of retrying on
-- its own schedule (sandbox-capacity-gate.ts). One row per sandbox backend
-- ('compute', 'e2b'): how far the line has been admitted and how fast it
-- moves on. A refusal pauses the line and halves its pace; while no turn is
-- refused the pace ramps up again, so parked turns return in the order they
-- were refused and never all at once. The sequence hands each newly parked
-- turn its place in line.
--
-- Deployment-wide state with no tenant data, like the GitHub webhook
-- reconciler's: FORCE RLS under an open policy.
--
-- A new table and sequence only: the previous release neither reads nor
-- writes them, and a turn it parks carries no place in line.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS sandbox_capacity_gates (
  backend text NOT NULL,
  admitted_through bigint NOT NULL,
  advance_from timestamptz NOT NULL,
  base_rate double precision NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sandbox_capacity_gates_pkey PRIMARY KEY (backend),
  CONSTRAINT sandbox_capacity_gates_backend_chk CHECK (char_length(backend) BETWEEN 1 AND 64),
  CONSTRAINT sandbox_capacity_gates_admitted_chk CHECK (admitted_through >= 0),
  CONSTRAINT sandbox_capacity_gates_rate_chk CHECK (base_rate > 0 AND base_rate <= 1000)
);
COMMENT ON TABLE sandbox_capacity_gates IS
  'Per sandbox backend: the line of turns parked because no sandbox host had room, admitted in order at a pace that pauses on each refusal and ramps up while none comes.';

CREATE SEQUENCE IF NOT EXISTS sandbox_capacity_wait_ticket_seq AS bigint CACHE 1;

ALTER TABLE sandbox_capacity_gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE sandbox_capacity_gates FORCE ROW LEVEL SECURITY;
CREATE POLICY sandbox_capacity_gates_access ON sandbox_capacity_gates
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE sandbox_capacity_gates FROM PUBLIC;
REVOKE ALL ON SEQUENCE sandbox_capacity_wait_ticket_seq FROM PUBLIC;
DO $sandbox_capacity_gates_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE sandbox_capacity_gates FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sandbox_capacity_gates TO %I', application_role);
    EXECUTE format('GRANT USAGE ON SEQUENCE sandbox_capacity_wait_ticket_seq TO %I', application_role);
  END LOOP;
END
$sandbox_capacity_gates_grants$;
