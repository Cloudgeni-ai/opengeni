-- deployment-mode: rolling
-- `make_room_for_retained_screenshot` runs for almost every new image of a
-- workspace whose quota is full, while its caller holds the chat's write rows
-- and the workspace's quota row. Since 2057 its order matched no index, so
-- each call read and sorted every image the workspace keeps to queue one of
-- them. With 140,000 images that took 390 ms and 100,000 buffers.
--
-- It now takes the images one by one from the index 2164 builds, in the same
-- order: by expiry, and one without an expiry as if it expired 30 days after
-- it was ready. The 30 days are counted in UTC so that the index expression is
-- immutable; the function must repeat that expression exactly to use the
-- index. Each step starts after the image before it, so an image another
-- transaction has locked is passed over once, as before, and images already
-- queued in this call are not read again. Nothing else changes: the same
-- images leave, and CREATE OR REPLACE keeps the owner, ACL and signature.
--
-- The older index on (workspace_id, retention_expires_at, artifact_id) served
-- only the order before 2057.
-- contract-step: only make_room_for_retained_screenshot used the dropped
-- index, and this file replaces that function in the same transaction
SET LOCAL lock_timeout = '5s';

DO $retained_media_eviction$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.make_room_for_retained_screenshot(p_account_id uuid, p_workspace_id uuid, p_needed_bytes bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE
      leaving bigint;
      candidate record;
      after_leaves_at timestamptz := '-infinity';
      after_artifact_id uuid := '00000000-0000-0000-0000-000000000000';
    BEGIN
      -- The quota is workspace-wide, so eviction sees every image of the
      -- workspace regardless of session visibility. The caller must already
      -- be scoped to that workspace; nothing about the rows is returned.
      IF NOT opengeni_private.workspace_rls_visible(p_account_id, p_workspace_id) THEN
        RAISE EXCEPTION 'retained screenshot workspace is not in scope' USING ERRCODE = '42501';
      END IF;
      SELECT coalesce(sum(A.size_bytes), 0)::bigint INTO leaving
      FROM {{schema}}.retained_screenshot_artifacts A
      WHERE A.account_id = p_account_id
        AND A.workspace_id = p_workspace_id
        AND A.status IN ('cleanup_queued', 'cleanup_pending');
      WHILE leaving < p_needed_bytes LOOP
        SELECT A.artifact_id, A.size_bytes,
          coalesce(
            A.retention_expires_at,
            (coalesce(A.ready_at, A.created_at) AT TIME ZONE 'UTC' + interval '30 days') AT TIME ZONE 'UTC'
          ) AS leaves_at
        INTO candidate
        FROM {{schema}}.retained_screenshot_artifacts A
        WHERE A.account_id = p_account_id
          AND A.workspace_id = p_workspace_id
          AND A.status = 'ready'
          AND (
            coalesce(
              A.retention_expires_at,
              (coalesce(A.ready_at, A.created_at) AT TIME ZONE 'UTC' + interval '30 days') AT TIME ZONE 'UTC'
            ),
            A.artifact_id
          ) > (after_leaves_at, after_artifact_id)
        ORDER BY coalesce(
            A.retention_expires_at,
            (coalesce(A.ready_at, A.created_at) AT TIME ZONE 'UTC' + interval '30 days') AT TIME ZONE 'UTC'
          ),
          A.artifact_id
        LIMIT 1
        FOR UPDATE SKIP LOCKED;
        EXIT WHEN NOT FOUND;
        UPDATE {{schema}}.retained_screenshot_artifacts
        SET status = 'cleanup_queued',
          cleanup_reason = 'evicted',
          updated_at = clock_timestamp()
        WHERE artifact_id = candidate.artifact_id;
        leaving := leaving + candidate.size_bytes;
        after_leaves_at := candidate.leaves_at;
        after_artifact_id := candidate.artifact_id;
      END LOOP;
      RETURN leaving;
    END;
$body$;
$definition$, '{{schema}}', data_schema);
END $retained_media_eviction$;

DROP INDEX IF EXISTS retained_screenshot_artifacts_workspace_ready_age_idx;
