-- deployment-mode: rolling
-- The answer of a call an agent made from code is read only while its turn
-- runs. A day after the turn has ended, the worker may move it to object
-- storage (docs/session-storage-lifecycle.md, "Answers of finished code calls").
-- This adds the files; 2293 lets a call name the one its answer is in.
--
-- Rolling: a new table that the previous release never touches.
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
-- also queues the object itself, in the same transaction.
DO $migration$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE FUNCTION opengeni_private.enqueue_codemode_answer_file_deletion()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $function$BEGIN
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
  due_at timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.object_key = OLD.object_key THEN RETURN NULL; END IF;
  -- The archive holds the answers now. A database restored to before that still
  -- names this file, so it keeps the window a replaced archive has (1999), but
  -- never longer than its own time. Deleting the chat or a scrub ends the window.
  IF TG_OP = 'DELETE' AND EXISTS (
    SELECT 1 FROM sessions S WHERE S.workspace_id = OLD.workspace_id AND S.id = OLD.session_id
      AND S.content_archive_state = 'archived'
  ) THEN
    due_at := greatest(due_at, least(OLD.expires_at, due_at + interval '840 hours'));
  END IF;
  INSERT INTO opengeni_private.session_archive_object_deletions
    (object_key, account_id, workspace_id, session_id, delete_after)
  VALUES (OLD.object_key, OLD.account_id, OLD.workspace_id, OLD.session_id, due_at)
  ON CONFLICT (object_key) DO NOTHING;
  RETURN NULL;
END;
END
$function$
$definition$, '{{schema}}', current_schema());
END
$migration$;
REVOKE ALL ON FUNCTION opengeni_private.enqueue_codemode_answer_file_deletion() FROM PUBLIC;
CREATE TRIGGER session_codemode_answer_files_object_deletion
  AFTER DELETE OR UPDATE OF object_key ON session_codemode_answer_files
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.enqueue_codemode_answer_file_deletion();

-- 2293's list of work reads every chat's files under its maintenance claim.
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
