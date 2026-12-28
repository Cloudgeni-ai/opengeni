-- deployment-mode: rolling
-- Arguments and results of tool calls are most of what old chats take in
-- PostgreSQL, and two weeks later hardly anyone reads them in full. The worker
-- may then move the large ones to object storage (docs/session-storage-lifecycle.md,
-- "Old tool calls"). This adds the files, how far each chat has been stored, and
-- the list of chats with work. Nothing moves until a deployment turns that on.
--
-- Rolling: new tables that the previous release never touches, one more table for
-- a trigger function that it already knows, and a function that the runtime may
-- not call until a later release or an operator grants it. session_events itself
-- is not changed: a shortened event names its file inside its own payload.
-- contract-step: the previous release is unaffected; every revoke is on what this file creates.

CREATE TABLE session_tool_call_files (
  id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  object_key text NOT NULL,
  first_sequence integer NOT NULL,
  last_sequence integer NOT NULL,
  calls integer NOT NULL DEFAULT 0,
  call_chars bigint NOT NULL DEFAULT 0,
  bytes bigint,
  sha256 text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Read back from storage and compared with every event it was written from.
  compared_at timestamptz,
  -- From then on the full payloads are only here.
  moved_at timestamptz,
  -- When a reader last had them put back in the rows. They then stay as long as new ones.
  put_back_at timestamptz,
  CONSTRAINT session_tool_call_files_pkey PRIMARY KEY (id),
  CONSTRAINT session_tool_call_files_session_id_id_key UNIQUE (session_id, id),
  CONSTRAINT session_tool_call_files_session_fk FOREIGN KEY (session_id)
    REFERENCES sessions(id) ON DELETE CASCADE,
  CONSTRAINT session_tool_call_files_key_check
    CHECK (octet_length(object_key) BETWEEN 1 AND 1024),
  CONSTRAINT session_tool_call_files_range_check CHECK (first_sequence <= last_sequence),
  CONSTRAINT session_tool_call_files_compared_check CHECK (
    (compared_at IS NULL AND moved_at IS NULL)
    OR (compared_at IS NOT NULL AND bytes > 0 AND sha256 ~ '^[0-9a-f]{64}$' AND calls > 0))
);
COMMENT ON TABLE session_tool_call_files IS 'Files in object storage with large arguments and results of old tool calls.';
CREATE INDEX session_tool_call_files_session_idx ON session_tool_call_files (session_id, first_sequence);
CREATE INDEX session_tool_call_files_unmoved_idx ON session_tool_call_files (created_at) WHERE moved_at IS NULL;

CREATE TABLE session_tool_call_storage (
  session_id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  -- Every large tool call event up to here is in a file, or stays for good.
  stored_through integer NOT NULL DEFAULT 0,
  -- Nothing to do before then.
  check_after timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- When a reader last had payloads put back in the rows, for a secret scrub.
  put_back_at timestamptz,
  CONSTRAINT session_tool_call_storage_pkey PRIMARY KEY (session_id),
  CONSTRAINT session_tool_call_storage_session_fk FOREIGN KEY (session_id)
    REFERENCES sessions(id) ON DELETE CASCADE
);
COMMENT ON TABLE session_tool_call_storage IS 'How far a chat''s old tool calls have been written to files.';

ALTER TABLE session_tool_call_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_tool_call_files FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_tool_call_files
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON session_tool_call_files AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

ALTER TABLE session_tool_call_storage ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_tool_call_storage FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_tool_call_storage
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON session_tool_call_storage AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE session_tool_call_files, session_tool_call_storage FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE session_tool_call_files, session_tool_call_storage FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_tool_call_files, session_tool_call_storage TO %I', application_role);
  END LOOP;
END
$grants$;

DO $migration$
DECLARE
  owner_role name;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON session_tool_call_files FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, pg_catalog.format('select:%I.session_tool_call_files', current_schema()));
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON session_tool_call_storage FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, pg_catalog.format('select:%I.session_tool_call_storage', current_schema()));
END
$migration$;

