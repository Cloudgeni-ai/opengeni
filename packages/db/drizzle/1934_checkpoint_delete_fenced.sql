-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: the backfill touches only delete_failed checkpoints, a small retry backlog found through sandbox_checkpoint_artifacts_state_idx, whose last error is the credential fence refusal
-- online-safety-exception: explicit-lock: the ACCESS EXCLUSIVE lock the column and constraint change needs anyway is taken first in short 300ms attempts with retries, so queued checkpoint work never waits long behind it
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
-- Now the settle counts consecutive refusals in a new column,
-- delete_fence_refusals: that exact refusal adds one, any other failure
-- resets it to 0. A refusal continues the count only while the last recorded
-- error is that refusal too; every path that takes an artifact out of the
-- delete states (publication, re-registration, in any release) clears that
-- error, so the count restarts there even when the release doing it does not
-- know the column. On the 5th refusal in a row (after 10s, 20s, 40s and 80s of
-- backoff, a few minutes in all, so one misconfigured pod during a rollout
-- does not retire anything at once, and earlier failures of other kinds do
-- not count) the artifact becomes delete_fenced: delete_after is cleared and
-- the refusal stays in last_delete_error. The claim, due probe and GC index
-- cover only the states they name, so a fenced artifact is never claimed
-- again; the inventory counts it under its own state. Any other error, or a
-- success, settles exactly as before.
--
-- The fence itself is unchanged. The owner (the migration principal) lists
-- fenced artifacts with
-- opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1 (binding key,
-- object, workspace, state, since when; paged by id), and a fenced artifact
-- leaves the state only through
-- opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1, which
-- likewise only the owner can run:
--   'requeue' hands fenced artifacts of one binding back to GC
--     (delete_pending, counters reset), for when this deployment's
--     credential owns that binding again; GC then deletes them through the
--     fence as usual. Artifact ids may narrow it; null takes them all.
--   'reserve' moves the named fenced artifacts to delete_reserved before an
--     operator deletes their objects with the credential that owns them (for
--     example a reviewed ops job). Nothing but this routine moves a
--     reserved artifact: requeue, GC and re-registration all leave it, so it
--     cannot become live while its object is being deleted.
--   'deleted' then records that the named reserved objects were deleted, so
--     the ledger forgets them through the normal tombstone prune.
--   'release' hands reserved artifacts back to delete_fenced if the delete
--     did not happen.
-- All require a note, kept in last_delete_error; reserve, deleted and
-- release require the artifact ids, so artifacts fenced after the operator
-- listed them are never touched unseen and one operator never releases
-- another's reservation. Named ids must all be artifacts of that
-- binding in the state the resolution starts from, or nothing changes and it
-- raises. A provider-object re-registration, which revives a failed
-- artifact, is refused for a fenced or reserved one.
-- Reserve, deleted and release also require a reservation id the operator
-- picks (a fresh uuid per job), kept in delete_reservation: reserve stores
-- it, and deleted and release only act on artifacts reserved under that id.
-- So a retried release or deleted whose first call committed cannot touch a
-- newer reservation of the same artifact. Repeating a call with the same
-- reservation id is a no-op for artifacts it already moved.
--
-- Existing delete_failed artifacts whose last error is that refusal and that
-- had at least 5 attempts become delete_fenced here, inside the owner-visible
-- window the RLS backfill guard requires. Refusals were not counted apart
-- before, so this uses the attempt count: staging's 66 checkpoints bound to
-- "main" were refused on every one of their 11 attempts; production has no
-- such rows.
--
-- Rolling:
--   * The new column has a constant default, so adding it rewrites nothing
--     and the previous release's inserts fill it. No release reads it outside
--     these routines.
--   * delete_reservation is a new nullable column with no default; only the
--     resolve routine writes it.
--   * The state check is replaced in place NOT VALID (every existing row and
--     every write of the previous release still passes it) and validated in
--     1935 under SHARE UPDATE EXCLUSIVE.
--   * The settle routine keeps its signature, owner, grants and search_path,
--     so the previous release calls it unchanged and its fenced artifacts stop
--     too. The previous release never writes delete_fenced; its inventory
--     ignores states it does not know, and its publication, eviction and
--     re-registration paths name only states that exclude delete_fenced.
--   * The list and resolve routines are new and owner-only; no release calls
--     them.
--   * The table lock is taken in short 300ms attempts with retries, so
--     queued capture, publication and restore work never waits long behind
--     the migration.
DO $lock$
DECLARE
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      LOCK TABLE sandbox_checkpoint_artifacts IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$lock$;

SET LOCAL lock_timeout = '5s';

