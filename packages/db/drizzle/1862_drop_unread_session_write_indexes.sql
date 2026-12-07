-- deployment-mode: rolling
-- contract-step: no binary reads either index; sessions.activity_revision has no ordered or ranged reader, and since 0527 only pre-0527 API processes probed session_events with the 0503 attention predicate
-- Both indexes are maintained on every write to their tables and read by no
-- query. sessions_workspace_activity_revision_idx includes updated_at, so every
-- session update (none of which are HOT, because updated_at and activity_xid
-- are indexed elsewhere too) inserts into it and vacuum scans all of it; on a
-- table whose rows churn it also bloats like the other updated_at indexes.
-- Lists order sessions by activity_xid (sessions_workspace_activity_xid_idx).
-- session_events_meaningful_attention_idx is the 0503 attention index that
-- 0527 replaced (docs/deployment.md, "Assistant message phases (0527)").
DROP INDEX IF EXISTS sessions_workspace_activity_revision_idx;
DROP INDEX IF EXISTS session_events_meaningful_attention_idx;
