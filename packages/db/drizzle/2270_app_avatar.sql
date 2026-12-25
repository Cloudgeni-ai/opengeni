-- deployment-mode: rolling
-- An app (a `workspace_artifacts` row) may carry an avatar, the same display
-- metadata a chat (1008) and a project (1100) have: one emoji, icon or letters
-- on a hue. It is shown to people wherever the app is listed. The column is
-- nullable and additive: a previous binary never names it, and its inserts
-- leave it NULL.
ALTER TABLE workspace_artifacts ADD COLUMN IF NOT EXISTS avatar jsonb;
-- Every existing row is NULL, so the bound is added NOT VALID: it holds for
-- every new write without scanning the table under its lock.
ALTER TABLE workspace_artifacts ADD CONSTRAINT workspace_artifacts_avatar_bounds
  CHECK (avatar IS NULL OR (jsonb_typeof(avatar) = 'object' AND octet_length(avatar::text) <= 1024))
  NOT VALID;
