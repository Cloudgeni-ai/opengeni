-- deployment-mode: rolling
-- A person's own computer that is set up again (a reinstall, or the agent
-- enrolled anew) gets a new key and so a new enrollment, while the old one
-- stays active and offline until the person removes it. The Chrome profile
-- on that computer keeps its id (it lives in the profile's own storage), so
-- when it announces itself to the new enrollment it is the same profile, now
-- reachable only through the new one. The guard let a profile move only from
-- a revoked enrollment, so that profile stayed on the old, unreachable
-- machine and agents saw it there.
--
-- A profile may now also move from an active enrollment whose machine is not
-- connected (no connection, a goodbye, or a lapsed lease) when both
-- enrollments are the same person's own machines: personal scope and the
-- same organization membership. A machine that is connected, or one that
-- belongs to anyone else or to the workspace, keeps its profiles as before.
-- Rolling: the previous release never asks for this move, and this guard
-- accepts every move the previous one did. CREATE OR REPLACE keeps the
-- owner, grants and the trigger, but not the function's search_path, which
-- is pinned again below with pg_temp last (as 1866 did for this guard).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE OR REPLACE FUNCTION opengeni_private.attached_browser_devices_update_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  enrollment_transfer_allowed boolean;
BEGIN
  IF ROW(
    NEW.id, NEW.account_id, NEW.workspace_id, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.id, OLD.account_id, OLD.workspace_id, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'Attached browser endpoint identity cannot change'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id THEN
    SELECT
      EXISTS (
        SELECT 1
        FROM enrollments previous_enrollment
        JOIN enrollments next_enrollment
          ON next_enrollment.id = NEW.enrollment_id
         AND next_enrollment.account_id = NEW.account_id
         AND next_enrollment.workspace_id = NEW.workspace_id
         AND next_enrollment.status = 'active'
        WHERE previous_enrollment.id = OLD.enrollment_id
          AND previous_enrollment.account_id = OLD.account_id
          AND previous_enrollment.workspace_id = OLD.workspace_id
          AND (
            previous_enrollment.status = 'revoked'
            OR (
              previous_enrollment.status = 'active'
              AND (
                previous_enrollment.connection_instance_id IS NULL
                OR previous_enrollment.went_offline_at IS NOT NULL
                OR coalesce(
                  previous_enrollment.connection_lease_expires_at <= clock_timestamp(),
                  true
                )
              )
              AND previous_enrollment.authority_scope = 'user'
              AND next_enrollment.authority_scope = 'user'
              AND previous_enrollment.owner_organization_membership_id IS NOT NULL
              AND previous_enrollment.owner_organization_membership_id
                = next_enrollment.owner_organization_membership_id
            )
          )
      )
    INTO enrollment_transfer_allowed;

    IF NOT coalesce(enrollment_transfer_allowed, false) THEN
      RAISE EXCEPTION 'Attached browser endpoint enrollment can move only from a revoked enrollment, or from the same person''s own offline machine, to an active one'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.last_seen_at < OLD.last_seen_at OR NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'Attached browser endpoint time cannot move backwards'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.connection_generation = OLD.connection_generation
     AND NEW.inventory_revision < OLD.inventory_revision THEN
    RAISE EXCEPTION 'Attached browser inventory revision cannot move backwards'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

-- Unless pg_temp is listed last, a caller's temporary relation named
-- enrollments would be read in place of the real one.
DO $guard_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.attached_browser_devices_update_guard() SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$guard_search_path$;
