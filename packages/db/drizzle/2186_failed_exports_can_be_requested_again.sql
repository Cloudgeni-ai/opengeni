-- deployment-mode: rolling
-- A new request for an export that failed because no worker could run it (a
-- rollout with another engine version, or no attempts left) starts that job
-- over. Failed jobs were terminal and shared by every later request for the
-- same export, so one mismatched worker made an export fail for good.
--
-- Both functions keep their signature, owner and grants; only these are new:
-- * guard_editable_artifact_mutable_state lets the table owner move a job from
--   failed back to pending with every attempt field reset.
-- * validate_editable_artifact_projection does that when a new materialize
--   receipt names the job. Failures caused by the content stay final, and a
--   replayed request inserts no receipt, so it changes nothing.
-- Earlier releases keep working against this version and the previous one.
CREATE OR REPLACE FUNCTION opengeni_private.guard_editable_artifact_mutable_state() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE table_owner name;
BEGIN
  PERFORM set_config(
    'search_path', 'pg_catalog,' || quote_ident(TG_TABLE_SCHEMA) || ',pg_temp', true
  );
  IF TG_TABLE_NAME = 'editable_artifact_materialization_jobs' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.state <> 'pending' OR NEW.attempt_count <> 0
        OR NEW.lease_owner IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
        OR NEW.settled_by_owner IS NOT NULL OR NEW.error_code IS NOT NULL
        OR NEW.started_at IS NOT NULL
        OR NEW.completed_at IS NOT NULL
      THEN
        RAISE EXCEPTION 'materialization jobs must begin pending and unleased'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.account_id <> OLD.account_id OR NEW.workspace_id <> OLD.workspace_id
      OR NEW.artifact_id <> OLD.artifact_id OR NEW.id <> OLD.id
      OR NEW.version_id IS DISTINCT FROM OLD.version_id
      OR NEW.input_snapshot_id <> OLD.input_snapshot_id
      OR NEW.target_head_sequence <> OLD.target_head_sequence
      OR NEW.state_hash <> OLD.state_hash OR NEW.format <> OLD.format
      OR NEW.normalized_options <> OLD.normalized_options
      OR NEW.options_hash <> OLD.options_hash OR NEW.codec_id <> OLD.codec_id
      OR NEW.codec_version <> OLD.codec_version
      OR NEW.kernel_version <> OLD.kernel_version
      OR NEW.font_registry_hash <> OLD.font_registry_hash OR NEW.policy_hash <> OLD.policy_hash
      OR NEW.created_at <> OLD.created_at
    THEN
      RAISE EXCEPTION 'invalid materialization job mutation' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'failed' AND NEW.state = 'pending' THEN
      -- A new export request may start a failed job over, as if it were new.
      SELECT pg_catalog.pg_get_userbyid(relation.relowner) INTO table_owner
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = TG_RELID;
      IF table_owner IS NULL OR current_user <> table_owner THEN
        RAISE EXCEPTION 'reopening a materialization job requires its owner capability'
          USING ERRCODE = '42501';
      END IF;
      IF NEW.attempt_count <> 0
        OR NEW.lease_owner IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
        OR NEW.settled_by_owner IS NOT NULL OR NEW.error_code IS NOT NULL
        OR NEW.started_at IS NOT NULL OR NEW.completed_at IS NOT NULL
      THEN
        RAISE EXCEPTION 'reopened materialization jobs must begin pending and unleased'
          USING ERRCODE = '23514';
      END IF;
    ELSIF OLD.state IN ('succeeded', 'failed') THEN
      RAISE EXCEPTION 'terminal materialization job is immutable' USING ERRCODE = '23514';
    ELSIF OLD.state = 'pending' THEN
      IF NEW.state <> 'running' OR NEW.attempt_count <> OLD.attempt_count + 1
        OR NEW.settled_by_owner IS NOT NULL
      THEN
        RAISE EXCEPTION 'pending materialization job must be claimed exactly once'
          USING ERRCODE = '23514';
      END IF;
    ELSIF OLD.state = 'running' AND NEW.state = 'running' THEN
      IF NOT (
        -- Heartbeats extend one still-live claim without changing its fencing
        -- token. They cannot resurrect an expired lease or move ownership.
        (NEW.attempt_count = OLD.attempt_count
          AND NEW.lease_owner IS NOT DISTINCT FROM OLD.lease_owner
          AND NEW.started_at IS NOT DISTINCT FROM OLD.started_at
          AND OLD.lease_expires_at > pg_catalog.statement_timestamp()
          AND NEW.lease_expires_at > OLD.lease_expires_at
          AND NEW.settled_by_owner IS NULL)
        OR
        -- Reclaim is a distinct transition: only an expired claim may advance
        -- the attempt-count fence and reset its owner/start/expiration.
        (NEW.attempt_count = OLD.attempt_count + 1
          AND OLD.lease_expires_at <= pg_catalog.statement_timestamp()
          AND NEW.started_at >= OLD.started_at
          AND NEW.settled_by_owner IS NULL)
      )
      THEN
        RAISE EXCEPTION 'invalid materialization renewal or reclaim transition'
          USING ERRCODE = '23514';
      END IF;
    ELSIF OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed') THEN
      IF NOT (
        (NEW.attempt_count = OLD.attempt_count
          AND NEW.started_at IS NOT DISTINCT FROM OLD.started_at
          AND NEW.settled_by_owner IS NOT DISTINCT FROM OLD.lease_owner
          AND OLD.lease_expires_at > pg_catalog.statement_timestamp())
        OR
        (NEW.state = 'failed' AND NEW.error_code = 'attempts_exhausted'
          AND NEW.attempt_count = 1000
          AND NEW.started_at IS NOT DISTINCT FROM OLD.started_at
          AND NEW.settled_by_owner IS NOT DISTINCT FROM OLD.lease_owner
          AND OLD.lease_expires_at <= pg_catalog.statement_timestamp())
      ) THEN
        RAISE EXCEPTION 'materialization settlement attempt is inconsistent'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      RAISE EXCEPTION 'invalid materialization job state transition' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_live_outbox' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.state <> 'pending' OR NEW.attempt_count <> 0
        OR NEW.lease_owner IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
        OR NEW.next_attempt_at IS DISTINCT FROM NEW.created_at
        OR NEW.last_error_code IS NOT NULL OR NEW.published_at IS NOT NULL
        OR NEW.dead_lettered_at IS NOT NULL
      THEN
        RAISE EXCEPTION 'outbox events must begin pending and unleased'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.account_id <> OLD.account_id OR NEW.workspace_id <> OLD.workspace_id
      OR NEW.artifact_id <> OLD.artifact_id OR NEW.id <> OLD.id
      OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
      OR NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id
      OR NEW.event_kind <> OLD.event_kind OR NEW.event <> OLD.event
      OR NEW.created_at <> OLD.created_at OR NEW.attempt_count < OLD.attempt_count
      OR NEW.attempt_count > OLD.attempt_count + 1
      OR OLD.state IN ('published', 'dead_lettered')
    THEN
      RAISE EXCEPTION 'invalid editable artifact outbox mutation' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_replica_leases' THEN
    IF NEW.account_id <> OLD.account_id OR NEW.workspace_id <> OLD.workspace_id
      OR NEW.artifact_id <> OLD.artifact_id OR NEW.replica_id <> OLD.replica_id
      OR NEW.modality <> OLD.modality
      OR NEW.actor_key <> OLD.actor_key OR NEW.created_at <> OLD.created_at
      OR NEW.applied_head_sequence < OLD.applied_head_sequence
      OR NEW.last_seen_at < OLD.last_seen_at
      OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
    THEN
      RAISE EXCEPTION 'invalid editable artifact replica lease mutation'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION opengeni_private.validate_editable_artifact_projection() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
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

