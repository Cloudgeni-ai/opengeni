-- deployment-mode: rolling
-- More than one cloud identity per cloud in a workspace (docs/credentials.md,
-- "Cloud identities"). Each identity has a name, and one per cloud is the
-- workspace default: ordinary chats and schedules use it, and an agent may
-- choose another one for its chats (agents.cloud_identities).
--
-- 1. workspace_cloud_identities and workspace_aws_roles gain `name` (null:
--    shown as the cloud's name, as before) and `is_default`. Every existing
--    row is its cloud's only identity, so it becomes the default through the
--    constant default: no backfill, and current users, API callers and
--    embedders see no change.
-- 2. agents.cloud_identities: the identity an agent's chats use per cloud,
--    {"aws": <id>, "azure": <id>, "gcp": <id>}; empty uses the defaults.
--
-- Rolling: new columns with constant defaults that the previous release
-- never reads or writes. Its inserts take the defaults (it only ever writes
-- a cloud's single identity, which is the default) and its updates name their
-- columns. The one-row-per-cloud unique indexes stay in this release, so the
-- previous release's ON CONFLICT upserts keep their arbiter; 2000 and 2001
-- add the default-only unique indexes, and a later release drops the old
-- ones once nothing relies on them.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE workspace_cloud_identities
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT true;

ALTER TABLE workspace_aws_roles
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT true;

ALTER TABLE agents ADD COLUMN IF NOT EXISTS cloud_identities jsonb NOT NULL DEFAULT '{}'::jsonb;
