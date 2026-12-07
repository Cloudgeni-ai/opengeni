-- deployment-mode: rolling
-- PDF export of documents and presentations.
--
-- A PDF export is two jobs in editable_artifact_materialization_jobs: the
-- ordinary DOCX/PPTX job that the isolated materializer runs, and a PDF job
-- that names it in the new source_job_id column. The control worker converts
-- the materializer's verified Office file to PDF with the LibreOffice already
-- in its image, through the same opengeni_artifact_materializer identity and
-- the existing renew/succeed/fail routines.
--
-- Rolling:
--   * source_job_id is a new nullable column; existing rows and every insert by
--     the previous release leave it NULL, which the new check accepts.
--   * The materializer's claim keeps its signature, result and grants and now
--     skips conversion jobs, so a previous-release materializer never claims a
--     PDF job it cannot run (CREATE OR REPLACE keeps the owner and ACL).
--   * claim_editable_artifact_conversions is new and revoked from PUBLIC;
--     db:provision-roles grants it only to the materializer role. Previous
--     binaries neither call nor declare it, and an unknown definer nobody else
--     may execute passes their runtime posture.
--   * The previous API never enqueues a PDF job, so conversion jobs exist only
--     once a new API offers PDF.
SET LOCAL lock_timeout = '5s';

ALTER TABLE editable_artifact_materialization_jobs
  ADD COLUMN source_job_id text;

ALTER TABLE editable_artifact_materialization_jobs
  ADD CONSTRAINT editable_artifact_materialization_jobs_source_chk CHECK (
    source_job_id IS NULL OR (
      format = 'pdf'
      AND source_job_id ~ '^[0-9a-f]{32}$'
      AND source_job_id !~ '^0+$'
      AND source_job_id <> id
    )
  ) NOT VALID;
-- Validated in 1859, outside this file's ACCESS EXCLUSIVE lock. NOT VALID
-- still checks every insert and update from here on.

-- A job's source is fixed at insert. Only the owner-run routines update jobs
-- and none of them sets this column; the guard keeps it that way.
CREATE FUNCTION opengeni_private.guard_editable_artifact_materialization_source() RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  RAISE EXCEPTION 'materialization job source is immutable' USING ERRCODE = '23514';
END;
$function$;

REVOKE ALL ON FUNCTION opengeni_private.guard_editable_artifact_materialization_source() FROM PUBLIC;

CREATE TRIGGER editable_artifact_materialization_jobs_source_guard
  BEFORE UPDATE OF source_job_id ON editable_artifact_materialization_jobs
  FOR EACH ROW
  WHEN (OLD.source_job_id IS DISTINCT FROM NEW.source_job_id)
  EXECUTE FUNCTION opengeni_private.guard_editable_artifact_materialization_source();

