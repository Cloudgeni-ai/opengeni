-- deployment-mode: rolling
-- Parked turns are released in order and at a pace instead of all at once
-- (capacity-release-line.ts). One row per line: 'sandbox:<backend>' for turns
-- that could not get a sandbox because every host was full, and
-- 'subscription:<provider>:<account>' for turns parked on a subscription pool
-- whose capacity came back. Each waiting turn takes the next ticket
-- (issued_through); the line has admitted admitted_through tickets by
-- advance_from and moves on from there at base_rate per second, speeding up
-- once a probe window passes with nothing refused. A refusal pauses the line
-- and halves its pace. Every change of pace is a compare-and-set on revision.
--
-- Deployment-wide state with no tenant data beyond an organization id in a
-- subscription line's name, like the GitHub webhook reconciler's: FORCE RLS
-- under an open policy.
--
-- A new table only: the previous release neither reads nor writes it, and a
-- turn it parks carries no ticket.
CREATE TABLE IF NOT EXISTS capacity_release_lines (
  line text NOT NULL,
  issued_through bigint NOT NULL,
  admitted_through bigint NOT NULL,
  advance_from timestamptz NOT NULL,
  base_rate double precision NOT NULL,
  revision bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT capacity_release_lines_pkey PRIMARY KEY (line),
  CONSTRAINT capacity_release_lines_line_chk CHECK (char_length(line) BETWEEN 3 AND 160),
  CONSTRAINT capacity_release_lines_tickets_chk CHECK (
    issued_through >= 0 AND admitted_through >= 0 AND revision >= 0
  ),
  CONSTRAINT capacity_release_lines_rate_chk CHECK (base_rate > 0 AND base_rate <= 1000)
);
COMMENT ON TABLE capacity_release_lines IS
  'Lines that release parked turns in ticket order at a pace that pauses on each refusal and speeds up while none comes.';

ALTER TABLE capacity_release_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE capacity_release_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY capacity_release_lines_access ON capacity_release_lines
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE capacity_release_lines FROM PUBLIC;
DO $capacity_release_lines_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE capacity_release_lines FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE capacity_release_lines TO %I', application_role);
  END LOOP;
END
$capacity_release_lines_grants$;
