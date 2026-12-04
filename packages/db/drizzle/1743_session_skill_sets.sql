-- deployment-mode: rolling
-- Session Skill sets (docs/session-storage-lifecycle.md, "Session Skill
-- sets"). The Skill folders a session carries itself (every file's content,
-- often about a megabyte) were stored inline in `sessions.skills` on every
-- session and copied to every child, and stayed on archived and finished
-- chats. They now live once per workspace in `session_skill_sets`, keyed by
-- the SHA-256 of the folders' jsonb text, and `sessions.skill_set_digest`
-- names the set a session carries. Sessions, children and repeated chats with
-- the same folders share one row; a set leaves with the last session naming
-- it, or with its workspace.
--
-- Expand step. Rolling: a new FORCE-RLS table with runtime DML (the previous
-- release's forward-compatible posture evaluator accepts it), a new nullable
-- column and a foreign key the previous release never writes. This release
-- still writes the folders inline as well, for binaries that read only
-- `sessions.skills`; a later release stops that and moves existing rows to
-- sets in batches. The foreign key is added NOT VALID: the column is new and
-- empty, and new writes are checked from now on. It is DEFERRABLE so that
-- deleting a workspace, which removes its sessions and sets in one cascade,
-- checks it once the cascade is done. No rows are read or written.
--
-- A binary that predates this migration changes a session's folders by
-- writing `sessions.skills` alone. A trigger forgets the set such a write
-- leaves behind (the row then reads its new inline folders), so a session
-- this release created and an older binary (in the rolling window, or after
-- a rollback) changed never reads stale folders. The contract release, whose
-- previous release always writes both, drops it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE session_skill_sets (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  -- encode(sha256(convert_to(skills::text, 'UTF8')), 'hex')
  digest text NOT NULL,
  skills jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT session_skill_sets_pkey PRIMARY KEY (workspace_id, digest),
  CONSTRAINT session_skill_sets_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT session_skill_sets_skills_check CHECK (
    jsonb_typeof(skills) = 'array'
    AND skills <> '[]'::jsonb
    AND digest = encode(sha256(convert_to(skills::text, 'UTF8')), 'hex')
  ),
  CONSTRAINT session_skill_sets_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE session_skill_sets IS 'A workspace''s distinct session Skill folders, shared by every session that carries them.';

ALTER TABLE session_skill_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_skill_sets FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_skill_sets
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE session_skill_sets FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE session_skill_sets FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_skill_sets TO %I', application_role);
  END LOOP;
END $$;

ALTER TABLE sessions
  ADD COLUMN skill_set_digest text,
  ADD CONSTRAINT sessions_skill_set_fk FOREIGN KEY (workspace_id, skill_set_digest)
    REFERENCES session_skill_sets(workspace_id, digest)
    DEFERRABLE INITIALLY IMMEDIATE NOT VALID;
COMMENT ON COLUMN sessions.skill_set_digest IS 'The session_skill_sets row holding this session''s Skill folders; NULL: none, or still inline in skills.';

CREATE FUNCTION opengeni_private.forget_stale_session_skill_set_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT
AS $forget$
BEGIN
  NEW.skill_set_digest := NULL;
  RETURN NEW;
END
$forget$;

CREATE TRIGGER sessions_skill_set_stale_v1 BEFORE UPDATE OF skills ON sessions
  FOR EACH ROW
  WHEN (NEW.skills IS DISTINCT FROM OLD.skills
    AND NEW.skill_set_digest IS NOT NULL
    AND NEW.skill_set_digest IS NOT DISTINCT FROM OLD.skill_set_digest)
  EXECUTE FUNCTION opengeni_private.forget_stale_session_skill_set_v1();

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.forget_stale_session_skill_set_v1() SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
END
$pin$;

-- Trigger functions fire without EXECUTE; nobody calls them directly.
REVOKE ALL ON FUNCTION opengeni_private.forget_stale_session_skill_set_v1() FROM PUBLIC;
