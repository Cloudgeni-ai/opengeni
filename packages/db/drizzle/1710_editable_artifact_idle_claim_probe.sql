-- deployment-mode: rolling
-- The artifact materializer and outbox dispatcher claim every second (the
-- dispatcher every half second) and usually find nothing, but each claim
-- planned its whole dynamic claim statement first: 3.4 ms and 0.65 ms of
-- database time per empty poll on PostgreSQL 17. Each claim now first asks
-- its claim indexes whether anything is due and returns at once when nothing
-- is. The probe uses the same predicates as the claim, so the rows claimed
-- are unchanged.
--
-- Rolling: same signatures, results and grants; CREATE OR REPLACE keeps the
-- owner and ACL and takes no table lock.
SET LOCAL lock_timeout = '5s';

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

CREATE OR REPLACE FUNCTION opengeni_private.claim_editable_artifact_live_outbox(p_owner text, p_lease_duration_ms integer, p_limit integer, p_data_schema name)
 RETURNS TABLE(outbox_id text, account_id uuid, workspace_id uuid, artifact_id text, transaction_id text, snapshot_id text, event_kind text, event jsonb, state text, attempt_count integer, lease_owner text, lease_expires_at timestamp with time zone, next_attempt_at timestamp with time zone, last_error_code text, published_at timestamp with time zone, dead_lettered_at timestamp with time zone, created_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE data_schema name;
  due boolean;
BEGIN
  IF p_owner IS NULL OR pg_catalog.octet_length(p_owner) NOT BETWEEN 1 AND 256
    OR p_lease_duration_ms IS NULL
    OR p_lease_duration_ms NOT BETWEEN 1 AND 86400000
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000
    OR p_data_schema IS NULL
  THEN
    RAISE EXCEPTION 'invalid editable artifact outbox claim bounds'
      USING ERRCODE = '22023';
  END IF;
  data_schema := opengeni_private.resolve_editable_artifact_data_schema(p_data_schema);
  -- Nothing due: answer from the two claim indexes instead of planning the claim.
  EXECUTE pg_catalog.format($probe$
    SELECT EXISTS (
      SELECT 1 FROM %1$I.editable_artifact_live_outbox candidate
      WHERE candidate.state = 'pending'
        AND candidate.next_attempt_at <= pg_catalog.statement_timestamp()
    ) OR EXISTS (
      SELECT 1 FROM %1$I.editable_artifact_live_outbox candidate
      WHERE candidate.state = 'publishing'
        AND candidate.lease_expires_at <= pg_catalog.statement_timestamp()
    )
  $probe$, data_schema) INTO due;
  IF NOT due THEN RETURN; END IF;
  RETURN QUERY EXECUTE pg_catalog.format($query$
    WITH exhausted_candidates AS MATERIALIZED (
      SELECT candidate.id
      FROM %1$I.editable_artifact_live_outbox candidate
      WHERE candidate.attempt_count >= 1000000
        AND ((candidate.state = 'pending'
            AND candidate.next_attempt_at <= pg_catalog.statement_timestamp())
          OR (candidate.state = 'publishing'
            AND candidate.lease_expires_at <= pg_catalog.statement_timestamp()))
      ORDER BY candidate.next_attempt_at, candidate.created_at, candidate.id
      FOR UPDATE SKIP LOCKED
      LIMIT $1
    ), exhausted AS (
      UPDATE %1$I.editable_artifact_live_outbox target
      SET state = 'dead_lettered', lease_owner = NULL, lease_expires_at = NULL,
        last_error_code = 'attempts_exhausted',
        dead_lettered_at = pg_catalog.statement_timestamp()
      FROM exhausted_candidates
      WHERE target.id = exhausted_candidates.id
      RETURNING target.id
    ), candidates AS (
      SELECT candidate.id
      FROM %1$I.editable_artifact_live_outbox candidate
      WHERE candidate.attempt_count < 1000000
        AND ((candidate.state = 'pending'
            AND candidate.next_attempt_at <= pg_catalog.statement_timestamp())
          OR (candidate.state = 'publishing'
            AND candidate.lease_expires_at <= pg_catalog.statement_timestamp()))
      ORDER BY candidate.next_attempt_at, candidate.created_at, candidate.id
      FOR UPDATE SKIP LOCKED
      LIMIT $1
    ), claimed AS (
      UPDATE %1$I.editable_artifact_live_outbox target
      SET state = 'publishing',
        attempt_count = target.attempt_count + 1,
        lease_owner = $2,
        lease_expires_at = pg_catalog.statement_timestamp()
          + pg_catalog.make_interval(secs => $3 / 1000.0),
        last_error_code = NULL
      FROM candidates
      WHERE target.id = candidates.id
      RETURNING target.*
    )
    SELECT claimed.id, claimed.account_id, claimed.workspace_id,
      claimed.artifact_id, claimed.transaction_id, claimed.snapshot_id,
      claimed.event_kind, claimed.event, claimed.state, claimed.attempt_count,
      claimed.lease_owner, claimed.lease_expires_at, claimed.next_attempt_at,
      claimed.last_error_code, claimed.published_at, claimed.dead_lettered_at,
      claimed.created_at
    FROM claimed
    CROSS JOIN (SELECT count(*) FROM exhausted) exhausted_barrier
    ORDER BY claimed.created_at, claimed.id
  $query$, data_schema) USING p_limit, p_owner, p_lease_duration_ms;
END;
$function$;
