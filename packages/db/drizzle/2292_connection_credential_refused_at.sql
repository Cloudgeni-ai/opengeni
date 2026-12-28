-- deployment-mode: rolling
-- When a connector's server first refused a connection's saved credential.
--
-- One refusal can be a passing fault, so it is saved with its time, and only a
-- second one at least ten minutes later stops the connection
-- (packages/db/src/connections/credential-refusal.ts).
--
-- Rolling: the previous release never reads or writes the column. The time
-- counts only while last_error still holds the refusal's own diagnostic, which
-- the previous release clears or replaces like any other.
--
-- A nullable column without a default: no rewrite, no backfill. ALTER TABLE
-- holds ACCESS EXCLUSIVE for an instant; the runner bounds and retries the wait.
ALTER TABLE connections
  ADD COLUMN IF NOT EXISTS credential_refused_at timestamptz;

COMMENT ON COLUMN connections.credential_refused_at IS
  'When the connector''s server first refused the saved credential, while that waits to be confirmed; counts only while last_error is that refusal''s diagnostic.';
