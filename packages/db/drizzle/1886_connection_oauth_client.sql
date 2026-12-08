-- deployment-mode: rolling
-- The OAuth client an OAuth connection refreshes with
-- (docs/remote-mcp-credentials.md, "Which client a refresh uses").
--
-- A connection names either a client this deployment configures, by key,
-- with the client ID and token endpoint it was authorized with, or its own
-- client stored with its credential. Refresh reads a configured client's
-- current secret from settings, so the connection keeps no copy of it and a
-- rotated secret needs no reconnect. Only the server's own connect flows and
-- the post-release backfill (`bun run db:backfill-connection-oauth-clients`)
-- write it; rows without a value are decided at refresh as before the
-- column existed, from what their stored credential proves.
--
-- Rolling: one nullable column, no default, no backfill here. The previous
-- release never reads or writes it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- The check is added NOT VALID: the new column is null in every existing row,
-- so there is nothing to scan for, and new writes are still checked.
ALTER TABLE connections
  ADD COLUMN oauth_client jsonb,
  ADD CONSTRAINT connections_oauth_client_shape_check
    CHECK (
      oauth_client IS NULL
      OR (
        jsonb_typeof(oauth_client) = 'object'
        AND (
          (oauth_client->>'source' = 'connection')
          OR (
            oauth_client->>'source' = 'operator'
            AND jsonb_typeof(oauth_client->'key') = 'string'
            AND jsonb_typeof(oauth_client->'clientId') = 'string'
            AND jsonb_typeof(oauth_client->'tokenEndpoint') = 'string'
          )
        )
      )
    ) NOT VALID;

COMMENT ON COLUMN connections.oauth_client IS
  'OAuth connections: the client their refresh authenticates with, a configured client by key or the connection''s own. Server-written only; null on rows saved before it existed.';
