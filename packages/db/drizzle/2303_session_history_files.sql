-- deployment-mode: rolling
-- Model history that a compaction or /clear replaced is no longer sent to the
-- model, and two weeks later hardly anything reads it. The worker may then move
-- its large items to object storage (docs/session-storage-lifecycle.md, "Old
-- model history"). This adds the files, how far each chat has been stored, the
-- list of chats with work, and a fork that asks for moved items instead of
-- copying what is left of them. Nothing moves until a deployment turns that on.
--
-- Rolling: new tables and a nullable column that the previous release never
-- touches, one more table for a trigger function that it already knows, a fork
-- that does the same as before while nothing has moved, and a function that the
-- runtime may not call until a later release or an operator grants it. 2305
-- validates the new constraints.
-- contract-step: the previous release is unaffected; every revoke is on what this file creates.

CREATE TABLE session_history_files (
  id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  object_key text NOT NULL,
  first_position numeric NOT NULL,
  last_position numeric NOT NULL,
  items integer NOT NULL DEFAULT 0,
  item_chars bigint NOT NULL DEFAULT 0,
  bytes bigint,
  sha256 text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Read back from storage and compared with every item it was written from.
  compared_at timestamptz,
  -- From then on the items are only here.
  moved_at timestamptz,
  -- When a fork last had the items put back in their rows, where they then stay a while.
  put_back_at timestamptz,
  CONSTRAINT session_history_files_pkey PRIMARY KEY (id),
  CONSTRAINT session_history_files_session_id_id_key UNIQUE (session_id, id),
  CONSTRAINT session_history_files_session_fk FOREIGN KEY (session_id)
    REFERENCES sessions(id) ON DELETE CASCADE,
  CONSTRAINT session_history_files_key_check
    CHECK (octet_length(object_key) BETWEEN 1 AND 1024),
  CONSTRAINT session_history_files_range_check CHECK (first_position <= last_position),
  CONSTRAINT session_history_files_compared_check CHECK (
    (compared_at IS NULL AND moved_at IS NULL)
    OR (compared_at IS NOT NULL AND bytes > 0 AND sha256 ~ '^[0-9a-f]{64}$' AND items > 0))
);
COMMENT ON TABLE session_history_files IS 'Files in object storage with old model history of live chats.';
CREATE INDEX session_history_files_session_idx ON session_history_files (session_id, first_position);
CREATE INDEX session_history_files_unmoved_idx ON session_history_files (created_at) WHERE moved_at IS NULL;

CREATE TABLE session_history_storage (
  session_id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  -- Every large old item up to here is in a file, or stays for good.
  stored_through numeric NOT NULL DEFAULT -1,
  -- Nothing to do before then.
  check_after timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- When a fork last had moved items put back in the rows, for a secret scrub.
  put_back_at timestamptz,
  CONSTRAINT session_history_storage_pkey PRIMARY KEY (session_id),
  CONSTRAINT session_history_storage_session_fk FOREIGN KEY (session_id)
    REFERENCES sessions(id) ON DELETE CASCADE
);
COMMENT ON TABLE session_history_storage IS 'How far a chat''s old model history has been written to files.';

ALTER TABLE session_history_items
  ADD COLUMN item_file_id uuid,
  ADD CONSTRAINT session_history_items_item_file_fk FOREIGN KEY (session_id, item_file_id)
    REFERENCES session_history_files(session_id, id)
    -- Deleting a chat removes both, in either order.
    DEFERRABLE INITIALLY DEFERRED NOT VALID,
  -- What the model reads never waits for object storage.
  ADD CONSTRAINT session_history_items_item_file_check
    CHECK (item_file_id IS NULL OR NOT active) NOT VALID;
COMMENT ON COLUMN session_history_items.item_file_id IS
  'The file that alone holds this item. item_ordered then keeps only what identifies it.';

ALTER TABLE session_history_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_history_files FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_history_files
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON session_history_files AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

ALTER TABLE session_history_storage ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_history_storage FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_history_storage
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON session_history_storage AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE session_history_files, session_history_storage FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE session_history_files, session_history_storage FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_history_files, session_history_storage TO %I', application_role);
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
    'CREATE POLICY zz_maintenance_claim_select ON session_history_files FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, pg_catalog.format('select:%I.session_history_files', current_schema()));
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON session_history_storage FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, pg_catalog.format('select:%I.session_history_storage', current_schema()));
END
$migration$;

-- As 2302, with one more table whose files are queued: whatever removes or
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
    'session_codemode_answer_files', 'session_event_files', 'session_history_files'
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
CREATE TRIGGER session_history_files_object_deletion
  AFTER DELETE OR UPDATE OF object_key ON session_history_files
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.enqueue_session_archive_object_deletion();

