-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=1 lock-timeout=5s statement-timeout=120s
-- opengeni:post-release
-- online-safety-exception: unbatched-data: each transaction moves one session selected by LIMIT and commits before the next; it inserts at most that session's one Skill set row.
-- Moves the Skill folders sessions still hold inline to their workspace's
-- `session_skill_sets` row and clears the inline copies, one session per
-- transaction, while writers continue. Rows written before 1860 hold only the
-- inline copy; rows the release with 1860 wrote already name their set (the
-- same folders) and only lose the copy. Each transaction scopes itself to
-- the session's account and workspace (transaction-local), takes the
-- workspace's session-tenancy lock shared and the session's row lock, as
-- session writers do, stores the set under the set's lock (shared, as
-- writers hold it, so a concurrent collection cannot delete it before this
-- commits), then names it and clears the inline copy. A session another
-- transaction holds is retried. Required before nothing: readers fall back
-- to the inline copy of a row without a set, so it runs after the rollout.
-- Clearing a copy logs the deletion of its TOAST chunks, not their content
-- (docs/benchmarks/session-skill-sets.md); the freed space is reusable at
-- once and returns to the operating system when `sessions` is rewritten.
WITH next_session AS MATERIALIZED (
  SELECT session_row.id, session_row.account_id, session_row.workspace_id,
    set_config('opengeni.account_id', session_row.account_id::text, true) AS scoped_account,
    set_config('opengeni.workspace_id', session_row.workspace_id::text, true) AS scoped_workspace
  FROM sessions session_row
  WHERE session_row.skills <> '[]'::jsonb
  ORDER BY session_row.workspace_id, session_row.id
  LIMIT 1
), fenced AS MATERIALIZED (
  SELECT next_session.id, next_session.workspace_id,
    pg_advisory_xact_lock_shared(
      hashtextextended('session-tenancy:' || next_session.workspace_id::text, 0)) AS tenancy
  FROM next_session
), locked AS MATERIALIZED (
  SELECT session_row.id, session_row.account_id, session_row.workspace_id, session_row.skills,
    session_row.skill_set_digest IS NOT NULL AS named,
    coalesce(session_row.skill_set_digest,
      encode(sha256(convert_to(session_row.skills::text, 'UTF8')), 'hex')) AS digest
  FROM sessions session_row
  JOIN fenced ON fenced.workspace_id = session_row.workspace_id AND fenced.id = session_row.id
  WHERE session_row.skills <> '[]'::jsonb
  FOR UPDATE OF session_row SKIP LOCKED
), set_locked AS MATERIALIZED (
  SELECT locked.id, locked.account_id, locked.workspace_id, locked.skills, locked.named,
    locked.digest,
    pg_advisory_xact_lock_shared(hashtextextended(
      'session-skill-set:' || locked.workspace_id::text || ':' || locked.digest, 0)) AS set_lock
  FROM locked
), stored AS (
  INSERT INTO session_skill_sets (account_id, workspace_id, digest, skills)
  SELECT set_locked.account_id, set_locked.workspace_id, set_locked.digest, set_locked.skills
  FROM set_locked
  WHERE NOT set_locked.named
  ON CONFLICT (workspace_id, digest) DO NOTHING
), moved AS (
  UPDATE sessions session_row
  SET skills = '[]'::jsonb, skill_set_digest = set_locked.digest
  FROM set_locked
  WHERE session_row.workspace_id = set_locked.workspace_id AND session_row.id = set_locked.id
  RETURNING session_row.id
)
SELECT id FROM moved
UNION ALL
SELECT id FROM next_session WHERE NOT EXISTS (SELECT 1 FROM moved)