DECLARE checkpoint record;
DECLARE blob record;
DECLARE tx record;
DECLARE snapshot record;
DECLARE job record;
DECLARE artifact_modality text;
BEGIN
  PERFORM set_config(
    'search_path', 'pg_catalog,' || quote_ident(TG_TABLE_SCHEMA) || ',pg_temp', true
  );
  IF TG_TABLE_NAME = 'editable_artifacts' THEN
    SELECT * INTO checkpoint FROM editable_artifact_sequence_checkpoints candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.id
      AND candidate.head_sequence = NEW.head_sequence;
    IF NOT FOUND OR checkpoint.modality <> NEW.modality
      OR checkpoint.state_hash <> NEW.state_hash
      OR (NEW.modality = 'spreadsheet'
        AND checkpoint.causal_frontier IS DISTINCT FROM NEW.causal_frontier)
      OR (NEW.modality IN ('document', 'presentation')
        AND checkpoint.native_revision IS NULL)
    THEN
      RAISE EXCEPTION 'artifact head lacks an exact durable checkpoint'
        USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.head_sequence <> 0 OR NEW.current_snapshot_id IS NULL THEN
        RAISE EXCEPTION 'editable artifact must begin at its genesis snapshot'
          USING ERRCODE = '23514';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM editable_artifact_idempotency_receipts receipt
        WHERE receipt.account_id = NEW.account_id
          AND receipt.workspace_id = NEW.workspace_id
          AND receipt.artifact_id = NEW.id
          AND receipt.operation_kind IN ('create', 'import')
          AND receipt.resource_type = 'artifact'
          AND receipt.resource_id = NEW.id
          AND opengeni_private.editable_artifact_object_has_exact_keys(
            receipt.result, ARRAY['artifactId', 'genesisSnapshotId', 'schemaVersion']
          )
          AND jsonb_typeof(receipt.result->'schemaVersion') = 'number'
          AND receipt.result->>'schemaVersion' = '1'
          AND jsonb_typeof(receipt.result->'artifactId') = 'string'
          AND receipt.result->>'artifactId' = NEW.id
          AND jsonb_typeof(receipt.result->'genesisSnapshotId') = 'string'
          AND receipt.result->>'genesisSnapshotId' = NEW.current_snapshot_id
      ) THEN
        RAISE EXCEPTION 'editable artifact exact genesis receipt is missing'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.current_snapshot_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM editable_artifact_snapshots current_snapshot
      WHERE current_snapshot.account_id = NEW.account_id
        AND current_snapshot.workspace_id = NEW.workspace_id
        AND current_snapshot.artifact_id = NEW.id
        AND current_snapshot.id = NEW.current_snapshot_id
        AND current_snapshot.modality = NEW.modality
        AND current_snapshot.covered_head_sequence <= NEW.head_sequence
    ) THEN
      RAISE EXCEPTION 'artifact current snapshot is ahead of or outside its head'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_snapshots' THEN
    SELECT * INTO checkpoint FROM editable_artifact_sequence_checkpoints candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.head_sequence = NEW.covered_head_sequence;
    SELECT * INTO blob FROM editable_artifact_blob_refs candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.id = NEW.blob_ref_id;
    IF checkpoint.head_sequence IS NULL
      OR checkpoint.modality <> NEW.modality
      OR (NEW.modality = 'spreadsheet'
        AND checkpoint.causal_frontier IS DISTINCT FROM NEW.covered_causal_frontier)
      OR (NEW.modality IN ('document', 'presentation')
        AND checkpoint.native_revision IS DISTINCT FROM NEW.native_revision)
      OR checkpoint.state_hash <> NEW.state_hash
      OR blob.id IS NULL OR blob.kind <> 'snapshot'
      OR blob.byte_size <> NEW.byte_size OR blob.content_hash <> NEW.content_hash
      OR blob.mime_type <> NEW.mime_type
    THEN
      RAISE EXCEPTION 'snapshot does not exactly match its checkpoint and blob facts'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM editable_artifact_live_outbox outbox
      WHERE outbox.account_id = NEW.account_id
        AND outbox.workspace_id = NEW.workspace_id
        AND outbox.artifact_id = NEW.artifact_id
        AND outbox.event_kind = 'snapshot_published'
        AND outbox.snapshot_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'snapshot published outbox event is missing'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM editable_artifacts artifact
      WHERE artifact.account_id = NEW.account_id
        AND artifact.workspace_id = NEW.workspace_id
        AND artifact.id = NEW.artifact_id
        AND artifact.modality = NEW.modality
        AND artifact.current_snapshot_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'published snapshot is not the artifact current snapshot'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_versions' THEN
    SELECT artifact.modality INTO artifact_modality
    FROM editable_artifacts artifact
    WHERE artifact.account_id = NEW.account_id
      AND artifact.workspace_id = NEW.workspace_id
      AND artifact.id = NEW.artifact_id;
    SELECT * INTO checkpoint FROM editable_artifact_sequence_checkpoints candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.head_sequence = NEW.head_sequence;
    IF artifact_modality <> 'spreadsheet'
      OR checkpoint.head_sequence IS NULL
      OR checkpoint.causal_frontier <> NEW.causal_frontier
      OR checkpoint.state_hash <> NEW.state_hash
      OR (NEW.snapshot_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM editable_artifact_snapshots version_snapshot
        WHERE version_snapshot.account_id = NEW.account_id
          AND version_snapshot.workspace_id = NEW.workspace_id
          AND version_snapshot.artifact_id = NEW.artifact_id
          AND version_snapshot.id = NEW.snapshot_id
          AND version_snapshot.covered_head_sequence <= NEW.head_sequence
          AND opengeni_private.editable_artifact_frontier_dominates(
            NEW.causal_frontier, version_snapshot.covered_causal_frontier
          )
          AND (version_snapshot.covered_head_sequence < NEW.head_sequence OR (
            version_snapshot.covered_causal_frontier = NEW.causal_frontier
            AND version_snapshot.state_hash = NEW.state_hash
          ))
      ))
    THEN
      RAISE EXCEPTION 'artifact version does not exactly identify a durable checkpoint'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_materialization_results' THEN
    SELECT * INTO blob FROM editable_artifact_blob_refs candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.id = NEW.blob_ref_id;
    SELECT * INTO job FROM editable_artifact_materialization_jobs candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.id = NEW.job_id;
    IF blob.id IS NULL OR blob.kind <> 'materialization'
      OR blob.byte_size <> NEW.byte_size OR blob.content_hash <> NEW.content_hash
      OR blob.mime_type <> NEW.mime_type
      OR job.id IS NULL OR job.state <> 'succeeded'
      OR NEW.mime_type <> (CASE job.format
        WHEN 'xlsx' THEN 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        WHEN 'pptx' THEN 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        WHEN 'docx' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        WHEN 'pdf' THEN 'application/pdf'
        WHEN 'png' THEN 'image/png'
        WHEN 'webp' THEN 'image/webp'
      END)
    THEN
      RAISE EXCEPTION 'materialization result does not match a succeeded job and blob facts'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_materialization_jobs' THEN
    SELECT * INTO checkpoint FROM editable_artifact_sequence_checkpoints candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.head_sequence = NEW.target_head_sequence;
    SELECT * INTO snapshot FROM editable_artifact_snapshots candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.id = NEW.input_snapshot_id;
    IF snapshot.id IS NOT NULL THEN
      SELECT * INTO blob FROM editable_artifact_blob_refs candidate
      WHERE candidate.account_id = snapshot.account_id
        AND candidate.workspace_id = snapshot.workspace_id
        AND candidate.artifact_id = snapshot.artifact_id
        AND candidate.id = snapshot.blob_ref_id;
    END IF;
    SELECT artifact.modality INTO artifact_modality
    FROM editable_artifacts artifact
    WHERE artifact.account_id = NEW.account_id
      AND artifact.workspace_id = NEW.workspace_id
      AND artifact.id = NEW.artifact_id;
    IF checkpoint.head_sequence IS NULL OR checkpoint.state_hash <> NEW.state_hash
      OR snapshot.id IS NULL
      OR snapshot.covered_head_sequence <> NEW.target_head_sequence
      OR snapshot.state_hash <> NEW.state_hash
      OR blob.id IS NULL OR blob.kind <> 'snapshot'
      OR blob.id <> snapshot.blob_ref_id
      OR blob.byte_size <> snapshot.byte_size
      OR blob.content_hash <> snapshot.content_hash
      OR blob.mime_type <> snapshot.mime_type
      OR artifact_modality IS NULL
      OR NOT ((artifact_modality = 'spreadsheet' AND NEW.format IN ('xlsx', 'pdf', 'png', 'webp'))
        OR (artifact_modality = 'presentation' AND NEW.format IN ('pptx', 'pdf', 'png', 'webp'))
        OR (artifact_modality = 'document' AND NEW.format IN ('docx', 'pdf', 'png', 'webp')))
      OR (NEW.version_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM editable_artifact_versions version
        WHERE version.account_id = NEW.account_id
          AND version.workspace_id = NEW.workspace_id
          AND version.artifact_id = NEW.artifact_id
          AND version.id = NEW.version_id
          AND version.head_sequence = NEW.target_head_sequence
          AND version.state_hash = NEW.state_hash
      ))
    THEN
      RAISE EXCEPTION 'materialization job manifest differs from its pinned source/checkpoint/version'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM editable_artifact_idempotency_receipts receipt
      WHERE receipt.account_id = NEW.account_id
        AND receipt.workspace_id = NEW.workspace_id
        AND receipt.artifact_id = NEW.artifact_id
        AND receipt.operation_kind = 'materialize'
        AND receipt.resource_type = 'materialization_job'
        AND receipt.resource_id = NEW.id
        AND receipt.server_transaction_id IS NULL
    ) THEN
      RAISE EXCEPTION 'materialization job idempotency receipt is missing'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.state = 'succeeded' AND NOT EXISTS (
      SELECT 1 FROM editable_artifact_materialization_results result
      WHERE result.account_id = NEW.account_id
        AND result.workspace_id = NEW.workspace_id
        AND result.artifact_id = NEW.artifact_id
        AND result.job_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'succeeded materialization job lacks its immutable result'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_replica_leases' THEN
    SELECT artifact.modality INTO artifact_modality
    FROM editable_artifacts artifact
    WHERE artifact.account_id = NEW.account_id
      AND artifact.workspace_id = NEW.workspace_id
      AND artifact.id = NEW.artifact_id;
    SELECT * INTO checkpoint FROM editable_artifact_sequence_checkpoints candidate
    WHERE candidate.account_id = NEW.account_id
      AND candidate.workspace_id = NEW.workspace_id
      AND candidate.artifact_id = NEW.artifact_id
      AND candidate.head_sequence = NEW.applied_head_sequence;
    IF artifact_modality IS NULL OR NEW.modality <> artifact_modality
      OR checkpoint.head_sequence IS NULL OR checkpoint.modality <> NEW.modality
      OR (NEW.modality = 'spreadsheet'
        AND checkpoint.causal_frontier IS DISTINCT FROM NEW.causal_frontier)
      OR (NEW.modality IN ('document', 'presentation')
        AND checkpoint.native_revision IS DISTINCT FROM NEW.native_revision)
    THEN
      RAISE EXCEPTION 'replica lease cursor differs from its durable checkpoint'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_idempotency_receipts' THEN
    IF (NEW.resource_type = 'artifact' AND NOT EXISTS (
      SELECT 1 FROM editable_artifacts artifact
      WHERE artifact.account_id = NEW.account_id
        AND artifact.workspace_id = NEW.workspace_id
        AND artifact.id = NEW.artifact_id
        AND artifact.id = NEW.resource_id
    )) OR (NEW.resource_type = 'snapshot' AND NOT EXISTS (
      SELECT 1 FROM editable_artifact_snapshots receipt_snapshot
      WHERE receipt_snapshot.account_id = NEW.account_id
        AND receipt_snapshot.workspace_id = NEW.workspace_id
        AND receipt_snapshot.artifact_id = NEW.artifact_id
        AND receipt_snapshot.id = NEW.resource_id
    )) OR (NEW.resource_type = 'materialization_job' AND NOT EXISTS (
      SELECT 1 FROM editable_artifact_materialization_jobs receipt_job
      WHERE receipt_job.account_id = NEW.account_id
        AND receipt_job.workspace_id = NEW.workspace_id
        AND receipt_job.artifact_id = NEW.artifact_id
        AND receipt_job.id = NEW.resource_id
    ))
    THEN
      RAISE EXCEPTION 'idempotency receipt resource does not exist in its exact scope'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.operation_kind IN ('create', 'import') AND NOT EXISTS (
      SELECT 1 FROM editable_artifacts artifact
      WHERE artifact.account_id = NEW.account_id
        AND artifact.workspace_id = NEW.workspace_id
        AND artifact.id = NEW.artifact_id
        AND artifact.head_sequence = 0
        AND artifact.current_snapshot_id IS NOT NULL
        AND opengeni_private.editable_artifact_object_has_exact_keys(
          NEW.result, ARRAY['artifactId', 'genesisSnapshotId', 'schemaVersion']
        )
        AND jsonb_typeof(NEW.result->'schemaVersion') = 'number'
        AND NEW.result->>'schemaVersion' = '1'
        AND jsonb_typeof(NEW.result->'artifactId') = 'string'
        AND NEW.result->>'artifactId' = artifact.id
        AND jsonb_typeof(NEW.result->'genesisSnapshotId') = 'string'
        AND NEW.result->>'genesisSnapshotId' = artifact.current_snapshot_id
    ) THEN
      RAISE EXCEPTION 'creation/import receipt differs from exact artifact genesis'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.operation_kind = 'materialize' AND NEW.resource_type = 'materialization_job' THEN
      -- A new request for an export that failed for a reason outside its content
      -- starts it over: first the Office export a PDF is made from, then the job.
      UPDATE editable_artifact_materialization_jobs source_job
      SET state = 'pending', attempt_count = 0, lease_owner = NULL, lease_expires_at = NULL,
        settled_by_owner = NULL, error_code = NULL, started_at = NULL, completed_at = NULL
      FROM editable_artifact_materialization_jobs requested_job
      WHERE requested_job.account_id = NEW.account_id
        AND requested_job.workspace_id = NEW.workspace_id
        AND requested_job.artifact_id = NEW.artifact_id
        AND requested_job.id = NEW.resource_id
        AND source_job.account_id = requested_job.account_id
        AND source_job.workspace_id = requested_job.workspace_id
        AND source_job.artifact_id = requested_job.artifact_id
        AND source_job.id = requested_job.source_job_id
        AND source_job.state = 'failed'
        AND source_job.error_code IN (
          'kernel_incompatible', 'invalid_job_manifest', 'retry_exhausted', 'attempts_exhausted'
        );
      UPDATE editable_artifact_materialization_jobs requested_job
      SET state = 'pending', attempt_count = 0, lease_owner = NULL, lease_expires_at = NULL,
        settled_by_owner = NULL, error_code = NULL, started_at = NULL, completed_at = NULL
      WHERE requested_job.account_id = NEW.account_id
        AND requested_job.workspace_id = NEW.workspace_id
        AND requested_job.artifact_id = NEW.artifact_id
        AND requested_job.id = NEW.resource_id
        AND requested_job.state = 'failed'
        AND requested_job.error_code IN (
          'kernel_incompatible', 'invalid_job_manifest', 'retry_exhausted', 'attempts_exhausted',
          'source_failed'
        )
        AND NOT EXISTS (
          SELECT 1 FROM editable_artifact_materialization_jobs failed_source
          WHERE failed_source.account_id = requested_job.account_id
            AND failed_source.workspace_id = requested_job.workspace_id
            AND failed_source.artifact_id = requested_job.artifact_id
            AND failed_source.id = requested_job.source_job_id
            AND failed_source.state = 'failed'
        );
    END IF;
  ELSIF TG_TABLE_NAME = 'editable_artifact_live_outbox' THEN
    IF NEW.event_kind = 'transaction_committed' THEN
      SELECT * INTO tx FROM editable_artifact_transactions candidate
      WHERE candidate.account_id = NEW.account_id
        AND candidate.workspace_id = NEW.workspace_id
        AND candidate.artifact_id = NEW.artifact_id
        AND candidate.id = NEW.transaction_id;
      IF tx.id IS NULL
        OR NEW.event->>'modality' <> tx.modality
        OR NEW.event->>'sequenceStart' <> tx.sequence_start::text
        OR NEW.event->>'sequenceEnd' <> tx.sequence_end::text
        OR NEW.event->>'stateHash' <> tx.state_hash
        OR (tx.modality = 'spreadsheet'
          AND NEW.event->>'operationProtocolVersion' <> tx.operation_protocol_version::text)
        OR (tx.modality IN ('document', 'presentation')
          AND NEW.event->>'commitProtocolVersion' <> tx.commit_protocol_version::text)
        OR (NEW.event->>'committedAt')::timestamptz <> tx.committed_at
        OR NEW.created_at <> tx.committed_at
      THEN
        RAISE EXCEPTION 'transaction outbox event differs from durable transaction'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      SELECT * INTO snapshot FROM editable_artifact_snapshots candidate
      WHERE candidate.account_id = NEW.account_id
        AND candidate.workspace_id = NEW.workspace_id
        AND candidate.artifact_id = NEW.artifact_id
        AND candidate.id = NEW.snapshot_id;
      IF snapshot.id IS NULL
        OR NEW.event->>'modality' <> snapshot.modality
        OR NEW.event->>'coveredHeadSequence' <> snapshot.covered_head_sequence::text
        OR NEW.event->>'stateHash' <> snapshot.state_hash
        OR (snapshot.modality = 'spreadsheet'
          AND NEW.event->>'operationProtocolVersion'
            <> snapshot.operation_protocol_version::text)
        OR (NEW.event->>'publishedAt')::timestamptz <> snapshot.published_at
        OR NEW.created_at <> snapshot.published_at
      THEN
        RAISE EXCEPTION 'snapshot outbox event differs from durable snapshot'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
END
$$;
