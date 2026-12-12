-- deployment-mode: rolling
-- Same owner, signature, and grants. Older workers skip non-native candidates.
-- This is discovery only. The capture claim checks the live and stored mode,
-- all holders and the admission ledger under the lease lock.
SET LOCAL lock_timeout = '5s';
-- Separate the physical read from permission to publish. An arrival can
-- revoke the latter while the original worker is still reading. Old workers
-- have no marker and their exclusive claims must never yield.
ALTER TABLE sandbox_leases
  ADD COLUMN IF NOT EXISTS archive_tar_reader_id uuid,
  ADD COLUMN IF NOT EXISTS archive_tar_reader_epoch integer,
  ADD COLUMN IF NOT EXISTS archive_tar_reader_until timestamptz;

DO $idle_modal_tar_interactions$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.list_idle_checkpoint_candidates(p_limit integer, p_interval_ms bigint)
  RETURNS TABLE(account_id uuid, workspace_id uuid, sandbox_group_id uuid, lease_epoch integer, instance_id text)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'pg_temp'
  AS $$
  DECLARE inventory_id uuid; due_before timestamptz;
  BEGIN
    IF p_limit < 1 OR p_limit > 100 OR p_limit IS NULL THEN RAISE EXCEPTION 'invalid checkpoint batch'; END IF;
    IF p_interval_ms IS NULL OR p_interval_ms < 1 THEN RAISE EXCEPTION 'invalid checkpoint interval'; END IF;
    due_before := now() - p_interval_ms * interval '1 millisecond';
    inventory_id := opengeni_private.open_session_tenancy_fence_inventory({{schema}}.session_tenancy_fence_target_schema());
    RETURN QUERY SELECT lease.account_id, lease.workspace_id, lease.sandbox_group_id,
      lease.lease_epoch, lease.instance_id
    FROM {{schema}}.sandbox_leases lease
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(lease.resume_state -> 'sessionState') = 'object'
      THEN lease.resume_state -> 'sessionState' ELSE lease.resume_state END AS data) session_state
    CROSS JOIN LATERAL (SELECT coalesce(
      session_state.data #>> '{providerState,workspacePersistence}',
      session_state.data ->> 'workspacePersistence') AS persistence) mode
    WHERE lease.backend = 'modal' AND lease.liveness = 'warm'
      AND lease.instance_id IS NOT NULL AND lease.turn_holders = 0 AND lease.refcount > 0
      AND lease.unobservable_command_drain_ids IS NULL
      AND lease.rotation_requested_at IS NULL
      AND NOT coalesce(lease.archive_tar_reader_epoch = lease.lease_epoch
        AND lease.archive_tar_reader_until > now(), false)
      AND (lease.reaper_hold_until IS NULL OR lease.reaper_hold_until <= now())
      AND (lease.archive_generation IS NULL OR lease.archive_generation < lease.workspace_generation
        OR lease.untracked_writer_since IS NOT NULL OR EXISTS (
          SELECT 1 FROM {{schema}}.sandbox_lease_holders writer
          WHERE writer.lease_id = lease.id AND writer.kind IN ('viewer', 'interaction')))
      AND (lease.archive_capture_last_attempt_at IS NULL OR lease.archive_capture_last_attempt_at <= due_before)
      AND (lease.idle_checkpoint_attempted_at IS NULL OR lease.idle_checkpoint_attempted_at <= due_before)
      AND (lease.archive_capture_id IS NULL OR (
        lease.archive_capture_published_at IS NULL AND lease.archive_capture_deadline_at <= now()
        AND lease.archive_capture_takeover_safe))
      AND (
        (mode.persistence = 'tar' AND EXISTS (
          SELECT 1 FROM {{schema}}.sandbox_lease_holders interaction
          WHERE interaction.lease_id = lease.id AND interaction.kind = 'interaction')
          AND NOT EXISTS (
            SELECT 1 FROM {{schema}}.sandbox_lease_holders blocker
            WHERE blocker.lease_id = lease.id AND blocker.kind <> 'interaction'))
        OR (mode.persistence IN ('snapshot_filesystem', 'snapshot_directory') AND NOT EXISTS (
          SELECT 1 FROM {{schema}}.sandbox_lease_holders holder
          WHERE holder.lease_id = lease.id AND holder.kind NOT IN ('viewer', 'interaction')
            AND NOT (holder.kind = 'process' AND EXISTS (
              SELECT 1 FROM {{schema}}.sandbox_retained_processes process
              WHERE process.holder_id = holder.holder_id
                AND process.lease_id = lease.id AND process.lease_epoch = lease.lease_epoch
                AND process.provider_instance_id = lease.instance_id AND process.state = 'active'))))
      )
    ORDER BY greatest(lease.archive_capture_last_attempt_at, lease.idle_checkpoint_attempted_at)
      NULLS FIRST, lease.id LIMIT p_limit;
    PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
  EXCEPTION WHEN OTHERS THEN
    PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
    RAISE;
  END $$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$idle_modal_tar_interactions$;
