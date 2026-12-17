-- deployment-mode: rolling
-- 2037's move of inline Skill folders is complete: remove the owner-only
-- policy arm 2035 created on sessions for it (2039 removes the one on
-- session_skill_sets). The drop only changes the catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS sessions_inline_skills_backfill ON sessions;
