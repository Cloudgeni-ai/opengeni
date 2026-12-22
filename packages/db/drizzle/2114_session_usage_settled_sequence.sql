-- deployment-mode: rolling
-- When a session has no more work, a sweep settles any model response whose
-- ledger writes did not finish. It read every response of the last 24 hours
-- each time, so a busy chat paid for its whole day at every turn. The event
-- cursor now remembers the event up to which everything was found settled, and
-- the sweep reads only what came after it.
--
-- Rolling: a constant default needs no table rewrite. The previous release
-- never reads or writes the column; it keeps reading the 24 hours. Zero means
-- "nothing checked yet", so a session's first sweep reads as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE session_event_cursors
  ADD COLUMN IF NOT EXISTS usage_settled_sequence integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN session_event_cursors.usage_settled_sequence IS
  'Every model response up to this event sequence has its usage and credit ledger writes; 0 when no sweep has completed.';
