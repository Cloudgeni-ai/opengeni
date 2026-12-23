-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: ADD COLUMN and CREATE TRIGGER take these locks anyway and only change the catalog; locking sessions first matches event writers (session, then cursor), so a writer waits instead of deadlocking
-- session_event_cursors.project_list_key: which project's list shows a chat,
-- on the row its activity lives on (1878), so 2146's index can hold each
-- project's chats in activity order. Without it, the newest few chats of one
-- project are found by reading all of its chats, or by walking the whole
-- workspace's activity.
--
-- 2146's index holds a project's ordinary chats first, then its automations'
-- runs, one automation at a time. It is built after 2143's fill, and the
-- application offers the project chats view only once it is valid.
--
-- NULL unless an active project list can show the chat: in a project, not a
-- sub-chat, not archived, not an app's chat. Otherwise the project's id, and
-- for an "Only me" chat also its owner, `project:membership:subject`, the form
-- session_private_actor_visible_keys() returns. A reader looks up the shared
-- key and its own, so it never walks over other people's private chats. The
-- key only narrows what is read: row-level security and the list's filters
-- still decide on the sessions row.
--
-- A new cursor starts with its session's key, and a sessions trigger copies
-- every later change in the same transaction. The key is spelled out three
-- times (both functions here and 2143's fill), because a shared function would
-- need its own grants; migration-2141-session-project-list-key.test.ts holds
-- them together. Chats created before are filled by 2143 through
-- owner-only policies: the one below and 2142's, dropped by 2144 and 2145.
--
-- Rolling: the previous release neither names nor reads the column, and the
-- triggers fill it for its writes too. The new trigger function is SECURITY
-- INVOKER, so its readiness checks accept it.

LOCK TABLE sessions, session_event_cursors IN ACCESS EXCLUSIVE MODE;

ALTER TABLE session_event_cursors ADD COLUMN IF NOT EXISTS project_list_key text;
COMMENT ON COLUMN session_event_cursors.project_list_key IS 'The project list that shows this chat (project id, plus the owner of an "Only me" chat), or NULL; copied from sessions by trigger, never written directly.';

CREATE OR REPLACE FUNCTION initialize_session_event_cursors_for_inserted_sessions() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
BEGIN
  INSERT INTO session_event_cursors (
    session_id,
    account_id,
    workspace_id,
    last_sequence,
    activity_at,
    activity_xid,
    scheduled_task_id,
    project_list_key
  )
  -- A session row must exist before any event can reference it, so a newly
  -- inserted session has no durable event history yet. Some lifecycle
  -- functions pre-seed sessions.last_sequence for events they insert later in
  -- the same transaction; copying that future projection here would make the
  -- first real event look like a duplicate.
  -- 1878: the cursor starts with the session's activity.
  -- 1924: and with the automation it is a run of.
  -- 2141: and with the project list that shows it.
  SELECT id, account_id, workspace_id, 0, updated_at, activity_xid, scheduled_task_id,
    CASE
      WHEN channel_id IS NULL OR parent_session_id IS NOT NULL OR archived_at IS NOT NULL
        OR content_archive_state IS NOT NULL OR site_access_root_id IS NOT NULL THEN NULL
      WHEN visibility = 'workspace_shared' THEN channel_id::text
      ELSE channel_id::text || ':' || owner_organization_membership_id::text || ':' || owner_subject_id
    END
  FROM inserted_sessions
  ON CONFLICT (session_id) DO NOTHING;
  RETURN NULL;
END
$$;

-- Copies a change of the key to the session's event cursor, with the same
-- access rules as 1924's automation copy: it runs as the writer, and a
-- table-owner caller (a SECURITY DEFINER writer) already holds the workspace
-- tenancy fence and opens the transaction-local fenced-access capability the
-- owner's cursor policy asks for.
CREATE FUNCTION mirror_session_project_list_key_to_event_cursor() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  fenced_access_capability_id uuid;
  attempt integer;
BEGIN
  FOR attempt IN 1..2 LOOP
    UPDATE session_event_cursors cursor
    SET project_list_key = CASE
      WHEN NEW.channel_id IS NULL OR NEW.parent_session_id IS NOT NULL OR NEW.archived_at IS NOT NULL
        OR NEW.content_archive_state IS NOT NULL OR NEW.site_access_root_id IS NOT NULL THEN NULL
      WHEN NEW.visibility = 'workspace_shared' THEN NEW.channel_id::text
      ELSE NEW.channel_id::text || ':' || NEW.owner_organization_membership_id::text || ':' || NEW.owner_subject_id
    END
    WHERE cursor.session_id = NEW.id
      AND cursor.workspace_id = NEW.workspace_id;
    IF FOUND THEN
      EXIT;
    END IF;
    IF attempt = 2 OR NOT pg_catalog.pg_has_role(
      current_user,
      (SELECT relation.relowner FROM pg_catalog.pg_class relation WHERE relation.oid = TG_RELID),
      'USAGE'
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event cursor is missing for a session project change';
    END IF;
    fenced_access_capability_id :=
      opengeni_private.open_session_tenancy_fenced_access(
        session_tenancy_fence_target_schema()
      );
  END LOOP;
  IF fenced_access_capability_id IS NOT NULL THEN
    PERFORM opengeni_private.close_session_tenancy_fenced_access(
      fenced_access_capability_id
    );
  END IF;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION mirror_session_project_list_key_to_event_cursor() FROM PUBLIC;

-- WHEN, not UPDATE OF: a BEFORE trigger (sessions_project_audience_fit) can
-- clear the project without it being a SET target.
CREATE TRIGGER sessions_mirror_project_list_key_to_event_cursor
AFTER UPDATE ON sessions
FOR EACH ROW
WHEN (
  OLD.channel_id IS DISTINCT FROM NEW.channel_id
  OR OLD.parent_session_id IS DISTINCT FROM NEW.parent_session_id
  OR OLD.archived_at IS DISTINCT FROM NEW.archived_at
  OR OLD.content_archive_state IS DISTINCT FROM NEW.content_archive_state
  OR OLD.site_access_root_id IS DISTINCT FROM NEW.site_access_root_id
  OR OLD.visibility IS DISTINCT FROM NEW.visibility
  -- A shared chat's key does not name its owner.
  OR (NEW.visibility <> 'workspace_shared' AND (
    OLD.owner_organization_membership_id IS DISTINCT FROM NEW.owner_organization_membership_id
    OR OLD.owner_subject_id IS DISTINCT FROM NEW.owner_subject_id
  ))
)
EXECUTE FUNCTION mirror_session_project_list_key_to_event_cursor();

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.initialize_session_event_cursors_for_inserted_sessions() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
  EXECUTE format(
    'ALTER FUNCTION %I.mirror_session_project_list_key_to_event_cursor() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
END
$pin$;

-- 2143's batches read and lock sessions and write cursors as the migration
-- owner, which FORCE RLS otherwise binds to the GUC-scoped workspace policy.
-- Only the exact table owner with the transaction-local setting migrate.ts
-- sets for that file passes; the application role never does. 2142 adds the
-- same policy to sessions.
CREATE POLICY session_project_list_key_backfill ON session_event_cursors
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'session_event_cursors'::regclass)
    AND pg_catalog.current_setting('opengeni.session_project_list_key_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'session_event_cursors'::regclass)
    AND pg_catalog.current_setting('opengeni.session_project_list_key_backfill', true) = '1'
  );
