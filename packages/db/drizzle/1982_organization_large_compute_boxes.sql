-- deployment-mode: rolling
-- How many large compute boxes an organization runs, in one call, for the
-- large-size cap (OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION). Until this is
-- granted, admission counts them with one query per workspace of the
-- organization; this definer reads every workspace in a single round trip,
-- the way organization_warm_sandbox_counts_v1 (1475, 1574) does.
--
-- It counts the starting, warm and draining compute leases that are large:
-- once the spawner recorded the size of the box it established
-- (opengeniWarmBilling.sizeRecorded), by that size; before then, by the size
-- the admission granted (opengeniWarmBilling.sizeAdmitted), so a box still
-- starting counts from the moment it was admitted. Like the running-box
-- counts it leaves out a sleeping compute box no turn holds (1574).
--
-- As 0937, 0978, 1060 and 1917 explain, the previous release rejects a
-- runtime EXECUTE grant on a definer it doesn't know, so this migration grants
-- nothing (DEFERRED_RUNTIME_PRIVATE_ROUTINES): until a later migration grants
-- it, admission keeps counting workspace by workspace.
--
-- Rolling: a new definer nobody can call yet; the previous release never
-- reads it.
SET LOCAL lock_timeout = '5s';

DO $organization_large_compute_boxes$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.organization_large_compute_boxes_v1(
      p_account uuid, p_exclude_lease uuid)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      prior_workspace text;
      member record;
      large integer := 0;
      part_large integer;
    BEGIN
      IF p_account IS NULL OR p_account IS DISTINCT FROM opengeni_private.current_account_id() THEN
        RAISE EXCEPTION 'organization sandbox count scope mismatch' USING ERRCODE = '42501';
      END IF;
      prior_workspace := pg_catalog.current_setting('opengeni.workspace_id', true);
      FOR member IN SELECT w.id FROM workspaces w WHERE w.account_id = p_account ORDER BY w.id LOOP
        PERFORM pg_catalog.set_config('opengeni.workspace_id', member.id::text, true);
        SELECT pg_catalog.count(*)::integer
        INTO part_large
        FROM sandbox_leases lease
        WHERE lease.account_id = p_account AND lease.workspace_id = member.id
          AND lease.id IS DISTINCT FROM p_exclude_lease
          AND lease.backend = 'compute'
          AND lease.liveness IN ('warming', 'warm', 'draining')
          -- A sleeping compute sandbox no turn holds runs nothing (1574).
          AND NOT (lease.compute_asleep_since IS NOT NULL AND lease.turn_holders = 0)
          AND CASE WHEN lease.resume_state -> 'opengeniWarmBilling' ? 'sizeRecorded'
            THEN lease.resume_state #>> '{opengeniWarmBilling,sandboxSize}' = 'large'
            ELSE lease.resume_state #>> '{opengeniWarmBilling,sizeAdmitted}' = 'large'
          END;
        large := large + part_large;
      END LOOP;
      PERFORM pg_catalog.set_config('opengeni.workspace_id', coalesce(prior_workspace, ''), true);
      RETURN large;
    END
    $body$
  $definition$, data_schema);
END
$organization_large_compute_boxes$;

REVOKE ALL ON FUNCTION opengeni_private.organization_large_compute_boxes_v1(uuid, uuid)
  FROM PUBLIC;

COMMENT ON FUNCTION opengeni_private.organization_large_compute_boxes_v1(uuid, uuid) IS
  'Count of an organization''s running or starting large compute boxes (sleeping boxes no turn holds excluded), for the large-size cap. Exact account scope.';
