-- deployment-mode: rolling
-- A content-free summary of each model call's request (its context window,
-- compaction threshold and estimated parts), written with the call's usage so
-- a chat's Details panel reads one small row, paired with the input tokens the
-- provider reported for that same request. One nullable column without a
-- default (a catalog-only change): the previous release neither reads nor
-- writes it, and the facts it records leave it null.
SET LOCAL lock_timeout = '5s';

ALTER TABLE model_call_facts
  ADD COLUMN IF NOT EXISTS context_summary jsonb;
COMMENT ON COLUMN model_call_facts.context_summary IS
  'Content-free ModelContextUsageSummary of the call''s request (context window, compaction threshold, estimated parts) and the provider-reported input tokens it pairs with. Null for calls recorded before 1931.';
