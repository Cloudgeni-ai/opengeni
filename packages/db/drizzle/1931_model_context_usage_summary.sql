-- deployment-mode: rolling
-- A content-free summary of each captured model request (its context window,
-- compaction threshold and estimated parts), written by the worker beside the
-- snapshot so a chat's Details panel reads one small row instead of the
-- snapshot's content. One nullable column: the previous release neither reads
-- nor writes it, and rows it captures leave it null.
SET LOCAL lock_timeout = '5s';

ALTER TABLE session_attempt_model_context_snapshots ADD COLUMN context_summary jsonb;
