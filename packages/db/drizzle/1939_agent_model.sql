-- deployment-mode: rolling
-- An agent's own model and reasoning level (docs/agents.md, "Model"):
--
-- - model: the model its chats and triggers run on when the request or the
--   trigger names none. Null follows the workspace default, as every agent
--   did until now.
-- - reasoning_effort: the reasoning level they use when they name none, with
--   or without a model of its own. Null uses the default of the model that
--   runs.
--
-- Both are nullable with no default, so existing agents keep today's
-- behaviour. Rolling: the previous release never reads or writes either
-- column, its inserts leave them null, and its updates name their columns, so
-- a value saved by this release stays. No backfill. Values are validated by
-- the API when saved and again when a chat starts: a model the workspace no
-- longer offers is skipped, never an error.
SET LOCAL lock_timeout = '5s';
ALTER TABLE agents ADD COLUMN IF NOT EXISTS model text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS reasoning_effort text;
