-- deployment-mode: rolling
-- An agent acting as a person can undo a change an agent made to that person's
-- own instructions. The Undo says so, so History doesn't show it as the
-- person's own. NULL on everything else.
--
-- accepted_by_person says, on an agent's change, whether the person accepted
-- it (true) or it applied without them (false). NULL means nobody can tell:
-- a row from before this column, or one the previous release wrote or
-- accepted. An agent undoes only a change marked false.
--
-- Rolling: nullable and additive; the previous release never names them, and
-- its writes leave them as they are.
SET LOCAL lock_timeout = '5s';

ALTER TABLE personal_instruction_revisions
  ADD COLUMN IF NOT EXISTS undone_by_agent boolean,
  ADD COLUMN IF NOT EXISTS accepted_by_person boolean;
