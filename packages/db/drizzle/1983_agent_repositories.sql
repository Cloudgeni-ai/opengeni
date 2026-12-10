-- deployment-mode: rolling
-- An agent's repositories (docs/agents.md, "Repositories"): the GitHub
-- repositories every chat and run of the agent opens, chosen once on the
-- agent. Stored as [{fullName, githubRepositoryId, githubInstallationId,
-- defaultBranch}], validated by the API against the workspace's GitHub
-- repositories when saved and again when a chat starts.
--
-- Not null with an empty default, so existing agents keep today's behaviour:
-- no repositories of their own, and GitHub triggers that start in every
-- repository. Rolling: the previous release never reads or writes the
-- column, its inserts take the default, and its updates name their columns,
-- so a list saved by this release stays. No backfill.
SET LOCAL lock_timeout = '5s';
ALTER TABLE agents ADD COLUMN IF NOT EXISTS repositories jsonb NOT NULL DEFAULT '[]'::jsonb;