ALTER TABLE sandbox_checkpoint_artifacts
  ADD COLUMN delete_fence_refusals integer DEFAULT 0 NOT NULL,
  ADD COLUMN delete_reservation uuid,
  DROP CONSTRAINT sandbox_checkpoint_artifacts_state_check,
  ADD CONSTRAINT sandbox_checkpoint_artifacts_state_check CHECK (
    state IN (
      'candidate', 'current', 'previous', 'delete_pending',
      'deleting', 'delete_failed', 'delete_fenced', 'delete_reserved', 'deleted'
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
      fence_text constant text :=
        'Modal checkpoint deletion refused because the configured credential workspace changed';
      fence_refusal constant boolean := NOT coalesce(p_deleted, false)
        AND p_error = fence_text;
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
          WHEN fence_refusal AND (CASE WHEN last_delete_error = fence_text THEN delete_fence_refusals ELSE 0 END) + 1 >= 5 THEN 'delete_fenced'
          ELSE 'delete_failed'
        END,
        deleted_at = CASE WHEN p_deleted THEN pg_catalog.now() ELSE null END,
        delete_after = CASE
          WHEN p_deleted THEN null
          WHEN fence_refusal AND (CASE WHEN last_delete_error = fence_text THEN delete_fence_refusals ELSE 0 END) + 1 >= 5 THEN null
          ELSE pg_catalog.now()
            + pg_catalog.make_interval(secs => greatest(1000, p_retry_after_ms) / 1000.0)
        END,
        delete_fence_refusals = CASE
          WHEN fence_refusal THEN (CASE WHEN last_delete_error = fence_text THEN delete_fence_refusals ELSE 0 END) + 1
          ELSE 0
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
CREATE OR REPLACE FUNCTION opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(p_provider_binding_key text, p_resolution text, p_note text, p_artifact_ids uuid[], p_reservation uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    DECLARE
      maintenance_claim uuid;
      changed integer;
      named integer;
      already integer := 0;
      from_state text;
      to_state text;
    BEGIN
      IF p_provider_binding_key IS NULL
        OR pg_catalog.octet_length(p_provider_binding_key) NOT BETWEEN 1 AND 1024
      THEN
        RAISE EXCEPTION 'a provider binding key is required' USING ERRCODE = '22023';
      END IF;
      IF p_resolution IS NULL OR p_resolution NOT IN ('requeue', 'reserve', 'deleted', 'release') THEN
        RAISE EXCEPTION 'resolution must be requeue, reserve, deleted or release' USING ERRCODE = '22023';
      END IF;
      IF p_note IS NULL OR pg_catalog.length(pg_catalog.btrim(p_note)) NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'a note of 1 to 1000 characters is required' USING ERRCODE = '22023';
      END IF;
      IF p_artifact_ids IS NOT NULL
        AND (coalesce(pg_catalog.cardinality(p_artifact_ids), 0) NOT BETWEEN 1 AND 1000
          OR pg_catalog.array_position(p_artifact_ids, NULL) IS NOT NULL)
      THEN
        RAISE EXCEPTION 'artifact ids must be null or name 1 to 1000 artifacts, none null'
          USING ERRCODE = '22023';
      END IF;
      IF p_resolution IN ('reserve', 'deleted', 'release') AND p_artifact_ids IS NULL THEN
        RAISE EXCEPTION '%% needs the ids of the artifacts it applies to', p_resolution
          USING ERRCODE = '22023';
      END IF;
      IF p_resolution IN ('reserve', 'deleted', 'release') AND p_reservation IS NULL THEN
        RAISE EXCEPTION '%% needs the reservation id', p_resolution
          USING ERRCODE = '22023';
      END IF;
      from_state := CASE WHEN p_resolution IN ('requeue', 'reserve')
        THEN 'delete_fenced' ELSE 'delete_reserved' END;
      to_state := CASE p_resolution
        WHEN 'requeue' THEN 'delete_pending'
        WHEN 'reserve' THEN 'delete_reserved'
        WHEN 'deleted' THEN 'deleted'
        ELSE 'delete_fenced'
      END;
      SELECT pg_catalog.count(DISTINCT named_id)::integer INTO named
      FROM pg_catalog.unnest(p_artifact_ids) named_id;

      maintenance_claim := opengeni_private.maintenance_claim_open('checkpoint_gc');
      PERFORM pg_catalog.set_config('opengeni.sandbox_recovery_protocol_v2', '1', true);
      -- Artifacts an earlier call under the same reservation already moved
      -- count as done, so the operator can repeat a call whose answer was lost.
      IF p_resolution <> 'requeue' THEN
        SELECT pg_catalog.count(*)::integer INTO already
        FROM %1$I.sandbox_checkpoint_artifacts artifact
        WHERE artifact.state = to_state
          AND artifact.provider_binding_key = p_provider_binding_key
          AND artifact.delete_reservation = p_reservation
          AND artifact.id = ANY (p_artifact_ids);
      END IF;
      UPDATE %1$I.sandbox_checkpoint_artifacts artifact SET
        state = to_state,
        delete_after = CASE p_resolution WHEN 'requeue' THEN pg_catalog.now() ELSE null END,
        deleted_at = CASE p_resolution WHEN 'deleted' THEN pg_catalog.now() ELSE null END,
        delete_attempts = CASE p_resolution WHEN 'requeue' THEN 0 ELSE artifact.delete_attempts END,
        delete_fence_refusals = CASE p_resolution
          WHEN 'requeue' THEN 0 ELSE artifact.delete_fence_refusals
        END,
        delete_reservation = CASE p_resolution
          WHEN 'requeue' THEN null
          WHEN 'reserve' THEN p_reservation
          ELSE artifact.delete_reservation
        END,
        last_delete_error = pg_catalog.left(
          CASE p_resolution
            WHEN 'requeue' THEN 'requeued after delete_fenced: '
            WHEN 'reserve' THEN 'reserved for deletion outside GC: '
            WHEN 'deleted' THEN 'deleted outside GC after delete_fenced: '
            ELSE 'released back to delete_fenced: '
          END || pg_catalog.btrim(p_note),
          4000
        ),
        updated_at = pg_catalog.now()
      WHERE artifact.state = from_state
        AND artifact.provider_binding_key = p_provider_binding_key
        AND (p_artifact_ids IS NULL OR artifact.id = ANY (p_artifact_ids))
        AND (p_resolution IN ('requeue', 'reserve') OR artifact.delete_reservation = p_reservation);
      GET DIAGNOSTICS changed = ROW_COUNT;
      IF p_artifact_ids IS NOT NULL AND changed + already <> named THEN
        RAISE EXCEPTION '%% of the %% named artifacts are not %% artifacts of that binding and reservation; nothing changed',
          named - changed - already, named, from_state
          USING ERRCODE = '22023';
      END IF;
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
      RETURN changed;
    END;
    $body$;
  $create$, data_schema);

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(p_after_id uuid, p_limit integer) RETURNS TABLE(artifact_id uuid, provider_binding_key text, object_kind text, object_id text, workspace_id uuid, state text, state_since timestamp with time zone, last_delete_error text, reservation uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    DECLARE
      maintenance_claim uuid;
    BEGIN
      IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'limit must be between 1 and 1000' USING ERRCODE = '22023';
      END IF;
      maintenance_claim := opengeni_private.maintenance_claim_open('checkpoint_gc');
      RETURN QUERY
        SELECT artifact.id, artifact.provider_binding_key, artifact.object_kind,
          artifact.object_id, artifact.workspace_id, artifact.state,
          artifact.updated_at, artifact.last_delete_error,
          CASE WHEN artifact.state = 'delete_reserved' THEN artifact.delete_reservation END
        FROM %1$I.sandbox_checkpoint_artifacts artifact
        WHERE artifact.state IN ('delete_fenced', 'delete_reserved')
          AND (p_after_id IS NULL OR artifact.id > p_after_id)
        ORDER BY artifact.id
        LIMIT p_limit;
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END;
    $body$;
  $create$, data_schema);
END $install$;

REVOKE ALL ON FUNCTION opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1(text, text, text, uuid[], uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1(uuid, integer) FROM PUBLIC;

SELECT pg_catalog.set_config('opengeni.sandbox_recovery_protocol_v2', '1', true);

ALTER TABLE sandbox_checkpoint_artifacts NO FORCE ROW LEVEL SECURITY;

-- The deferred reference validator fires on a state change; run it at the
-- end of the backfill statement, so FORCE below finds no pending trigger
-- events on the table.
SET CONSTRAINTS sandbox_checkpoint_artifact_refs_guard IMMEDIATE;

UPDATE sandbox_checkpoint_artifacts SET
  state = 'delete_fenced',
  delete_after = null,
  delete_fence_refusals = delete_attempts,
  updated_at = now()
WHERE state = 'delete_failed'
  AND delete_attempts >= 5
  AND last_delete_error = 'Modal checkpoint deletion refused because the configured credential workspace changed';

ALTER TABLE sandbox_checkpoint_artifacts FORCE ROW LEVEL SECURITY;
