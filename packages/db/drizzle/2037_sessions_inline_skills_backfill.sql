-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=200 lock-timeout=5s statement-timeout=120s
-- online-safety-exception: unbatched-data: each transaction visits at most 200 sessions in primary-key order, rewrites only those that still hold inline Skill folders, and returns one cursor row while the batch is nonempty.
-- Moves every session's inline Skill folders to its workspace's set (1860,
-- 2035): a row that already names a set only drops its inline copy; a row
-- written before 1860 (inline folders, no set) gets the set its folders hash
-- to, inserted unless the workspace already holds it, and drops the copy.
-- Clearing a copy logs the deletion of its TOAST chunks, not their content
-- (docs/benchmarks/session-skill-sets.md).
--
-- Concurrency: each batch takes the shared workspace tenancy fence of every
-- workspace it rewrites, in workspace order and before any row lock, as every
-- session writer does, then each new set's lock shared, as storeSessionSkills
-- does, so the set collector never removes a set this batch names. A row a
-- writer changes after the batch read it is re-checked on its newest version:
-- a row that names a set only loses its inline copy and keeps the set it
-- names now (readers never use the copy of such a row), and a row without
-- one is rewritten only while it still has no set and still holds folders.
-- Meeting summary chats never carry folders and keep their shape guard. The
-- resume cursor is session-local, so a rerun after an interruption starts
-- over and skips rows already moved.
--
-- sessions and session_skill_sets are FORCE RLS: migrate.ts runs this file
-- with opengeni.sessions_inline_skills_backfill = 1 in each batch
-- transaction, the owner-only policy arms 2035 and 2036 create; the statement sets
-- the same transaction-local value again where the RLS backfill guard reads it.
WITH capability AS MATERIALIZED (
  SELECT pg_catalog.set_config('opengeni.sessions_inline_skills_backfill', '1', true) AS active
), resume AS MATERIALIZED (
  SELECT substring(setting.value, 33)::uuid AS id FROM (
    SELECT pg_catalog.current_setting('opengeni.sessions_inline_skills_resume', true) AS value
  ) setting WHERE left(setting.value, 32) = md5(current_schema())
), batch AS MATERIALIZED (
  SELECT visited.id
  FROM capability, sessions visited
  WHERE capability.active = '1'
    AND visited.id > coalesce((SELECT resume.id FROM resume), '00000000-0000-0000-0000-000000000000'::uuid)
  ORDER BY visited.id
  LIMIT 200
), target AS MATERIALIZED (
  SELECT held.id, held.account_id, held.workspace_id, held.skills,
    held.skill_set_digest AS named_digest,
    coalesce(held.skill_set_digest,
      encode(sha256(convert_to(held.skills::text, 'UTF8')), 'hex')) AS digest
  FROM batch JOIN sessions held ON held.id = batch.id
  WHERE held.skills <> '[]'::jsonb
    AND NOT (held.policy_role IS NOT DISTINCT FROM 'meeting_summary'
      AND held.created_by_kind = 'service'
      AND held.created_by_subject_id = 'meeting-summary')
), fenced AS MATERIALIZED (
  SELECT count(pg_advisory_xact_lock_shared(
    hashtextextended('session-tenancy:' || fence.workspace_id::text, 0))) AS workspaces
  FROM (SELECT DISTINCT target.workspace_id FROM target ORDER BY target.workspace_id) fence
), set_locked AS MATERIALIZED (
  SELECT DISTINCT ON (target.workspace_id, target.digest)
    target.account_id, target.workspace_id, target.digest, target.skills,
    pg_advisory_xact_lock_shared(hashtextextended(
      'session-skill-set:' || target.workspace_id::text || ':' || target.digest, 0)) AS locked
  FROM target, fenced
  WHERE target.named_digest IS NULL AND fenced.workspaces >= 0
  ORDER BY target.workspace_id, target.digest
), stored AS (
  INSERT INTO session_skill_sets (account_id, workspace_id, digest, skills)
  SELECT set_locked.account_id, set_locked.workspace_id, set_locked.digest, set_locked.skills
  FROM set_locked
  ON CONFLICT (workspace_id, digest) DO NOTHING
  RETURNING digest
), cleared AS (
  UPDATE sessions
  SET skills = '[]'::jsonb,
    skill_set_digest = coalesce(sessions.skill_set_digest, target.digest)
  FROM target, fenced
  WHERE sessions.id = target.id
    AND sessions.workspace_id = target.workspace_id
    AND fenced.workspaces >= 0
    AND (
      (target.named_digest IS NOT NULL AND sessions.skill_set_digest IS NOT NULL)
      OR (target.named_digest IS NULL AND sessions.skill_set_digest IS NULL
        AND sessions.skills <> '[]'::jsonb)
    )
  RETURNING sessions.id
)
SELECT pg_catalog.set_config('opengeni.sessions_inline_skills_resume',
  md5(current_schema()) || batch.id::text, false)
FROM batch ORDER BY batch.id DESC LIMIT 1
