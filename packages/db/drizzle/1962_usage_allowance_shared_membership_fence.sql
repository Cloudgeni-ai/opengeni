-- deployment-mode: rolling
-- A usage-allowance mutation (set, clear, member rule, grant) took the
-- organization's `organization-membership:<account>` advisory key
-- exclusively. It only reads under that key: the actor's administrator
-- status and live membership. Its writes are all keyed by one workspace and
-- are already serialized by that workspace's `usage-allowance:<workspace>`
-- key, which every mutation, read and ledger counter takes exclusively.
--
-- Holding the organization key exclusively made every allowance mutation
-- wait for every reader of the organization's membership, and, because
-- Postgres grants a lock queue in order, made every later shared reader
-- (request authentication, session creation, turn admission) wait behind the
-- queued mutation. A burst of allowance updates across an organization's
-- workspaces therefore stalled all of that organization's session work.
--
-- Mutations now hold the key shared, like every other membership reader.
-- Membership and administrator changes still take it exclusively, so a
-- mutation still authorizes against a membership no writer can change until
-- it commits. Mutations of different workspaces now run side by side, and
-- mutations of one workspace still queue on its usage-allowance key.
--
-- Rolling: the previous binary takes the key exclusively before calling this
-- function, and a transaction's own exclusive hold admits its shared request,
-- so it behaves as before. The new binary takes the key shared before
-- calling, so this function must hold it shared too (a shared hold must never
-- be upgraded); this migration runs before the new binary serves.
-- CREATE OR REPLACE keeps the owner and EXECUTE grants; only the anchored
-- lock statement changes, and the anchor must appear exactly once.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $install$
DECLARE
  anchor constant text :=
    'PERFORM pg_advisory_xact_lock(hashtextextended(''organization-membership:''||a::text,0));';
  definition text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(
    pg_catalog.to_regprocedure(pg_catalog.format('%I.usage_allowance_command(jsonb)',
      current_schema())));
  IF definition IS NULL
    OR length(definition) - length(replace(definition, anchor, '')) <> length(anchor)
    OR strpos(definition, 'PERFORM pg_advisory_xact_lock(hashtextextended(''usage-allowance:'' || w::text, 0));') = 0
  THEN
    RAISE EXCEPTION 'unexpected usage_allowance_command definition' USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(definition, anchor,
    'PERFORM pg_advisory_xact_lock_shared(hashtextextended(''organization-membership:''||a::text,0));');
END
$install$;
