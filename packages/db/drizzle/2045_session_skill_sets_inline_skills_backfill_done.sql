-- deployment-mode: rolling
-- 2043's move of inline Skill folders is complete: remove the owner-only
-- policy arm 2042 created on session_skill_sets for it. The drop only changes
-- the catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS session_skill_sets_inline_skills_backfill ON session_skill_sets;
