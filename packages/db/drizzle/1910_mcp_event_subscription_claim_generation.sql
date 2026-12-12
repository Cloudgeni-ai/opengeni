-- deployment-mode: rolling
-- An MCP event subscription's claim generation, as event_source_feeds got in
-- 1909: a pump step records, finishes or ends the subscription only while its
-- claim is the latest, so a step that outlived its lease cannot roll back a
-- later step's cursor.
--
-- Rolling: a constant default needs no table rewrite and carries every
-- existing subscription at generation 0. The previous release neither counts
-- nor checks it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE mcp_event_subscriptions
  ADD COLUMN IF NOT EXISTS claim_generation bigint NOT NULL DEFAULT 0;
