-- deployment-mode: rolling
-- The transaction that wrote each workspace activity fact, for the same
-- commit-safe "This workspace" read position as recording events (1911).
-- The facts are written by database triggers, so the column default records
-- the writer for every trigger without changing them.
--
-- Rolling: added without a default (no rewrite), then the default is set;
-- existing rows stay NULL and age out with the 24-hour retention.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE workspace_activity_events ADD COLUMN IF NOT EXISTS writer_xact_id bigint;
ALTER TABLE workspace_activity_events
  ALTER COLUMN writer_xact_id SET DEFAULT (pg_current_xact_id()::text)::bigint;