-- 1710's claim, unchanged except that conversion jobs (source_job_id set)
-- are left to claim_editable_artifact_conversions.
CREATE OR REPLACE FUNCTION opengeni_private.claim_editable_artifact_materializations(p_owner text, p_lease_duration_ms integer, p_limit integer, p_data_schema name)
 RETURNS TABLE(account_id uuid, workspace_id uuid, artifact_id text, job_id text, version_id text, modality text, input_snapshot_id text, target_head_sequence bigint, state_hash text, source_object_reference text, source_byte_size bigint, source_content_hash text, source_mime_type text, model_schema_version integer, operation_protocol_version integer, snapshot_protocol_version integer, format text, codec_id text, normalized_options text, options_hash text, codec_version text, kernel_version text, font_registry_hash text, policy_hash text, attempt_count integer, lease_owner text, lease_expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE data_schema name;
  due boolean;
BEGIN
  IF p_owner IS NULL OR pg_catalog.octet_length(p_owner) NOT BETWEEN 1 AND 256
    OR p_owner <> pg_catalog.btrim(p_owner)
    OR p_lease_duration_ms IS NULL
    OR p_lease_duration_ms NOT BETWEEN 1 AND 86400000
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000
    OR p_data_schema IS NULL
  THEN
    RAISE EXCEPTION 'invalid editable artifact materialization claim bounds'
      USING ERRCODE = '22023';
  END IF;
  data_schema := opengeni_private.resolve_editable_artifact_data_schema(p_data_schema);
  -- Nothing due: answer from the claim index instead of planning the claim.
  EXECUTE pg_catalog.format($probe$
    SELECT EXISTS (
      SELECT 1 FROM %1$I.editable_artifact_materialization_jobs candidate
      WHERE candidate.state = ANY (ARRAY['pending', 'running'])
        AND candidate.source_job_id IS NULL
        AND (candidate.state = 'pending'
          OR candidate.lease_expires_at <= pg_catalog.statement_timestamp())
    )
  $probe$, data_schema) INTO due;
  IF NOT due THEN RETURN; END IF;
  RETURN QUERY EXECUTE pg_catalog.format($query$
    WITH exhausted_candidates AS MATERIALIZED (
      SELECT candidate.account_id, candidate.workspace_id,
        candidate.artifact_id, candidate.id
      FROM %1$I.editable_artifact_materialization_jobs candidate
      WHERE candidate.state = 'running'
        AND candidate.source_job_id IS NULL
        AND candidate.attempt_count >= 1000
        AND candidate.lease_expires_at <= pg_catalog.statement_timestamp()
      ORDER BY candidate.lease_expires_at, candidate.created_at,
        candidate.account_id, candidate.workspace_id, candidate.artifact_id, candidate.id
      FOR UPDATE OF candidate SKIP LOCKED
      LIMIT $1
    ), exhausted AS (
      UPDATE %1$I.editable_artifact_materialization_jobs target
      SET state = 'failed', settled_by_owner = target.lease_owner,
        lease_owner = NULL, lease_expires_at = NULL,
        error_code = 'attempts_exhausted',
        completed_at = pg_catalog.statement_timestamp()
      FROM exhausted_candidates
      WHERE target.account_id = exhausted_candidates.account_id
        AND target.workspace_id = exhausted_candidates.workspace_id
        AND target.artifact_id = exhausted_candidates.artifact_id
        AND target.id = exhausted_candidates.id
      RETURNING target.id
    ), candidates AS (
      SELECT candidate.account_id, candidate.workspace_id,
        candidate.artifact_id, candidate.id
      FROM %1$I.editable_artifact_materialization_jobs candidate
      WHERE candidate.attempt_count < 1000
        AND candidate.source_job_id IS NULL
        AND (candidate.state = 'pending' OR (
          candidate.state = 'running'
          AND candidate.lease_expires_at <= pg_catalog.statement_timestamp()
        ))
      ORDER BY COALESCE(candidate.lease_expires_at, candidate.created_at),
        candidate.created_at, candidate.account_id, candidate.workspace_id,
        candidate.artifact_id, candidate.id
      FOR UPDATE OF candidate SKIP LOCKED
      LIMIT $1
    ), claimed AS (
      UPDATE %1$I.editable_artifact_materialization_jobs target
      SET state = 'running', attempt_count = target.attempt_count + 1,
        lease_owner = $2,
        lease_expires_at = pg_catalog.statement_timestamp()
          + pg_catalog.make_interval(secs => $3 / 1000.0),
        settled_by_owner = NULL, error_code = NULL,
        started_at = pg_catalog.statement_timestamp(), completed_at = NULL
      FROM candidates
      WHERE target.account_id = candidates.account_id
        AND target.workspace_id = candidates.workspace_id
        AND target.artifact_id = candidates.artifact_id
        AND target.id = candidates.id
      RETURNING target.*
    )
    SELECT claimed.account_id, claimed.workspace_id, claimed.artifact_id,
      claimed.id, claimed.version_id, artifact.modality, claimed.input_snapshot_id,
      claimed.target_head_sequence, claimed.state_hash,
      source_blob.object_reference, source_blob.byte_size,
      source_blob.content_hash, source_blob.mime_type,
      source_snapshot.model_schema_version, source_snapshot.operation_protocol_version,
      source_snapshot.crdt_state_version,
      claimed.format, claimed.codec_id, claimed.normalized_options,
      claimed.options_hash, claimed.codec_version, claimed.kernel_version,
      claimed.font_registry_hash, claimed.policy_hash, claimed.attempt_count,
      claimed.lease_owner, claimed.lease_expires_at
    FROM claimed
    CROSS JOIN (SELECT count(*) FROM exhausted) exhausted_barrier
    JOIN %1$I.editable_artifacts artifact
      ON artifact.account_id = claimed.account_id
     AND artifact.workspace_id = claimed.workspace_id
     AND artifact.id = claimed.artifact_id
    JOIN %1$I.editable_artifact_snapshots source_snapshot
      ON source_snapshot.account_id = claimed.account_id
     AND source_snapshot.workspace_id = claimed.workspace_id
     AND source_snapshot.artifact_id = claimed.artifact_id
     AND source_snapshot.id = claimed.input_snapshot_id
     AND source_snapshot.covered_head_sequence = claimed.target_head_sequence
     AND source_snapshot.state_hash = claimed.state_hash
    JOIN %1$I.editable_artifact_blob_refs source_blob
      ON source_blob.account_id = source_snapshot.account_id
     AND source_blob.workspace_id = source_snapshot.workspace_id
     AND source_blob.artifact_id = source_snapshot.artifact_id
     AND source_blob.id = source_snapshot.blob_ref_id
     AND source_blob.kind = 'snapshot'
     AND source_blob.byte_size = source_snapshot.byte_size
     AND source_blob.content_hash = source_snapshot.content_hash
     AND source_blob.mime_type = source_snapshot.mime_type
    ORDER BY claimed.created_at, claimed.account_id, claimed.workspace_id,
      claimed.artifact_id, claimed.id
  $query$, data_schema) USING p_limit, p_owner, p_lease_duration_ms;
END;
$function$;

-- Claims conversion jobs whose source job has finished (succeeded or failed),
-- with the same lease, attempt and exhaustion rules as the materializer's
-- claim. Each row carries the source job's facts and, when it succeeded, its
-- verified result, so the converter checks that both jobs describe the same
-- artifact state before it reads anything. The source is looked up only
-- within the same artifact.
CREATE FUNCTION opengeni_private.claim_editable_artifact_conversions(p_owner text, p_lease_duration_ms integer, p_limit integer, p_data_schema name)
 RETURNS TABLE(account_id uuid, workspace_id uuid, artifact_id text, job_id text, modality text, input_snapshot_id text, state_hash text, format text, codec_id text, normalized_options text, options_hash text, codec_version text, kernel_version text, font_registry_hash text, policy_hash text, attempt_count integer, lease_owner text, lease_expires_at timestamp with time zone, source_job_id text, source_found boolean, source_format text, source_state text, source_error_code text, source_input_snapshot_id text, source_state_hash text, source_codec_id text, source_codec_version text, source_options_hash text, source_kernel_version text, source_font_registry_hash text, source_policy_hash text, source_object_reference text, source_byte_size bigint, source_content_hash text, source_mime_type text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE data_schema name;
  due boolean;
BEGIN
  IF p_owner IS NULL OR pg_catalog.octet_length(p_owner) NOT BETWEEN 1 AND 256
    OR p_owner <> pg_catalog.btrim(p_owner)
    OR p_lease_duration_ms IS NULL
    OR p_lease_duration_ms NOT BETWEEN 1 AND 86400000
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000
    OR p_data_schema IS NULL
  THEN
    RAISE EXCEPTION 'invalid editable artifact conversion claim bounds'
      USING ERRCODE = '22023';
  END IF;
  data_schema := opengeni_private.resolve_editable_artifact_data_schema(p_data_schema);
  -- Nothing due: answer from the claim index instead of planning the claim.
  EXECUTE pg_catalog.format($probe$
    SELECT EXISTS (
      SELECT 1 FROM %1$I.editable_artifact_materialization_jobs candidate
      WHERE candidate.state = ANY (ARRAY['pending', 'running'])
        AND candidate.source_job_id IS NOT NULL
        AND (candidate.state = 'pending'
          OR candidate.lease_expires_at <= pg_catalog.statement_timestamp())
        AND NOT EXISTS (
          SELECT 1 FROM %1$I.editable_artifact_materialization_jobs source
          WHERE source.account_id = candidate.account_id
            AND source.workspace_id = candidate.workspace_id
            AND source.artifact_id = candidate.artifact_id
            AND source.id = candidate.source_job_id
            AND source.state = ANY (ARRAY['pending', 'running'])
        )
    )
  $probe$, data_schema) INTO due;
  IF NOT due THEN RETURN; END IF;
  RETURN QUERY EXECUTE pg_catalog.format($query$
    WITH exhausted_candidates AS MATERIALIZED (
      SELECT candidate.account_id, candidate.workspace_id,
        candidate.artifact_id, candidate.id
      FROM %1$I.editable_artifact_materialization_jobs candidate
      WHERE candidate.state = 'running'
        AND candidate.source_job_id IS NOT NULL
        AND candidate.attempt_count >= 1000
        AND candidate.lease_expires_at <= pg_catalog.statement_timestamp()
      ORDER BY candidate.lease_expires_at, candidate.created_at,
        candidate.account_id, candidate.workspace_id, candidate.artifact_id, candidate.id
      FOR UPDATE OF candidate SKIP LOCKED
      LIMIT $1
    ), exhausted AS (
      UPDATE %1$I.editable_artifact_materialization_jobs target
      SET state = 'failed', settled_by_owner = target.lease_owner,
        lease_owner = NULL, lease_expires_at = NULL,
        error_code = 'attempts_exhausted',
        completed_at = pg_catalog.statement_timestamp()
      FROM exhausted_candidates
      WHERE target.account_id = exhausted_candidates.account_id
        AND target.workspace_id = exhausted_candidates.workspace_id
        AND target.artifact_id = exhausted_candidates.artifact_id
        AND target.id = exhausted_candidates.id
      RETURNING target.id
    ), candidates AS (
      SELECT candidate.account_id, candidate.workspace_id,
        candidate.artifact_id, candidate.id
      FROM %1$I.editable_artifact_materialization_jobs candidate
      WHERE candidate.attempt_count < 1000
        AND candidate.source_job_id IS NOT NULL
        AND (candidate.state = 'pending' OR (
          candidate.state = 'running'
          AND candidate.lease_expires_at <= pg_catalog.statement_timestamp()
        ))
        AND NOT EXISTS (
          SELECT 1 FROM %1$I.editable_artifact_materialization_jobs source
          WHERE source.account_id = candidate.account_id
            AND source.workspace_id = candidate.workspace_id
            AND source.artifact_id = candidate.artifact_id
            AND source.id = candidate.source_job_id
            AND source.state = ANY (ARRAY['pending', 'running'])
        )
      ORDER BY COALESCE(candidate.lease_expires_at, candidate.created_at),
        candidate.created_at, candidate.account_id, candidate.workspace_id,
        candidate.artifact_id, candidate.id
      FOR UPDATE OF candidate SKIP LOCKED
      LIMIT $1
    ), claimed AS (
      UPDATE %1$I.editable_artifact_materialization_jobs target
      SET state = 'running', attempt_count = target.attempt_count + 1,
        lease_owner = $2,
        lease_expires_at = pg_catalog.statement_timestamp()
          + pg_catalog.make_interval(secs => $3 / 1000.0),
        settled_by_owner = NULL, error_code = NULL,
        started_at = pg_catalog.statement_timestamp(), completed_at = NULL
      FROM candidates
      WHERE target.account_id = candidates.account_id
        AND target.workspace_id = candidates.workspace_id
        AND target.artifact_id = candidates.artifact_id
        AND target.id = candidates.id
      RETURNING target.*
    )
    SELECT claimed.account_id, claimed.workspace_id, claimed.artifact_id,
      claimed.id, artifact.modality, claimed.input_snapshot_id, claimed.state_hash,
      claimed.format, claimed.codec_id, claimed.normalized_options,
      claimed.options_hash, claimed.codec_version, claimed.kernel_version,
      claimed.font_registry_hash, claimed.policy_hash, claimed.attempt_count,
      claimed.lease_owner, claimed.lease_expires_at, claimed.source_job_id,
      source.id IS NOT NULL, source.format, source.state, source.error_code,
      source.input_snapshot_id, source.state_hash, source.codec_id,
      source.codec_version, source.options_hash, source.kernel_version,
      source.font_registry_hash, source.policy_hash,
      source_blob.object_reference, source_result.byte_size,
      source_result.content_hash, source_result.mime_type
    FROM claimed
    CROSS JOIN (SELECT count(*) FROM exhausted) exhausted_barrier
    JOIN %1$I.editable_artifacts artifact
      ON artifact.account_id = claimed.account_id
     AND artifact.workspace_id = claimed.workspace_id
     AND artifact.id = claimed.artifact_id
    LEFT JOIN %1$I.editable_artifact_materialization_jobs source
      ON source.account_id = claimed.account_id
     AND source.workspace_id = claimed.workspace_id
     AND source.artifact_id = claimed.artifact_id
     AND source.id = claimed.source_job_id
    LEFT JOIN %1$I.editable_artifact_materialization_results source_result
      ON source.state = 'succeeded'
     AND source_result.account_id = source.account_id
     AND source_result.workspace_id = source.workspace_id
     AND source_result.artifact_id = source.artifact_id
     AND source_result.job_id = source.id
    LEFT JOIN %1$I.editable_artifact_blob_refs source_blob
      ON source_blob.account_id = source_result.account_id
     AND source_blob.workspace_id = source_result.workspace_id
     AND source_blob.artifact_id = source_result.artifact_id
     AND source_blob.id = source_result.blob_ref_id
     AND source_blob.kind = 'materialization'
     AND source_blob.byte_size = source_result.byte_size
     AND source_blob.content_hash = source_result.content_hash
     AND source_blob.mime_type = source_result.mime_type
    ORDER BY claimed.created_at, claimed.account_id, claimed.workspace_id,
      claimed.artifact_id, claimed.id
  $query$, data_schema) USING p_limit, p_owner, p_lease_duration_ms;
END;
$function$;

REVOKE ALL ON FUNCTION opengeni_private.claim_editable_artifact_conversions(p_owner text, p_lease_duration_ms integer, p_limit integer, p_data_schema name) FROM PUBLIC;
