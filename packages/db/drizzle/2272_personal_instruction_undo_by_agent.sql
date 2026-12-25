-- deployment-mode: rolling
-- An agent acting as a person can undo a change an agent made to that person's
-- own instructions. The Undo says so, so History doesn't show it as the
-- person's own. NULL on everything else.
--
-- Rolling: nullable and additive; the previous release never names it, and its
-- inserts leave it NULL.
SET LOCAL lock_timeout = '5s';

ALTER TABLE personal_instruction_revisions ADD COLUMN IF NOT EXISTS undone_by_agent boolean;
