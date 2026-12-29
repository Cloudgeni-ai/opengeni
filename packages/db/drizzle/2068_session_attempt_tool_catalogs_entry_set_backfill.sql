-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=1000 lock-timeout=5s statement-timeout=120s
-- online-safety-exception: unbatched-data: each transaction fills at most 1000 tool catalogs selected by LIMIT through 2067's partial index, committing before the next batch; it locks only those rows.
-- Fills session_attempt_tool_catalogs.entry_set_digest (2065) for the
-- catalogs stored before the trigger existed, 1000 per transaction, while
-- writers continue. Candidates come from 2067's partial index, which holds
-- exactly the rows 2065's trigger derives a key for and that have none; the
-- update names the column, so the trigger runs and sets the same value, and
-- the loop ends when none remain. The update leaves content_refs as it is,
-- so its TOAST value is kept, not written again. Each batch first takes the
-- shared workspace tenancy fence of every workspace it touches, in workspace
-- order and before any row lock, as session writers do.
--
-- session_attempt_tool_catalogs and sessions are FORCE RLS: migrate.ts runs
-- this file with opengeni.tool_catalog_entry_set_backfill = 1 in each batch
-- transaction, the owner-only policy 2065 and read arm 2066 create; the
-- statement sets the same transaction-local value again where the RLS
-- backfill guard reads it.
WITH capability AS MATERIALIZED (
  SELECT pg_catalog.set_config('opengeni.tool_catalog_entry_set_backfill', '1', true) AS active
), target AS MATERIALIZED (
  SELECT catalog_row.attempt_id, catalog_row.workspace_id
  FROM capability, session_attempt_tool_catalogs catalog_row
  WHERE capability.active = '1'
    AND catalog_row.entry_set_digest IS NULL
    AND jsonb_typeof(catalog_row.content_refs -> 'entries') = 'array'
  ORDER BY catalog_row.attempt_id
  LIMIT 1000
), fenced AS MATERIALIZED (
  SELECT count(pg_advisory_xact_lock_shared(
    hashtextextended('session-tenancy:' || fence.workspace_id::text, 0))) AS workspaces
  FROM (SELECT DISTINCT target.workspace_id FROM target ORDER BY target.workspace_id) fence
), filled AS (
  UPDATE session_attempt_tool_catalogs
  SET entry_set_digest = sha256(convert_to(
    (session_attempt_tool_catalogs.content_refs -> 'entries')::text, 'UTF8'))
  FROM target, fenced
  WHERE fenced.workspaces >= 0
    AND session_attempt_tool_catalogs.attempt_id = target.attempt_id
    AND session_attempt_tool_catalogs.workspace_id = target.workspace_id
    AND session_attempt_tool_catalogs.entry_set_digest IS NULL
  RETURNING session_attempt_tool_catalogs.attempt_id
)
SELECT attempt_id FROM filled
