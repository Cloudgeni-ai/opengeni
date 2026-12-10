-- deployment-mode: rolling
-- Whether a model allowlist also allows newer versions of the models it lists:
-- a newer model the deployment catalog declares as replacing a listed one
-- (`supersedes`) on the same provider route, credential source, billing,
-- cost class and residency. One flag on each place an allowlist is saved:
-- a workspace's own policy and its organization's ceiling.
--
-- Nullable with no default, and null reads as false, so every saved policy
-- keeps its exact meaning until its owner turns this on. Rolling: a
-- catalog-only change. The previous release neither reads nor writes either
-- column, so it keeps matching exact ids (an opted-in policy reads as exact
-- on its pods, which is narrower, never wider), and its updates name their
-- columns, so a value saved by this release stays. No backfill.
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_model_policies
  ADD COLUMN IF NOT EXISTS include_newer_models boolean;
ALTER TABLE organization_model_defaults
  ADD COLUMN IF NOT EXISTS include_newer_models boolean;
