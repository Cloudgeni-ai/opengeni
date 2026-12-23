-- deployment-mode: rolling
-- One refresh of a connection's OAuth token at a time, without holding a
-- database connection while the provider answers.
--
-- A refresh used to take an advisory transaction lock and keep that
-- transaction open through the HTTP call. It now claims a lease on the row in
-- one short transaction, calls the provider outside any transaction, and
-- stores the answer only while the row still carries that owner and
-- generation (packages/db/src/connection-refresh-lease.ts).
--
-- refresh_lease_owner, _generation, _expires_at: the current claim, which its
--   holder keeps extending until it is done. The generation only grows.
--   Without an owner nobody is refreshing; an expiry still in the future is
--   then the pause after a failed attempt.
-- refresh_lease_failures: attempts that failed since the last stored answer.
--   The pause grows with it.
--
-- Rolling: the previous release never reads or writes these columns, and it
-- still takes the advisory lock. This release's claim takes the same lock (a
-- try, never a wait), so it never claims while the previous release is mid-call.
-- The other direction needs the database: after a claim commits, the previous
-- release would find the lock free and send the same refresh token. It takes
-- the lock, re-reads the connection in the same transaction and only then
-- calls the provider. The restrictive SELECT policy below hides a leased row
-- from exactly that read: from a transaction that holds this connection's
-- refresh lock and doesn't declare that it knows leases
-- (opengeni.connection_refresh_lease_v1). That one use then fails the way any
-- passing refresh failure does. Every other read, in either release, sees the
-- row as before.
--
-- pg_locks is read only for a row under a live lease. The schema owner passes:
-- definer routines, backfills and account deletion never refresh a token.
-- lifecycle_backfill_read_active() is what the lifecycle backfill requires in
-- every restrictive policy of a table it reads. It opens nothing here: only the
-- schema owner's own routines can make it true, and the owner already passes.
-- After a rollback, a lease nobody settled ends within 60 seconds.
--
-- documents.indexing_run_id: the newest indexing run of a document. Parsing
-- and embedding no longer hold a transaction either, so two runs of one
-- document can overlap, and only the newest may write its status. The previous
-- release ignores the column.
--
-- Nullable or constant-default columns: no rewrite, no backfill; existing rows
-- have no lease. ALTER TABLE and CREATE POLICY hold ACCESS EXCLUSIVE for an
-- instant; the runner bounds and retries the wait.
ALTER TABLE connections
  ADD COLUMN IF NOT EXISTS refresh_lease_owner uuid,
  ADD COLUMN IF NOT EXISTS refresh_lease_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refresh_lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS refresh_lease_failures integer NOT NULL DEFAULT 0;

ALTER TABLE documents ADD COLUMN IF NOT EXISTS indexing_run_id uuid;

COMMENT ON COLUMN documents.indexing_run_id IS
  'The newest indexing run, the only one that may write this document''s status; null before the first run.';

COMMENT ON COLUMN connections.refresh_lease_owner IS
  'The process call currently exchanging this connection''s refresh token (connection-refresh-lease.ts); null when nobody is.';

DO $migration$
DECLARE
  target constant regclass := 'connections'::regclass;
  relation_name text;
  owner_role name;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy existing
    WHERE existing.polrelid = target AND existing.polname = 'connections_refresh_lease'
  ) THEN
    RETURN;
  END IF;
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname),
         pg_catalog.pg_get_userbyid(relation.relowner)
    INTO STRICT relation_name, owner_role
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  EXECUTE pg_catalog.format($policy$
    CREATE POLICY connections_refresh_lease ON %s AS RESTRICTIVE FOR SELECT USING (
      refresh_lease_owner IS NULL
      OR refresh_lease_expires_at <= pg_catalog.clock_timestamp()
      OR pg_catalog.current_setting('opengeni.connection_refresh_lease_v1', true) = '1'
      OR CURRENT_USER = %L::name
      OR (SELECT opengeni_private.lifecycle_backfill_read_active())
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_locks held
        WHERE held.locktype = 'advisory'
          AND held.pid = pg_catalog.pg_backend_pid()
          AND held.objsubid = 1
          AND held.granted
          AND ((held.classid::bigint << 32) | held.objid::bigint)
            = pg_catalog.hashtextextended('connection-refresh:' || connections.id::text, 0)))
  $policy$, relation_name, owner_role);
  EXECUTE pg_catalog.format(
    'COMMENT ON POLICY connections_refresh_lease ON %s IS %L', relation_name,
    'A connection whose token is being refreshed under a lease is hidden from a transaction that holds its refresh lock without setting opengeni.connection_refresh_lease_v1, so a release that predates leases never sends the same refresh token.');
END
$migration$;
