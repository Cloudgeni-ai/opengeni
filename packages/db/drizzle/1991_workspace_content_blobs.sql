-- deployment-mode: rolling
-- Workspace content blobs (docs/session-storage-lifecycle.md, "Workspace
-- content blobs"). Every attempt records its tool catalog, and every catalog
-- entry (a tool's name, description and input schema, several kilobytes each)
-- is stored in session_content_blobs once per session. A workspace's sessions
-- carry nearly the same catalog, so every new session stored the whole
-- catalog again (often over a thousand entries) and archiving it deleted the
-- copy, which made this table the largest source of row writes and
-- write-ahead log in the database.
--
-- Values now may live once per workspace in workspace_content_blobs, keyed by
-- the same digest. A session_content_blobs row whose value is NULL is a
-- reference: its value is the workspace's row with the same digest. Readers
-- resolve both forms, so the stored representation stays an implementation
-- detail and hydrated values are exactly the values that were written.
--
-- opengeni_private.workspace_content_garbage_candidates_v1(limit) lists, as
-- routing ids only, workspaces with shared values old enough to collect, the
-- least recently collected first. It reads every workspace's shared values,
-- so it opens a maintenance claim for its own operation, workspace_content,
-- as session_content_garbage_candidates_v1 does for session_content
-- (owner_rls_maintenance_definers, 1852). The registry (maintenance_claim_grants,
-- 1800) grants the operation only reading workspace_content_blobs, and the
-- table's owner-only zz_maintenance_claim_select policy admits exactly that
-- while the claim is open. Under an owner that bypasses row security
-- (production's) maintenance_claim_open writes nothing and the policy is never
-- evaluated; under one that doesn't (NOBYPASSRLS, FORCE RLS), FORCE RLS would
-- otherwise hide every workspace's values from it and nothing would ever be
-- collected.
--
-- opengeni_private.collect_workspace_content_garbage_v1(workspace, limit) runs
-- in that workspace's RLS context and deletes up to `limit` shared values that
-- no session_content_blobs row of the workspace names and that are older than
-- ten minutes. It needs no claim: its caller sets that workspace's scope and
-- no subject, which admits the owner to every session's references in the
-- workspace, private ones included, as collect_session_content_garbage_v1. Writers hold the
-- workspace's content lock shared from finding or storing a shared value until
-- they commit the reference to it, so the collector works in two steps, as the
-- session collector does since 1988:
--
-- 1. workspace_content_garbage_of_v1, without the lock, in one statement:
--    the shared values older than the cutoff that no reference names, up to
--    the batch. Every writer and reader keeps working meanwhile.
-- 2. Only when there are candidates: the lock, exclusively and only if free,
--    then delete_workspace_content_garbage_v1 deletes the candidates that
--    still have no reference. Under the lock every writer that referred to a
--    candidate after step 1 has committed, so its reference is seen and the
--    value stays. The re-check is one index probe per candidate, so the lock
--    is held for about as long as one batch's delete.
--
-- A workspace with nothing to collect never takes the lock.
-- 1992 indexes references (rows with a NULL value) by (workspace_id, digest):
-- the primary key leads with (workspace_id, session_id), so without it each
-- probe would read all of the workspace's blobs.
--
-- Expand step. Rolling: a new FORCE-RLS table the runtime may read and insert
-- (the previous release's forward-compatible posture evaluator accepts it),
-- dropping NOT NULL from session_content_blobs.value (no rows are read or
-- written; the previous release never writes or sees NULL), a new owner-only
-- private table, two definers the previous release never calls and two
-- owner-only helpers granted to no one. This
-- release reads shared values but never writes them; the next release, whose
-- previous release resolves references, stores catalog entries as
-- references. As 0937, 0978 and 1060 explain, the previous release rejects a
-- runtime EXECUTE grant on a definer it doesn't know, so this migration
-- grants nothing; the next release grants the collector with that change.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE workspace_content_blobs (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  digest text NOT NULL,
  value jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_content_blobs_pkey PRIMARY KEY (workspace_id, digest),
  CONSTRAINT workspace_content_blobs_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT workspace_content_blobs_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE workspace_content_blobs IS 'Content-addressed JSON values shared by a workspace''s sessions; session_content_blobs rows with a NULL value name them.';

ALTER TABLE workspace_content_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_content_blobs FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON workspace_content_blobs
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

-- The workspace_content maintenance claim reads every workspace's values (the
-- candidate finder below), as 1960 registered a claim's read for its table.
DO $workspace_content_claim$
DECLARE
  capability constant text :=
    pg_catalog.format('select:%I.%I', current_schema(), 'workspace_content_blobs');
  owner_role name;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  VALUES ('workspace_content', capability)
  ON CONFLICT DO NOTHING;
  EXECUTE pg_catalog.format(
    'CREATE POLICY zz_maintenance_claim_select ON workspace_content_blobs FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
    owner_role, capability);
END
$workspace_content_claim$;

REVOKE ALL ON TABLE workspace_content_blobs FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE workspace_content_blobs FROM %I', application_role);
    -- As session_content_blobs: the runtime never changes or deletes a value;
    -- the collector below deletes unreferenced ones.
    EXECUTE format('GRANT SELECT, INSERT ON TABLE workspace_content_blobs TO %I', application_role);
  END LOOP;
END $$;

ALTER TABLE session_content_blobs ALTER COLUMN value DROP NOT NULL;
COMMENT ON COLUMN session_content_blobs.value IS 'The value; NULL: the workspace_content_blobs row with the same workspace and digest holds it.';

CREATE TABLE opengeni_private.workspace_content_collections (
  data_schema text NOT NULL,
  workspace_id uuid NOT NULL,
  -- Every unreferenced shared value created before this was deleted.
  collected_before timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (data_schema, workspace_id)
);

REVOKE ALL ON TABLE opengeni_private.workspace_content_collections FROM PUBLIC;

DO $workspace_content_blob_collection$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.workspace_content_garbage_candidates_v1(p_limit integer)
    RETURNS TABLE(account_id uuid, workspace_id uuid)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    #variable_conflict use_column
    DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('workspace_content');
    BEGIN
      RETURN QUERY
      SELECT stored.account_id, stored.id
      FROM workspaces stored
      LEFT JOIN opengeni_private.workspace_content_collections collection
        ON collection.data_schema = %1$L AND collection.workspace_id = stored.id
      -- Sessions stop naming values when they are archived or deleted, which
      -- leaves no trace to wake on, so a workspace is revisited hourly.
      WHERE EXISTS (SELECT 1 FROM workspace_content_blobs shared
          WHERE shared.workspace_id = stored.id)
        AND (collection.workspace_id IS NULL
          OR collection.collected_before < pg_catalog.now() - interval '1 hour')
      ORDER BY collection.collected_before NULLS FIRST, stored.id
      LIMIT least(greatest(p_limit, 0), 1000);
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.workspace_content_garbage_of_v1(
      p_workspace_id uuid, p_account_id uuid, p_before timestamptz, p_limit integer)
    RETURNS text[]
    LANGUAGE sql
    STABLE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
      SELECT ARRAY(
        SELECT shared.digest
        FROM workspace_content_blobs shared
        WHERE shared.workspace_id = p_workspace_id
          AND shared.account_id = p_account_id
          AND shared.created_at < p_before
          AND NOT EXISTS (
            SELECT 1 FROM session_content_blobs ref
            WHERE ref.workspace_id = shared.workspace_id
              AND ref.digest = shared.digest
              AND ref.value IS NULL)
        ORDER BY shared.digest
        LIMIT least(greatest(p_limit, 1), 10000))
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.delete_workspace_content_garbage_v1(
      p_workspace_id uuid, p_before timestamptz, p_candidates text[])
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_deleted integer;
    BEGIN
      -- The caller holds the workspace's content lock exclusively, so every
      -- writer that referred to a candidate after it was chosen has committed.
      DELETE FROM workspace_content_blobs shared
      WHERE shared.workspace_id = p_workspace_id
        AND shared.digest = ANY(p_candidates)
        AND shared.created_at < p_before
        AND NOT EXISTS (
          SELECT 1 FROM session_content_blobs ref
          WHERE ref.workspace_id = shared.workspace_id
            AND ref.digest = shared.digest
            AND ref.value IS NULL);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      RETURN v_deleted;
    END
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.collect_workspace_content_garbage_v1(
      p_workspace_id uuid, p_limit integer)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_batch integer := least(greatest(p_limit, 1), 10000);
      v_before timestamptz := pg_catalog.now() - interval '10 minutes';
      v_candidates text[];
      v_count integer;
      v_deleted integer := 0;
    BEGIN
      IF p_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id() THEN
        RETURN 0;
      END IF;
      -- Without the lock: writers and readers keep working meanwhile.
      v_candidates := opengeni_private.workspace_content_garbage_of_v1(
        p_workspace_id, opengeni_private.current_account_id(), v_before, v_batch);
      v_count := coalesce(cardinality(v_candidates), 0);
      IF v_count > 0 THEN
        -- Writers hold this lock shared from finding or storing a value until
        -- the reference to it commits.
        IF NOT pg_try_advisory_xact_lock(
            hashtextextended('workspace-content-blobs:' || p_workspace_id::text, 0)) THEN
          RETURN 0;
        END IF;
        v_deleted := opengeni_private.delete_workspace_content_garbage_v1(
          p_workspace_id, v_before, v_candidates);
      END IF;
      -- Every unreferenced value older than the cutoff fit in this batch: the
      -- ones not deleted are referenced again.
      IF v_count < v_batch THEN
        INSERT INTO opengeni_private.workspace_content_collections AS collection
          (data_schema, workspace_id, collected_before)
        VALUES (%1$L, p_workspace_id, v_before)
        ON CONFLICT (data_schema, workspace_id) DO UPDATE
          SET collected_before = greatest(collection.collected_before, EXCLUDED.collected_before),
            updated_at = pg_catalog.now();
      END IF;
      RETURN v_deleted;
    END
    $body$
  $definition$, data_schema);
END
$workspace_content_blob_collection$;

REVOKE ALL ON FUNCTION opengeni_private.workspace_content_garbage_candidates_v1(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.collect_workspace_content_garbage_v1(uuid, integer)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.workspace_content_garbage_of_v1(
  uuid, uuid, timestamptz, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.delete_workspace_content_garbage_v1(
  uuid, timestamptz, text[]) FROM PUBLIC;
