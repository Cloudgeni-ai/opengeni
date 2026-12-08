-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: the backfill touches only delete_failed checkpoints refused by the credential fence, 66 rows on staging and none in production
-- A checkpoint whose Modal environment this deployment's credential no longer
-- owns now stops in a terminal state, delete_fenced, instead of being retried
-- forever.
--
-- Checkpoint GC deletes an artifact only through a client whose resolved
-- identity (server, workspace, environment) equals the artifact's stored
-- binding; otherwise deleteModalCheckpointSnapshot refuses with "Modal
-- checkpoint deletion refused because the configured credential workspace
-- changed". That fence is right: another deployment's credential may own the
-- object. But the settle routine recorded every refusal as delete_failed with
-- a backoff, so a checkpoint made before a credential or environment move
-- (staging's move off the shared "main" environment, opengeni-ops #1518)
-- was refused, re-claimed and refused again for good, and the
-- delete_failed alert never resolved.
--
-- Now, when the settle reports that exact refusal and the artifact has had
-- at least 5 delete attempts (10s, 20s, 40s and 80s of backoff, a few minutes
-- in all, so one misconfigured pod during a rollout does not retire anything
-- quickly), the artifact becomes delete_fenced: delete_after is cleared and the
-- refusal stays in last_delete_error. The claim, due probe and GC index cover
-- only the states they name, so a fenced artifact is never claimed again; the
-- inventory counts it under its own state. Any other error, or a success,
-- settles exactly as before.
--
-- The fence itself is unchanged. A fenced artifact leaves the state only
-- through opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1,
-- which only the owner (the migration principal) can run:
--   'requeue' hands the artifacts of one binding back to GC (delete_pending,
--     attempts reset), for when this deployment's credential owns that
--     binding again; GC then deletes them through the fence as usual.
--   'deleted' records that an operator deleted the objects with the
--     credential that owns them (for example a reviewed ops job), so the
--     ledger forgets them through the normal tombstone prune.
-- Both require a note, kept in last_delete_error, and can be narrowed to
-- named artifact ids. A provider-object re-registration by the owner of the
-- binding also revives a fenced artifact, as it does a failed one.
--
-- Existing delete_failed artifacts with that refusal and at least 5 attempts
-- become delete_fenced here (staging's 66 checkpoints bound to "main";
-- production has none), inside the owner-visible window the RLS backfill
-- guard requires.
--
-- Rolling:
--   * The state check is replaced in place NOT VALID (every existing row and
--     every write of the previous release still passes it) and validated in
--     1935 under SHARE UPDATE EXCLUSIVE.
--   * The settle routine keeps its signature, owner, grants and search_path,
--     so the previous release calls it unchanged and its fenced artifacts stop
--     too. The previous release never writes delete_fenced; its inventory
--     ignores states it does not know, and its publication, eviction and
--     re-registration paths name only states that exclude delete_fenced.
--   * The resolve routine is new and owner-only; no release calls it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE sandbox_checkpoint_artifacts
  DROP CONSTRAINT sandbox_checkpoint_artifacts_state_check,
  ADD CONSTRAINT sandbox_checkpoint_artifacts_state_check CHECK (
    state IN (
      'candidate', 'current', 'previous', 'delete_pending',
      'deleting', 'delete_failed', 'delete_fenced', 'deleted'
    )
  ) NOT VALID;

DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.maintenance_claim_checkpoint_settle_inner(p_id uuid, p_claim_id uuid, p_deleted boolean, p_error text, p_retry_after_ms bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    DECLARE
      changed integer;
      fence_refusal constant boolean := NOT coalesce(p_deleted, false)
        AND p_error = 'Modal checkpoint deletion refused because the configured credential workspace changed';
    BEGIN
      IF p_id IS NULL OR p_claim_id IS NULL THEN
        RAISE EXCEPTION 'checkpoint artifact and claim ids are required'
          USING ERRCODE = '22023';
      END IF;
      IF p_deleted IS NULL THEN
        RAISE EXCEPTION 'checkpoint artifact deletion outcome is required'
          USING ERRCODE = '22023';
      END IF;
      IF p_retry_after_ms IS NULL
        OR p_retry_after_ms < 0
        OR p_retry_after_ms > 86400000
      THEN
        RAISE EXCEPTION 'checkpoint artifact retry delay must be between 0 and 24h'
          USING ERRCODE = '22023';
      END IF;

      PERFORM pg_catalog.set_config('opengeni.sandbox_recovery_protocol_v2', '1', true);
      UPDATE %1$I.sandbox_checkpoint_artifacts SET
        state = CASE
          WHEN p_deleted THEN 'deleted'
          WHEN fence_refusal AND delete_attempts >= 5 THEN 'delete_fenced'
          ELSE 'delete_failed'
        END,
        deleted_at = CASE WHEN p_deleted THEN pg_catalog.now() ELSE null END,
        delete_after = CASE
          WHEN p_deleted THEN null
          WHEN fence_refusal AND delete_attempts >= 5 THEN null
          ELSE pg_catalog.now()
            + pg_catalog.make_interval(secs => greatest(1000, p_retry_after_ms) / 1000.0)
        END,
        delete_claim_id = null,
        delete_claimed_at = null,
        last_delete_error = CASE
          WHEN p_deleted THEN null
          ELSE pg_catalog.left(coalesce(p_error, 'unknown'), 4000)
        END,
        updated_at = pg_catalog.now()
      WHERE id = p_id
        AND state = 'deleting'
        AND delete_claim_id = p_claim_id;
      GET DIAGNOSTICS changed = ROW_COUNT;
      RETURN changed = 1;
    END;
    $body$;
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(p_provider_binding_key text, p_resolution text, p_note text, p_artifact_ids uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    DECLARE
      maintenance_claim uuid;
      changed integer;
    BEGIN
      IF p_provider_binding_key IS NULL
        OR pg_catalog.octet_length(p_provider_binding_key) NOT BETWEEN 1 AND 1024
      THEN
        RAISE EXCEPTION 'a provider binding key is required' USING ERRCODE = '22023';
      END IF;
      IF p_resolution IS NULL OR p_resolution NOT IN ('requeue', 'deleted') THEN
        RAISE EXCEPTION 'resolution must be requeue or deleted' USING ERRCODE = '22023';
      END IF;
      IF p_note IS NULL OR pg_catalog.length(pg_catalog.btrim(p_note)) NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'a note of 1 to 1000 characters is required' USING ERRCODE = '22023';
      END IF;
      IF p_artifact_ids IS NOT NULL
        AND coalesce(pg_catalog.cardinality(p_artifact_ids), 0) NOT BETWEEN 1 AND 1000
      THEN
        RAISE EXCEPTION 'artifact ids must be null or name 1 to 1000 artifacts'
          USING ERRCODE = '22023';
      END IF;

      maintenance_claim := opengeni_private.maintenance_claim_open('checkpoint_gc');
      PERFORM pg_catalog.set_config('opengeni.sandbox_recovery_protocol_v2', '1', true);
      UPDATE %1$I.sandbox_checkpoint_artifacts artifact SET
        state = CASE p_resolution WHEN 'requeue' THEN 'delete_pending' ELSE 'deleted' END,
        delete_after = CASE p_resolution WHEN 'requeue' THEN pg_catalog.now() ELSE null END,
        deleted_at = CASE p_resolution WHEN 'deleted' THEN pg_catalog.now() ELSE null END,
        delete_attempts = CASE p_resolution WHEN 'requeue' THEN 0 ELSE artifact.delete_attempts END,
        last_delete_error = pg_catalog.left(
          CASE p_resolution
            WHEN 'requeue' THEN 'requeued after delete_fenced: '
            ELSE 'deleted outside GC after delete_fenced: '
          END || pg_catalog.btrim(p_note),
          4000
        ),
        updated_at = pg_catalog.now()
      WHERE artifact.state = 'delete_fenced'
        AND artifact.provider_binding_key = p_provider_binding_key
        AND (p_artifact_ids IS NULL OR artifact.id = ANY (p_artifact_ids));
      GET DIAGNOSTICS changed = ROW_COUNT;
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
      RETURN changed;
    END;
    $body$;
  $create$, data_schema);
END $install$;

REVOKE ALL ON FUNCTION opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(text, text, text, uuid[]) FROM PUBLIC;

SELECT pg_catalog.set_config('opengeni.sandbox_recovery_protocol_v2', '1', true);

ALTER TABLE sandbox_checkpoint_artifacts NO FORCE ROW LEVEL SECURITY;

-- The deferred reference validator fires on a state change; run it at the
-- end of the backfill statement, so FORCE below finds no pending trigger
-- events on the table.
SET CONSTRAINTS sandbox_checkpoint_artifact_refs_guard IMMEDIATE;

UPDATE sandbox_checkpoint_artifacts SET
  state = 'delete_fenced',
  delete_after = null,
  updated_at = now()
WHERE state = 'delete_failed'
  AND delete_attempts >= 5
  AND last_delete_error = 'Modal checkpoint deletion refused because the configured credential workspace changed';

ALTER TABLE sandbox_checkpoint_artifacts FORCE ROW LEVEL SECURITY;
