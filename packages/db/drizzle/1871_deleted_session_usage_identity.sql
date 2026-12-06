-- deployment-mode: rolling
-- Usage of a chat deleted while one of its model calls was still settling.
--
-- Usage rows keep their session, turn and attempt ids as soft references:
-- deleting a chat never rewrites a recorded fact. But each new row's ids are
-- checked against the live rows, so the first usage row written after the
-- chat was deleted was refused ("usage event session does not exist in its
-- workspace"), and so was its host-export row. A model response can finish
-- after its chat is deleted: deletion only waits for attempts still claimed
-- or running, and a fenced attempt's call, or one that outlived its stopped
-- turn, still settles. Its settlement then threw before its credit debit, and
-- the response's recorded usage left with the chat, so nothing could settle
-- it again. The provider had charged for a response nobody was billed for.
--
-- Deleting a chat now records which sessions it removed, in
-- deleted_sessions (ids, root, audience and time, no content), and which
-- turns, in deleted_session_turns (the funding origin and initiating person
-- each turn was admitted with). A usage row may name a session that is live
-- in its workspace or that this workspace deleted, and a turn of that
-- session, live or recorded at its deletion; any other id is refused as
-- before. Attempts are not recorded, so a deleted chat's attempt id is kept
-- as given, as on every older row of that chat. A late debit is charged under
-- the turn's recorded origin and initiator, as it would have been while the
-- turn was live (API work never spends plan credit). Host export takes the
-- root recorded at deletion when the session is gone. The rows leave with
-- their workspace.
--
-- Each record keeps the chat's audience (visibility and private owner) and
-- is visible to whoever could see the chat, by the same rules as sessions'
-- session_visibility_isolation and site_viewer_isolation (a Site
-- conversation keeps its Site, access root, viewer and owner). The
-- owner-run fence, Site cancellation and maintenance branches are left out:
-- none of them deletes a chat or writes its usage. 1872 lets usage rows of a
-- deleted chat through usage_events' session visibility policies through
-- this record, so they stay visible to exactly that audience. A turn record
-- is visible exactly when its session's record is.
--
-- A deleted session's id is retired: creating a session with a requested id
-- that this workspace deleted is refused like an id in use, so a record
-- always describes the one session that held its id.
-- The refusal is a trigger on sessions, so every writer meets it, the
-- previous release included. A record can be hidden from the writer (another
-- person's Only-me chat), so the trigger does not read it: it inserts a
-- placeholder record, which only the primary key can refuse, and always
-- rolls the placeholder back. It runs after the row's own insert, which waits
-- for a deletion of the same id still committing. Fresh ids never conflict.
--
-- Rolling: two new FORCE-RLS tables the previous release never reads or
-- writes directly, two replaced routines whose behaviour is unchanged for
-- every live session, and the id-retirement trigger, which only refuses an
-- id this release recorded as deleted. A chat deleted by the previous release
-- has no record, and its late usage is refused as before. No rows are read or
-- written.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE deleted_sessions (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  root_session_id uuid NOT NULL,
  visibility text NOT NULL,
  owner_organization_membership_id uuid,
  owner_subject_id text,
  site_id uuid,
  site_access_root_id uuid,
  site_viewer_principal text,
  site_owner_subject_id text,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deleted_sessions_pkey PRIMARY KEY (workspace_id, session_id),
  CONSTRAINT deleted_sessions_visibility_check
    CHECK (visibility IN ('user_private', 'workspace_shared')),
  CONSTRAINT deleted_sessions_owner_pair_check
    CHECK ((owner_organization_membership_id IS NULL) = (owner_subject_id IS NULL)),
  CONSTRAINT deleted_sessions_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE deleted_sessions IS 'Sessions a workspace deleted (ids, root and audience, no content), so usage a deleted chat still incurs can name them.';

ALTER TABLE deleted_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE deleted_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON deleted_sessions
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON deleted_sessions AS RESTRICTIVE
  USING (
    NULLIF(current_setting('opengeni.subject_id', true), '') IS NULL
    OR visibility = 'workspace_shared'
    OR (
      workspace_id = NULLIF(current_setting('opengeni.workspace_id', true), '')::uuid
      AND account_id = NULLIF(current_setting('opengeni.account_id', true), '')::uuid
      AND (owner_organization_membership_id::text || ':' || owner_subject_id)
        = ANY ((SELECT session_private_actor_visible_keys())::text[]))
    OR (
      owner_subject_id = ANY (ARRAY[
        NULLIF(current_setting('opengeni.subject_id', true), ''),
        NULLIF(current_setting('opengeni.initiating_human_subject_id', true), '')])
      AND session_private_actor_visible(
        account_id, workspace_id, owner_organization_membership_id, owner_subject_id)));
CREATE POLICY site_viewer_isolation ON deleted_sessions AS RESTRICTIVE
  USING (
    site_access_root_id IS NULL
    OR session_site_actor_visible(
      site_id, site_access_root_id, root_session_id, site_viewer_principal, site_owner_subject_id));

CREATE TABLE deleted_session_turns (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  billing_origin text,
  initiating_human_subject_id text,
  CONSTRAINT deleted_session_turns_pkey PRIMARY KEY (workspace_id, turn_id),
  CONSTRAINT deleted_session_turns_session_fk FOREIGN KEY (workspace_id, session_id)
    REFERENCES deleted_sessions(workspace_id, session_id) ON DELETE CASCADE
);
CREATE INDEX deleted_session_turns_session_idx
  ON deleted_session_turns (workspace_id, session_id);
COMMENT ON TABLE deleted_session_turns IS 'Turns of deleted sessions with the funding origin and initiating person they were admitted with, so a late charge is billed as the live turn would have been.';

ALTER TABLE deleted_session_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE deleted_session_turns FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON deleted_session_turns
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
-- The session's record applies its own audience.
CREATE POLICY session_visibility_isolation ON deleted_session_turns AS RESTRICTIVE
  USING (EXISTS (
    SELECT 1 FROM deleted_sessions deleted_session
    WHERE deleted_session.workspace_id = deleted_session_turns.workspace_id
      AND deleted_session.session_id = deleted_session_turns.session_id));

REVOKE ALL ON TABLE deleted_sessions FROM PUBLIC;
REVOKE ALL ON TABLE deleted_session_turns FROM PUBLIC;
DO $$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    -- Older databases can still have default grants for newly created tables.
    EXECUTE format('REVOKE ALL ON TABLE deleted_sessions FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE deleted_sessions TO %I', application_role);
    EXECUTE format('REVOKE ALL ON TABLE deleted_session_turns FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE deleted_session_turns TO %I', application_role);
  END LOOP;
END $$;

DO $migration$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  -- The usage execution-context trigger (an invoker routine; it reads under
  -- the writer's own tenant scope). Unchanged except the deleted-session case.
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.validate_usage_event_execution_context()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE
      v_session_deleted boolean := false;
    BEGIN
      -- Usage is an immutable billing/audit fact. Validate newly supplied
      -- execution identity under row locks, but keep those UUIDs as soft
      -- references after the source session or turn is deleted. An unchanged
      -- idempotent retry after deletion must also remain valid.
      IF TG_OP = 'INSERT'
        OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
        OR NEW.session_id IS DISTINCT FROM OLD.session_id
        OR NEW.turn_id IS DISTINCT FROM OLD.turn_id
        OR NEW.turn_attempt_id IS DISTINCT FROM OLD.turn_attempt_id THEN
        -- Match lifecycle writers: workspace before session, turn, and attempt.
        -- The workspace FK runs AFTER this BEFORE trigger. Leaving it until
        -- then inverts the lock order and can deadlock a completed model call.
        PERFORM 1 FROM {{schema}}.workspaces w
        WHERE w.id = NEW.workspace_id AND w.account_id = NEW.account_id
        FOR KEY SHARE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'usage event workspace does not belong to its account'
            USING ERRCODE = '23503';
        END IF;
        IF NEW.session_id IS NOT NULL THEN
          PERFORM 1 FROM {{schema}}.sessions s
          WHERE s.workspace_id = NEW.workspace_id AND s.id = NEW.session_id
          FOR KEY SHARE;
          IF NOT FOUND THEN
            -- A chat this workspace deleted while one of its model calls was
            -- still settling: its usage is still owed. Its turns were
            -- recorded with it; its attempts were not, so their ids are kept
            -- as given.
            PERFORM 1 FROM {{schema}}.deleted_sessions d
            WHERE d.workspace_id = NEW.workspace_id AND d.session_id = NEW.session_id;
            IF NOT FOUND THEN
              RAISE EXCEPTION 'usage event session does not exist in its workspace'
                USING ERRCODE = '23514';
            END IF;
            v_session_deleted := true;
          END IF;
        END IF;
        IF NEW.turn_id IS NOT NULL AND v_session_deleted THEN
          PERFORM 1 FROM {{schema}}.deleted_session_turns t
          WHERE t.workspace_id = NEW.workspace_id
            AND t.session_id = NEW.session_id
            AND t.turn_id = NEW.turn_id;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'usage event turn does not belong to its session'
              USING ERRCODE = '23514';
          END IF;
        ELSIF NEW.turn_id IS NOT NULL THEN
          PERFORM 1 FROM {{schema}}.session_turns t
          WHERE t.workspace_id = NEW.workspace_id
            AND t.session_id = NEW.session_id
            AND t.id = NEW.turn_id
          FOR KEY SHARE;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'usage event turn does not belong to its session'
              USING ERRCODE = '23514';
          END IF;
        END IF;
        IF NEW.turn_attempt_id IS NOT NULL AND NOT v_session_deleted THEN
          PERFORM 1 FROM {{schema}}.session_turn_attempts a
          WHERE a.workspace_id = NEW.workspace_id
            AND a.session_id = NEW.session_id
            AND a.turn_id = NEW.turn_id
            AND a.id = NEW.turn_attempt_id
          FOR KEY SHARE;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'usage event attempt does not belong to its turn'
              USING ERRCODE = '23514';
          END IF;
        END IF;
      END IF;
      RETURN NEW;
    END $body$;
$definition$, '{{schema}}', data_schema);

  -- Host export's root lookup (a definer its tenant's writes call in that
  -- tenant's scope). A deleted session's root is the one recorded when it was
  -- deleted.
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.host_export_session_root(p_workspace_id uuid, p_session_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE
      v_root_id uuid;
      v_parent_id uuid;
      v_depth integer;
      v_cycle boolean;
    BEGIN
      IF p_session_id IS NULL THEN
        RETURN NULL;
      END IF;
      WITH RECURSIVE lineage(id, parent_session_id, depth, path, cycle) AS (
        SELECT s.id, s.parent_session_id, 0, ARRAY[s.id], false
        FROM {{schema}}.sessions s
        WHERE s.workspace_id = p_workspace_id AND s.id = p_session_id
        UNION ALL
        SELECT parent.id, parent.parent_session_id, lineage.depth + 1,
          lineage.path || parent.id, parent.id = ANY(lineage.path)
        FROM {{schema}}.sessions parent
        JOIN lineage ON lineage.parent_session_id = parent.id
        WHERE parent.workspace_id = p_workspace_id
          AND NOT lineage.cycle
          AND lineage.depth < 64
      )
      SELECT id, parent_session_id, depth, cycle
      INTO v_root_id, v_parent_id, v_depth, v_cycle
      FROM lineage
      ORDER BY depth DESC
      LIMIT 1;

      IF v_root_id IS NULL THEN
        SELECT d.root_session_id INTO v_root_id
        FROM {{schema}}.deleted_sessions d
        WHERE d.workspace_id = p_workspace_id AND d.session_id = p_session_id;
        RETURN v_root_id;
      END IF;
      IF v_cycle OR v_parent_id IS NOT NULL OR v_depth >= 64 THEN
        RAISE EXCEPTION 'session lineage for % has no valid workspace root', p_session_id
          USING ERRCODE = '23514';
      END IF;
      RETURN v_root_id;
    END $body$;
$definition$, '{{schema}}', data_schema);

  -- Id retirement (an invoker routine: the placeholder is written in the
  -- writer's own tenant scope, as a shared, non-Site record its policies
  -- always admit).
  EXECUTE pg_catalog.replace($definition$
CREATE FUNCTION opengeni_private.refuse_deleted_session_id()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE
      v_retired boolean;
    BEGIN
      BEGIN
        INSERT INTO {{schema}}.deleted_sessions
          (account_id, workspace_id, session_id, root_session_id, visibility)
        VALUES (NEW.account_id, NEW.workspace_id, NEW.id, NEW.id, 'workspace_shared')
        ON CONFLICT (workspace_id, session_id) DO NOTHING;
        v_retired := NOT FOUND;
        -- Roll the placeholder back.
        RAISE SQLSTATE 'OGR01';
      EXCEPTION WHEN SQLSTATE 'OGR01' THEN
        NULL;
      END;
      IF v_retired THEN
        RAISE EXCEPTION 'session id % belonged to a deleted session', NEW.id
          USING ERRCODE = '23505', TABLE = 'deleted_sessions',
            CONSTRAINT = 'deleted_sessions_pkey';
      END IF;
      RETURN NULL;
    END $body$;
$definition$, '{{schema}}', data_schema);
END
$migration$;
REVOKE ALL ON FUNCTION opengeni_private.refuse_deleted_session_id() FROM PUBLIC;

CREATE TRIGGER sessions_refuse_deleted_id
  AFTER INSERT ON sessions
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.refuse_deleted_session_id();
