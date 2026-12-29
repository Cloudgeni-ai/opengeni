-- deployment-mode: rolling
-- The retained-media reaper's claim expires recording excerpts by the
-- workspace's current recording retention.
--
-- This is the claim's latest definition (1852) with one more way for a ready
-- row to expire: a recording excerpt (its file is marked
-- read_through_session_id, 2057) whose ready_at plus its workspace's current
-- recordings.retention.audioDays (floored, clamped to 0..36500 days) has
-- passed. This is how a shorter setting, or 0, reaches excerpts already
-- kept; a longer or unset one changes nothing here, so an expiry stored when
-- an excerpt was cut is never extended (2057). Only workspaces that set
-- audioDays are read, through the workspace prefix of
-- retained_screenshot_artifacts_session_created_idx. Every other row is
-- claimed exactly as before.
--
-- CREATE OR REPLACE keeps the owner, ACL, signature and pinned path, so
-- runtime EXECUTE is unchanged; workspaces has no row security, and the
-- screenshot_maintenance claim already admits the owner to files. The claim
-- is one of the owner-only maintenance definers, so this migration is
-- replayed with them (owner-rls-maintenance-definers-postgres.test.ts) and
-- must leave the routine as it is whenever it runs again.
--
-- Rolling: the previous release never writes the marker, so every row it
-- writes is claimed exactly as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $retained_media_claim$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.claim_retained_screenshot_maintenance(p_pending_grace_ms bigint, p_claim_timeout_ms bigint, p_limit integer)
 RETURNS TABLE(action text, claim_id uuid, artifact_id uuid, account_id uuid, workspace_id uuid, session_id uuid, object_key text, media_type text, size_bytes bigint, sha256 text, width integer, height integer, retention_expires_at timestamp with time zone, cleanup_reason text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid := opengeni_private.maintenance_claim_open('screenshot_maintenance');
BEGIN
  RETURN QUERY
      WITH candidates AS (
        SELECT
          A.artifact_id,
          gen_random_uuid() AS claim_id,
          CASE
            WHEN A.status IN ('pending', 'reconciling') THEN 'reconcile'
            ELSE 'delete'
          END AS action,
          CASE
            WHEN A.status = 'ready' THEN 'expired'
            WHEN A.status IN ('cleanup_queued', 'cleanup_pending')
              THEN coalesce(A.cleanup_reason, 'orphaned')
            ELSE NULL
          END AS cleanup_reason
        FROM {{schema}}.retained_screenshot_artifacts A
        WHERE
          (A.status = 'ready' AND A.retention_expires_at <= clock_timestamp())
          OR (
            A.status = 'ready'
            AND A.artifact_id IN (
              SELECT E.artifact_id
              FROM {{schema}}.workspaces W
              JOIN {{schema}}.retained_screenshot_artifacts E
                ON E.workspace_id = W.id
               AND E.account_id = W.account_id
              JOIN {{schema}}.files F
                ON F.workspace_id = E.workspace_id
               AND F.id = E.artifact_id
              WHERE jsonb_typeof(W.settings #> '{recordings,retention,audioDays}') = 'number'
                AND E.status = 'ready'
                AND coalesce(E.ready_at, E.created_at) + make_interval(days => least(greatest(
                  floor((W.settings #>> '{recordings,retention,audioDays}')::numeric), 0), 36500)::integer)
                  <= clock_timestamp()
                AND F.read_through_session_id IS NOT NULL
            )
          )
          OR A.status = 'cleanup_queued'
          OR (
            A.status = 'pending'
            AND A.updated_at <= clock_timestamp() - (
              greatest(p_pending_grace_ms, 0)::double precision * interval '1 millisecond'
            )
          )
          OR (
            A.status IN ('reconciling', 'cleanup_pending')
            AND A.maintenance_claimed_at <= clock_timestamp() - (
              greatest(p_claim_timeout_ms, 0)::double precision * interval '1 millisecond'
            )
          )
        ORDER BY A.maintenance_claimed_at NULLS FIRST, A.retention_expires_at, A.artifact_id
        LIMIT least(greatest(p_limit, 0), 1000)
        FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE {{schema}}.retained_screenshot_artifacts A
        SET
          status = CASE WHEN C.action = 'reconcile' THEN 'reconciling' ELSE 'cleanup_pending' END,
          cleanup_reason = C.cleanup_reason,
          maintenance_claim_id = C.claim_id,
          maintenance_claimed_at = clock_timestamp(),
          updated_at = clock_timestamp()
        FROM candidates C
        WHERE A.artifact_id = C.artifact_id
        RETURNING A.*, C.action, C.claim_id
      )
      SELECT C.action, C.claim_id, C.artifact_id, C.account_id, C.workspace_id, C.session_id,
        F.object_key, C.media_type, C.size_bytes, C.sha256, C.width, C.height,
        C.retention_expires_at, C.cleanup_reason
      FROM claimed C
      JOIN {{schema}}.files F
        ON F.workspace_id = C.workspace_id
       AND F.id = C.artifact_id;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END
$body$;
$definition$, '{{schema}}', data_schema);
END $retained_media_claim$;