DO $migration$
DECLARE
  data_schema constant text := current_schema();
BEGIN
  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  SELECT 'session_history_files', pg_catalog.format(granted.kind || ':%I.' || granted.relation, data_schema)
  FROM (VALUES ('select', 'sessions'), ('visibility', 'sessions'),
    ('select', 'session_history_files'), ('select', 'session_history_storage')
  ) granted(kind, relation)
  ON CONFLICT DO NOTHING;

  -- Chats with something to do, the longest waiting first, ids only: live ones
  -- older than p_before (when given) that are due a look and never need their
  -- old history again (not remote_v2), compared files to move
  -- (p_move), and files whose writer never finished.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.list_session_history_file_work_v1(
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
      maintenance_claim uuid := opengeni_private.maintenance_claim_open('session_history_files');
    BEGIN
      RETURN QUERY
      WITH waiting AS (
        SELECT S.account_id, S.workspace_id, S.id AS session_id,
            coalesce(P.check_after, S.created_at) AS since
          FROM sessions S
          LEFT JOIN session_history_storage P ON P.session_id = S.id
          WHERE S.created_at < p_before AND S.content_archive_state IS NULL
            AND S.codex_compaction_mode IS DISTINCT FROM 'remote_v2'
            AND S.id <> ALL (coalesce(p_skip, '{}'))
            AND (P.session_id IS NULL OR P.check_after <= clock_timestamp())
        UNION ALL
        SELECT F.account_id, F.workspace_id, F.session_id, F.created_at
          FROM session_history_files F
          JOIN sessions S ON S.id = F.session_id
          WHERE F.moved_at IS NULL AND F.session_id <> ALL (coalesce(p_skip, '{}'))
            AND ((F.compared_at IS NULL AND F.created_at < clock_timestamp() - interval '2 hours')
              OR (p_move AND F.compared_at IS NOT NULL AND S.content_archive_state IS NULL
                AND (F.put_back_at IS NULL OR F.put_back_at < p_before)))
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
  REVOKE ALL ON FUNCTION opengeni_private.list_session_history_file_work_v1(timestamptz, boolean, uuid[], integer) FROM PUBLIC;
END
$migration$;

-- A fork copies rows inside the database, which can't read object storage. So it
-- names the files that hold rows it needs, and the application puts those items
-- back and forks again. Everything else in the routine is as in 2281.
DO $fork_names_files$
DECLARE
  target constant regprocedure :=
    'opengeni_private.copy_session_fork_history(uuid,uuid,uuid,uuid,uuid)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(target);
  edit record;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ($text$  copy_claim uuid;
$text$, $text$  stored_in text;
$text$),
      -- The boundary is found by comparing texts in the selected message's turn.
      ($text$  -- One statement, one snapshot.$text$, $text$  SELECT string_agg(DISTINCT history.item_file_id::text, ',') INTO stored_in
  FROM session_events event
  JOIN session_history_items history
    ON history.account_id = event.account_id AND history.workspace_id = event.workspace_id
    AND history.session_id = event.session_id AND history.turn_id = event.turn_id
  WHERE event.account_id = p_account_id AND event.workspace_id = p_source_workspace_id
    AND event.session_id = p_source_session_id AND event.id = p_source_event_id
    AND history.item_file_id IS NOT NULL;
  IF stored_in IS NOT NULL THEN
    RAISE EXCEPTION 'session fork needs stored history' USING ERRCODE = 'OGF04', DETAIL = stored_in;
  END IF;
$text$),
      ($text$  -- The new chat's row comes later in this transaction.$text$, $text$  SELECT string_agg(DISTINCT history.item_file_id::text, ',') INTO stored_in
  FROM session_history_items history
  WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
    AND history.session_id = p_source_session_id AND history.item_file_id IS NOT NULL
    AND history.position >= segment_start AND history.position <= boundary_position;
  IF stored_in IS NOT NULL THEN
    RAISE EXCEPTION 'session fork needs stored history' USING ERRCODE = 'OGF04', DETAIL = stored_in;
  END IF;

$text$)
    ) AS edits(before_text, new_text)
  LOOP
    IF pg_catalog.array_length(pg_catalog.string_to_array(definition, edit.before_text), 1) <> 2 THEN
      RAISE EXCEPTION 'Unexpected fork routine %: %', target, edit.before_text;
    END IF;
    definition := pg_catalog.replace(definition, edit.before_text, edit.new_text || edit.before_text);
  END LOOP;
  EXECUTE definition;
END
$fork_names_files$;
