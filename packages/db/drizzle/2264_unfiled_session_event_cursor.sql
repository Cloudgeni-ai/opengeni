-- deployment-mode: rolling
-- Deleting a shared project that holds a colleague's "Only me" chat.
--
-- The project's foreign key (ON DELETE SET NULL) unfiles every chat in it as
-- the table owner, whoever deletes the project. Before PostgreSQL 18, the
-- AFTER triggers that copy the change to the chat's event cursor (1878, 2175)
-- then run as the person deleting, who cannot see a colleague's private chat
-- or its cursor. They reported a missing cursor, so the delete failed.
--
-- * A BEFORE trigger copies the change while the foreign key's own update still
--   runs as the table owner. It touches only the chat being unfiled, and only
--   its cursor. Any other writer is left to the AFTER triggers.
-- * The two AFTER triggers accept a cursor they cannot see when the chat just
--   left its project and the writer cannot see that chat either: only the
--   foreign key unfiles a chat its caller cannot see. Every other missing
--   cursor is still an error.
--
-- Rolling: the previous release deletes projects with the same statement, so
-- this fixes its deletes too. Everything here is SECURITY INVOKER and needs no
-- grant, so its readiness checks accept it.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION mirror_unfiled_session_to_event_cursor() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  fenced_access_capability_id uuid;
  mirrored boolean;
BEGIN
  IF current_user IS DISTINCT FROM (
    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    FROM pg_catalog.pg_class relation WHERE relation.oid = TG_RELID
  ) THEN
    RETURN NEW;
  END IF;
  -- Always opened: whether row security binds the owner depends on whether the
  -- foreign key is writing, and a cached plan does not follow that.
  fenced_access_capability_id :=
    opengeni_private.open_session_tenancy_fenced_access(
      session_tenancy_fence_target_schema()
    );
  -- activity_at stays: leaving a project is not activity, and it orders lists.
  UPDATE session_event_cursors cursor
  SET project_list_key = NULL,
      activity_xid = NEW.activity_xid
  WHERE cursor.session_id = NEW.id
    AND cursor.workspace_id = NEW.workspace_id;
  mirrored := FOUND;
  PERFORM opengeni_private.close_session_tenancy_fenced_access(
    fenced_access_capability_id
  );
  IF NOT mirrored THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'session event cursor is missing for a session project change';
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION mirror_unfiled_session_to_event_cursor() FROM PUBLIC;

-- 1878's function, plus the unfiled chat the writer cannot see.
CREATE OR REPLACE FUNCTION mirror_session_activity_to_event_cursor() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  fenced_access_capability_id uuid;
  attempt integer;
BEGIN
  FOR attempt IN 1..2 LOOP
    UPDATE session_event_cursors cursor
    SET activity_at = CASE WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at
          THEN NEW.updated_at
          ELSE coalesce(cursor.activity_at, NEW.updated_at) END,
        activity_xid = NEW.activity_xid
    WHERE cursor.session_id = NEW.id
      AND cursor.workspace_id = NEW.workspace_id
      AND (cursor.activity_at, cursor.activity_xid) IS DISTINCT FROM (
        CASE WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at
          THEN NEW.updated_at
          ELSE coalesce(cursor.activity_at, NEW.updated_at) END,
        NEW.activity_xid
      );
    -- Updated, or visible and already current (the event trigger stamps
    -- the cursor itself before it writes the session).
    IF FOUND OR EXISTS (
      SELECT 1 FROM session_event_cursors cursor
      WHERE cursor.session_id = NEW.id
        AND cursor.workspace_id = NEW.workspace_id
    ) THEN
      EXIT;
    END IF;
    IF attempt = 2 OR NOT pg_catalog.pg_has_role(
      current_user,
      (SELECT relation.relowner FROM pg_catalog.pg_class relation WHERE relation.oid = TG_RELID),
      'USAGE'
    ) THEN
      -- 2264: sessions_unfile_event_cursor already copied this change.
      IF attempt = 1 AND OLD.channel_id IS NOT NULL AND NEW.channel_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM sessions session WHERE session.id = NEW.id) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event cursor is missing for a session activity change';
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

-- 2175's function, with the same addition.
CREATE OR REPLACE FUNCTION mirror_session_project_list_key_to_event_cursor() RETURNS trigger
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
      -- 2264: sessions_unfile_event_cursor already copied this change.
      IF attempt = 1 AND OLD.channel_id IS NOT NULL AND NEW.channel_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM sessions session WHERE session.id = NEW.id) THEN
        RETURN NULL;
      END IF;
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

-- Named to run after sessions_stamp_activity_xid, whose value it copies.
CREATE TRIGGER sessions_unfile_event_cursor
BEFORE UPDATE ON sessions
FOR EACH ROW
WHEN (OLD.channel_id IS NOT NULL AND NEW.channel_id IS NULL)
EXECUTE FUNCTION mirror_unfiled_session_to_event_cursor();

DO $pin$
DECLARE
  mirror text;
BEGIN
  FOREACH mirror IN ARRAY ARRAY[
    'mirror_unfiled_session_to_event_cursor',
    'mirror_session_activity_to_event_cursor',
    'mirror_session_project_list_key_to_event_cursor'
  ] LOOP
    EXECUTE format(
      'ALTER FUNCTION %I.%I() SET search_path = pg_catalog, %I, pg_temp',
      current_schema(), mirror, current_schema()
    );
  END LOOP;
END
$pin$;
