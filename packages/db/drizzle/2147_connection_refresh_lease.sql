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
-- refresh_lease_owner, _generation, _expires_at: the current claim. The
--   generation only grows. A null owner means nobody is refreshing.
-- refresh_lease_credential_digest: md5 of the stored ciphertext the claim
--   covers, so a lease never speaks for a credential saved after it.
-- refresh_token_reused: whether the last refresh returned the same refresh
--   token. Such a provider doesn't rotate it, so a refresh interrupted by a
--   dead process may safely be sent again.
--
-- Rolling: the previous release never reads or writes these columns, and it
-- still takes the advisory lock. This release's claim takes the same lock (a
-- try, never a wait), so it never claims while the previous release is mid-call.
-- The other direction needs the database: after a claim commits, the previous
-- release would find the lock free and send the same refresh token. The
-- restrictive SELECT policy below hides a row under a live lease from every
-- transaction that does not declare it knows leases
-- (opengeni.connection_refresh_lease_v1, set transaction-locally by the RLS
-- scope statement of every release from this one on). The previous release
-- re-reads the connection after taking its lock and before calling the
-- provider, finds nothing, and fails that one use the way any passing refresh
-- failure does. A lease lasts as long as one token request, usually well under
-- a second.
--
-- The schema owner passes: definer routines, backfills and account deletion
-- must see every row, and none of them refreshes a token. Runtime logins are
-- not the owner. An expired lease hides nothing, so after a rollback the
-- previous release sees every connection again within a minute.
--
-- Nullable or constant-default columns: no rewrite, no backfill; existing rows
-- have no lease. ALTER TABLE and CREATE POLICY hold ACCESS EXCLUSIVE for an
-- instant; the runner bounds and retries the wait.
ALTER TABLE connections
  ADD COLUMN IF NOT EXISTS refresh_lease_owner uuid,
  ADD COLUMN IF NOT EXISTS refresh_lease_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refresh_lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS refresh_lease_credential_digest text,
  ADD COLUMN IF NOT EXISTS refresh_token_reused boolean;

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
      refresh_lease_expires_at IS NULL
      OR current_setting('opengeni.connection_refresh_lease_v1', true) = '1'
      OR refresh_lease_expires_at <= clock_timestamp()
      OR CURRENT_USER = %L::name)
  $policy$, relation_name, owner_role);
  EXECUTE pg_catalog.format(
    'COMMENT ON POLICY connections_refresh_lease ON %s IS %L', relation_name,
    'A connection whose token is being refreshed under a lease is hidden from sessions that do not set opengeni.connection_refresh_lease_v1, so a release that predates leases never sends the same refresh token.');
END
$migration$;
