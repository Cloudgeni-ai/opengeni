-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: touches only connections in status error whose last_error is one of the two exact MCP destination diagnostics, a handful per deployment
-- MCP setup used to move a connection to status error when this deployment
-- refused or could not find the connector's address (PR #8051). An address
-- failure says nothing about the credential and can
-- pass on its own: DNS can answer NXDOMAIN for a while when a record is
-- changed, and an allowlist can be updated. But error was terminal: a
-- connection only left it by pasting or signing in a new credential, and
-- every agent lost its tools until someone did. Setup now keeps such a
-- connection active and saves the diagnostic, which the next setup that
-- reaches the address clears (packages/db/src/connection-token-resolver.ts).
--
-- This brings the connections stuck before that change back to active with
-- the current wording of the same diagnostic, so the next turn tries them
-- again and clears it once the address answers. Only rows whose last_error is
-- exactly one of the two diagnostics setup wrote are touched; every other
-- error keeps its status. The version advances like setConnectionStatus does,
-- and the status change advances authority_generation through the
-- connections trigger, so nothing accepted against the errored row reuses it.
--
-- Rolling: no schema change. The previous release reads the same rows.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- The migration principal is bound by FORCE ROW LEVEL SECURITY and has no
-- tenant settings (docs/force-rls-migration-backfills.md).
ALTER TABLE "connections" NO FORCE ROW LEVEL SECURITY;

UPDATE connections
SET status = 'active',
    last_error = CASE last_error
      WHEN 'This deployment does not allow the connector’s address. Use an allowed address, then reconnect.'
        THEN 'This deployment does not allow the connector’s address. It is tried again each time the connector is used, so it works once the address is allowed.'
      ELSE 'This deployment could not find the connector’s address the last time it tried. It is tried again each time the connector is used, so it works again once the address can be found.'
    END,
    version = version + 1,
    verified_install_version = CASE
      WHEN verified_install_at IS NULL THEN NULL
      ELSE version + 1
    END,
    updated_at = now()
WHERE status = 'error'
  AND last_error IN (
    'This deployment does not allow the connector’s address. Use an allowed address, then reconnect.',
    'This deployment could not find the connector’s address. Check that the address is reachable from this deployment, then reconnect.'
  );

ALTER TABLE "connections" FORCE ROW LEVEL SECURITY;
