-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: ADD COLUMN, CREATE TRIGGER and CREATE POLICY take this table's locks anyway and only change the catalog; taking ACCESS EXCLUSIVE once up front waits at most five seconds instead of upgrading locks
-- The session content collector stops expanding every tool catalog of a
-- session (docs/session-storage-lifecycle.md, "Collecting unreferenced
-- blobs").
--
-- session_content_garbage_of_v1 (1988) unions the entry digests of every
-- tool catalog of the session to find the blobs nothing names. A catalog
-- names one blob per tool (hundreds), and nearly every attempt of a session
-- carries the same catalog, so on a long session the collector detoasted and
-- expanded the same list once per attempt (thousands of times hundreds of
-- digests) on every pass, and each new model request makes the session a
-- candidate again.
--
-- * session_attempt_tool_catalogs.entry_set_digest: the SHA-256 of the
--   row's content_refs->'entries' array (its jsonb text form, which is
--   canonical), else NULL. Rows with the same key name exactly the same
--   digests.
-- * A BEFORE trigger derives it on every insert and on every update of
--   content_refs or of itself, so no writer sets it and it can never disagree
--   with the entries it summarizes.
-- * The collector expands one catalog per distinct key and every catalog
--   without one, so a session costs its distinct catalogs, not its attempts.
--   Its result is unchanged: a key stands for exactly the entries it was
--   derived from. The delete step (delete_session_content_garbage_v1) reads
--   only rows that changed since and stays as it is.
--
-- Existing rows are filled by 2052 in small batches while writers continue,
-- through 2051's helper index, the owner-only policy below and 2050's read
-- arm on sessions; 2053 and 2054 drop them. Until a row is filled, the
-- collector expands it as before. ADD COLUMN without a default rewrites
-- nothing, so the table lock lasts as long as the catalog update.
--
-- Rolling: the previous release neither names nor reads the column, and its
-- inserts are filled by the trigger. The trigger function is SECURITY
-- INVOKER, so readiness checks of the previous release accept it. The
-- collector keeps its signature, owner and grants (none).
SET LOCAL lock_timeout = '5s';

LOCK TABLE session_attempt_tool_catalogs IN ACCESS EXCLUSIVE MODE;

ALTER TABLE session_attempt_tool_catalogs ADD COLUMN IF NOT EXISTS entry_set_digest bytea;
COMMENT ON COLUMN session_attempt_tool_catalogs.entry_set_digest IS 'SHA-256 of content_refs->''entries'' (jsonb text), or NULL; derived by trigger, never written directly.';

CREATE FUNCTION derive_session_attempt_tool_catalog_entry_set_digest() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.entry_set_digest := CASE
    WHEN jsonb_typeof(NEW.content_refs -> 'entries') = 'array'
    THEN sha256(convert_to((NEW.content_refs -> 'entries')::text, 'UTF8'))
  END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION derive_session_attempt_tool_catalog_entry_set_digest() FROM PUBLIC;
CREATE TRIGGER session_attempt_tool_catalogs_entry_set_digest
  BEFORE INSERT OR UPDATE OF content_refs, entry_set_digest ON session_attempt_tool_catalogs
  FOR EACH ROW EXECUTE FUNCTION derive_session_attempt_tool_catalog_entry_set_digest();

-- 2052's batches read and write session_attempt_tool_catalogs as the
-- migration owner, which FORCE RLS otherwise binds to the GUC-scoped
-- workspace policy. Only the exact table owner with the transaction-local
-- capability migrate.ts sets for that file passes; the application role never
-- does. Dropped by 2054.
CREATE POLICY session_attempt_tool_catalogs_entry_set_backfill ON session_attempt_tool_catalogs
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'session_attempt_tool_catalogs'::regclass)
    AND pg_catalog.current_setting('opengeni.tool_catalog_entry_set_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'session_attempt_tool_catalogs'::regclass)
    AND pg_catalog.current_setting('opengeni.tool_catalog_entry_set_backfill', true) = '1'
  );

DO $tool_catalog_entry_sets$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.session_content_garbage_of_v1(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz, p_limit integer,
      OUT candidates text[], OUT seen_snapshots jsonb, OUT seen_catalogs jsonb)
    LANGUAGE sql
    STABLE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
      WITH catalog_set AS MATERIALIZED (
        -- One catalog per distinct entry list: rows with the same key name
        -- the same digests, so the others are not detoasted or expanded.
        SELECT DISTINCT ON (catalog_row.entry_set_digest) catalog_row.attempt_id
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = p_workspace_id
          AND catalog_row.session_id = p_session_id
          AND catalog_row.entry_set_digest IS NOT NULL
        ORDER BY catalog_row.entry_set_digest, catalog_row.attempt_id
      ), referenced AS (
        SELECT ref.digest
        FROM session_attempt_model_context_snapshots snapshot_row
        CROSS JOIN LATERAL (
          SELECT snapshot_row.content_refs->>'instructions'
          UNION ALL SELECT snapshot_row.content_refs->>'layers'
          UNION ALL SELECT snapshot_row.content_refs->>'tools'
          UNION ALL SELECT snapshot_row.content_refs->>'skills'
          UNION ALL SELECT jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(snapshot_row.content_refs->'body') = 'array'
              THEN snapshot_row.content_refs->'body' ELSE '[]'::jsonb END)
        ) AS ref(digest)
        WHERE snapshot_row.workspace_id = p_workspace_id
          AND snapshot_row.session_id = p_session_id
          AND snapshot_row.content_refs IS NOT NULL
        UNION
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(catalog_row.content_refs->'entries') = 'array'
            THEN catalog_row.content_refs->'entries' ELSE '[]'::jsonb END)
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = p_workspace_id
          AND catalog_row.session_id = p_session_id
          AND catalog_row.content_refs IS NOT NULL
          AND (catalog_row.entry_set_digest IS NULL
            OR catalog_row.attempt_id IN (SELECT catalog_set.attempt_id FROM catalog_set))
      )
      SELECT
        ARRAY(
          SELECT blob.digest
          FROM session_content_blobs blob
          WHERE blob.workspace_id = p_workspace_id
            AND blob.session_id = p_session_id
            AND blob.created_at < p_before
            AND NOT EXISTS (SELECT 1 FROM referenced WHERE referenced.digest = blob.digest)
          LIMIT least(greatest(p_limit, 1), 10000)
        ),
        (SELECT coalesce(jsonb_object_agg(snapshot_row.attempt_id::text, snapshot_row.xmin::text),
            '{}'::jsonb)
          FROM session_attempt_model_context_snapshots snapshot_row
          WHERE snapshot_row.workspace_id = p_workspace_id
            AND snapshot_row.session_id = p_session_id),
        (SELECT coalesce(jsonb_object_agg(catalog_row.attempt_id::text, catalog_row.xmin::text),
            '{}'::jsonb)
          FROM session_attempt_tool_catalogs catalog_row
          WHERE catalog_row.workspace_id = p_workspace_id
            AND catalog_row.session_id = p_session_id)
    $body$
  $definition$, data_schema);
END
$tool_catalog_entry_sets$;
