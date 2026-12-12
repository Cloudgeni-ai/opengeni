-- deployment-mode: rolling
-- The transaction that wrote each recording event. "This workspace" feeds
-- read events by it instead of by a timestamp that looked back 10 minutes:
-- a timestamp is taken when the row is written, not when it commits, so an
-- event whose transaction stayed open longer than the look-back was never
-- read. A reader keeps the oldest transaction still running when it read
-- (pg_snapshot_xmin); every event it could not see yet was written by that
-- transaction or a later one, so the next read from there finds it.
--
-- Rolling: the column is added without a default (no rewrite) and the
-- default is set afterwards, so existing rows stay NULL (all committed long
-- ago; readers handle them as before) and every new row, from either
-- release, records its writer.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE recording_events ADD COLUMN IF NOT EXISTS writer_xact_id bigint;
ALTER TABLE recording_events
  ALTER COLUMN writer_xact_id SET DEFAULT (pg_current_xact_id()::text)::bigint;
