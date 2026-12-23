-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=500 lock-timeout=5s statement-timeout=120s
-- online-safety-exception: unbatched-data: each transaction reads at most 500 chats in primary-key order and fills only their cursors, committing before the next batch.
-- Fills session_event_cursors.project_list_key (2141) for the chats that
-- existed before its triggers, while writers continue. The batches walk the
-- chats a project list shows once, by id: the last id read is kept in a
-- session setting (as in 1891), so an interrupted run starts over and skips
-- the cursors already filled. Chats created meanwhile get their key from 2141.
-- The whole start value is one subquery: row security lets the owner seek in
-- the index to a plain value, but would filter by a COALESCE around one, and
-- each batch would then read every chat before it again.
--
-- Each batch takes the shared tenancy fence of its workspaces in workspace
-- order, then locks its sessions, then writes their cursors, the event
-- writers' order. FOR SHARE makes a concurrent move wait: its trigger then
-- writes the newer key after this one. The fill changes no activity, so no
-- chat moves in any list.
--
-- Both tables are FORCE RLS: migrate.ts sets
-- opengeni.session_project_list_key_backfill = 1 in each batch transaction for
-- 2141's and 2142's owner-only policies; the statement sets it again where the RLS
-- backfill guard reads it.
WITH capability AS MATERIALIZED (
  SELECT pg_catalog.set_config('opengeni.session_project_list_key_backfill', '1', true) AS active
), resume AS MATERIALIZED (
  SELECT substring(value, 33)::uuid AS id FROM (
    SELECT pg_catalog.current_setting('opengeni.session_project_list_key_resume', true) AS value
  ) setting WHERE left(value, 32) = md5(current_schema())
), candidate AS MATERIALIZED (
  SELECT chat.id, chat.workspace_id
  FROM capability, sessions chat
  WHERE capability.active = '1'
    AND chat.id >= (SELECT coalesce((SELECT resume.id FROM resume), '00000000-0000-0000-0000-000000000000'::uuid))
    AND chat.id IS DISTINCT FROM (SELECT resume.id FROM resume)
    AND chat.channel_id IS NOT NULL
    AND chat.parent_session_id IS NULL
    AND chat.archived_at IS NULL
    AND chat.content_archive_state IS NULL
    AND chat.site_access_root_id IS NULL
  ORDER BY chat.id
  LIMIT 500
), fenced AS MATERIALIZED (
  SELECT count(pg_advisory_xact_lock_shared(
    hashtextextended('session-tenancy:' || fence.workspace_id::text, 0))) AS workspaces
  FROM (SELECT DISTINCT candidate.workspace_id FROM candidate ORDER BY candidate.workspace_id) fence
), locked AS MATERIALIZED (
  SELECT chat.id, chat.workspace_id, CASE
      WHEN chat.channel_id IS NULL OR chat.parent_session_id IS NOT NULL OR chat.archived_at IS NOT NULL
        OR chat.content_archive_state IS NOT NULL OR chat.site_access_root_id IS NOT NULL THEN NULL
      WHEN chat.visibility = 'workspace_shared' THEN chat.channel_id::text
      ELSE chat.channel_id::text || ':' || chat.owner_organization_membership_id::text || ':' || chat.owner_subject_id
    END AS list_key
  FROM sessions chat
  WHERE (SELECT fenced.workspaces FROM fenced) >= 0
    AND chat.id IN (SELECT candidate.id FROM candidate)
  ORDER BY chat.id
  FOR SHARE OF chat
), filled AS (
  UPDATE session_event_cursors
  SET project_list_key = locked.list_key
  FROM locked
  WHERE session_event_cursors.session_id = locked.id
    AND session_event_cursors.workspace_id = locked.workspace_id
    AND session_event_cursors.project_list_key IS DISTINCT FROM locked.list_key
  RETURNING 1
)
SELECT pg_catalog.set_config('opengeni.session_project_list_key_resume',
  md5(current_schema()) || candidate.id::text, false)
FROM candidate ORDER BY candidate.id DESC LIMIT 1
