-- deployment-mode: rolling
-- The answer of a call an agent made from code is read only while its turn
-- runs. A day after the turn has ended, the worker may move it to object
-- storage (docs/session-storage-lifecycle.md, "Answers of finished code calls").
-- This adds the files; 2298 lets a call name the one its answer is in.
--
-- Rolling: a new table that the previous release never touches, and one more
-- table for a trigger function that it already knows.
-- contract-step: the previous release is unaffected; every revoke is on what this file creates.

CREATE TABLE session_codemode_answer_files (
  id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  object_key text NOT NULL,
  bytes bigint,
  sha256 text,
  answers integer NOT NULL DEFAULT 0,
  answer_chars bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Read back from storage and compared with every row it was written from.
  compared_at timestamptz,
  -- From then on the answers are only here.
  moved_at timestamptz,
  expires_at timestamptz NOT NULL,
  -- Set when the chat's archive takes over: a database restored to before that
  -- still names the object, so it stays a while after this row is gone.
  keep_object_until timestamptz,
  CONSTRAINT session_codemode_answer_files_pkey PRIMARY KEY (id),
  CONSTRAINT session_codemode_answer_files_session_unique UNIQUE (session_id, id),
  CONSTRAINT session_codemode_answer_files_session_fk FOREIGN KEY (session_id)
    REFERENCES sessions(id) ON DELETE CASCADE,
  CONSTRAINT session_codemode_answer_files_key_check
    CHECK (octet_length(object_key) BETWEEN 1 AND 1024),
  CONSTRAINT session_codemode_answer_files_compared_check CHECK (
    (compared_at IS NULL AND moved_at IS NULL)
    OR (compared_at IS NOT NULL AND bytes > 0 AND sha256 ~ '^[0-9a-f]{64}$' AND answers > 0))
);
COMMENT ON TABLE session_codemode_answer_files IS 'Files in object storage with the answers of a chat''s finished code calls.';

CREATE INDEX session_codemode_answer_files_expires_idx ON session_codemode_answer_files (expires_at);

ALTER TABLE session_codemode_answer_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_codemode_answer_files FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_codemode_answer_files
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON session_codemode_answer_files AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE session_codemode_answer_files FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE session_codemode_answer_files FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_codemode_answer_files TO %I', application_role);
  END LOOP;
END
$grants$;

-- Whatever removes or replaces a file's row (its expiry, the chat's or the
-- workspace's deletion, a secret scrub, the archive that now holds the answers)
-- also queues the object itself, in the same transaction. The function that
-- queues a chat's archive files does it (1999), so the previous release already
-- knows it; for sessions it does what it did.
-- Deleting the chat or a scrub later ends a recovery window through sessions.
CREATE OR REPLACE FUNCTION opengeni_private.enqueue_session_archive_object_deletion()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

DECLARE
  queued_at timestamptz := clock_timestamp();
  due_at timestamptz := queued_at;
BEGIN
  IF TG_TABLE_NAME = 'session_codemode_answer_files' THEN
    IF TG_OP = 'UPDATE' AND NEW.object_key = OLD.object_key THEN RETURN OLD; END IF;
    INSERT INTO opengeni_private.session_archive_object_deletions
      (object_key, account_id, workspace_id, session_id, enqueued_at, delete_after)
    VALUES (OLD.object_key, OLD.account_id, OLD.workspace_id, OLD.session_id, queued_at,
      greatest(queued_at, OLD.keep_object_until))
    ON CONFLICT (object_key) DO NOTHING;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.content_archive_state = 'archived'
    AND NEW.content_archive_state IS NULL THEN
    -- Exactly 35 elapsed days, independent of the connection's time zone.
    due_at := queued_at + interval '840 hours';
  ELSE
    -- Erasure or scrub takes precedence over every prior restore. Never
    -- reset a worker's outstanding claim, retry count or enqueue timestamp.
    UPDATE opengeni_private.session_archive_object_deletions
    SET delete_after = queued_at
    WHERE workspace_id = OLD.workspace_id AND session_id = OLD.id
      AND account_id = OLD.account_id AND delete_after > queued_at;
    -- The scrub writer itself queues just the keys it replaced. Never
    -- enqueue unchanged objects still named by the current manifest.
    IF TG_OP = 'UPDATE' THEN RETURN OLD; END IF;
  END IF;

  INSERT INTO opengeni_private.session_archive_object_deletions
    (object_key, account_id, workspace_id, session_id, enqueued_at, delete_after)
  SELECT k, OLD.account_id, OLD.workspace_id, OLD.id, queued_at, due_at
  FROM jsonb_array_elements_text(OLD.content_archive->'objectKeys') AS keys(k)
  ON CONFLICT (object_key) DO NOTHING;
  RETURN OLD;
END;
END
$$;
CREATE TRIGGER session_codemode_answer_files_object_deletion
  AFTER DELETE OR UPDATE OF object_key ON session_codemode_answer_files
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.enqueue_session_archive_object_deletion();

-- 2298's list of work reads every chat's files under its maintenance claim.
DO $migration$
DECLARE
  owner_role name;
  capability text := pg_catalog.format('select:%I.session_codemode_answer_files', current_schema());
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON session_codemode_answer_files FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, capability);
END
$migration$;