-- As 2303, with one more table whose files are queued: whatever removes or
-- replaces a file's row also queues its object, in the same transaction.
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
  IF TG_TABLE_NAME IN (
    'session_codemode_answer_files', 'session_event_files', 'session_history_files',
    'session_tool_call_files'
  ) THEN
    IF TG_OP = 'UPDATE' AND NEW.object_key = OLD.object_key THEN RETURN OLD; END IF;
    IF TG_TABLE_NAME = 'session_codemode_answer_files' THEN
      due_at := greatest(queued_at, OLD.keep_object_until);
    END IF;
    INSERT INTO opengeni_private.session_archive_object_deletions
      (object_key, account_id, workspace_id, session_id, enqueued_at, delete_after)
    VALUES (OLD.object_key, OLD.account_id, OLD.workspace_id, OLD.session_id, queued_at, due_at)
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
CREATE TRIGGER session_tool_call_files_object_deletion
  AFTER DELETE OR UPDATE OF object_key ON session_tool_call_files
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.enqueue_session_archive_object_deletion();

DO $migration$
DECLARE
  data_schema constant text := current_schema();
BEGIN
  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  SELECT 'session_tool_call_files', pg_catalog.format(granted.kind || ':%I.' || granted.relation, data_schema)
  FROM (VALUES ('select', 'sessions'), ('visibility', 'sessions'),
    ('select', 'session_tool_call_files'), ('select', 'session_tool_call_storage')
  ) granted(kind, relation)
  ON CONFLICT DO NOTHING;

  -- Chats with something to do, the longest waiting first, ids only: live and
  -- archived ones older than p_before (when given) that are due a look, compared
  -- files to move (p_move) that no reader had put back since p_before, and
  -- files whose writer never finished.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.list_session_tool_call_file_work_v1(
      p_before timestamptz, p_move boolean, p_skip uuid[], p_limit integer)
    RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    SET plan_cache_mode TO 'force_custom_plan'
    SET jit TO 'off'
    AS $body$
    #variable_conflict use_column
    DECLARE
      maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_tool_call_files');
    BEGIN
      RETURN QUERY
      WITH waiting AS (
        SELECT S.account_id, S.workspace_id, S.id AS session_id,
            coalesce(P.check_after, S.created_at) AS since
          FROM sessions S
          LEFT JOIN session_tool_call_storage P ON P.session_id = S.id
          WHERE S.created_at < p_before
            AND (S.content_archive_state IS NULL OR S.content_archive_state = 'archived')
            AND S.id <> ALL (coalesce(p_skip, '{}'))
            AND (P.session_id IS NULL OR P.check_after <= clock_timestamp())
        UNION ALL
        SELECT F.account_id, F.workspace_id, F.session_id, F.created_at
          FROM session_tool_call_files F
          JOIN sessions S ON S.id = F.session_id
          WHERE F.moved_at IS NULL AND F.session_id <> ALL (coalesce(p_skip, '{}'))
            AND ((F.compared_at IS NULL AND F.created_at < clock_timestamp() - interval '2 hours')
              OR (p_move AND F.compared_at IS NOT NULL
                AND (F.put_back_at IS NULL OR F.put_back_at < p_before)
                AND (S.content_archive_state IS NULL OR S.content_archive_state = 'archived')))
      )
      SELECT W.account_id, W.workspace_id, W.session_id
      FROM waiting W
      GROUP BY W.account_id, W.workspace_id, W.session_id
      ORDER BY min(W.since), W.session_id
      LIMIT least(greatest(p_limit, 0), 10000);
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
    $body$
  $definition$, data_schema);
  REVOKE ALL ON FUNCTION opengeni_private.list_session_tool_call_file_work_v1(timestamptz, boolean, uuid[], integer) FROM PUBLIC;
END
$migration$;
