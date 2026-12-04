-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_inline_skills_idx
ON sessions (workspace_id, id)
WHERE skills <> '[]'::jsonb;
