-- deployment-mode: rolling
-- The organization-wide sandbox counts (1475, last redefined by 1574) also
-- return how many large compute boxes the organization runs, so a large box
-- is admitted under the same organization lock as every other running-box
-- limit (OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION) and the cap is exact.
--
-- large_boxes counts the warming, warm and draining compute leases that are
-- large: once the spawner recorded the size of the box it established
-- (opengeniWarmBilling.sizeRecorded), by that size; before then, by the size
-- the admission granted (opengeniWarmBilling.sizeAdmitted), so a box still
-- starting counts from the moment it was admitted. Like every other count it
-- leaves out a sleeping compute box no turn holds (1574).
--
-- A function's result columns cannot change in place, so it is dropped and
-- recreated in this transaction with the same arguments, security, search
-- path and body plus the new column, and its grants are restored as 1475 and
-- 1479 made them (PUBLIC revoked, every configured application role granted).
--
-- Rolling: the previous release selects the three columns it knows by name,
-- which the new result still has with the same meaning; it never reads the
-- fourth.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

DROP FUNCTION opengeni_private.organization_warm_sandbox_counts_v1(uuid, text, uuid);

DO $organization_large_sandbox_count$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.organization_warm_sandbox_counts_v1(
      p_account uuid, p_subject text, p_exclude_lease uuid)
    RETURNS TABLE(viewer_only_boxes integer, subject_viewer_only_boxes integer,
      running_boxes integer, large_boxes integer)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      prior_workspace text;
      member record;
      viewer_only integer := 0;
      subject_viewer_only integer := 0;
      running integer := 0;
      large integer := 0;
      part_viewer_only integer;
      part_subject integer;
      part_running integer;
      part_large integer;
    BEGIN
      IF p_account IS NULL OR p_account IS DISTINCT FROM opengeni_private.current_account_id() THEN
        RAISE EXCEPTION 'organization sandbox count scope mismatch' USING ERRCODE = '42501';
      END IF;
      prior_workspace := pg_catalog.current_setting('opengeni.workspace_id', true);
      FOR member IN SELECT w.id FROM workspaces w WHERE w.account_id = p_account ORDER BY w.id LOOP
        PERFORM pg_catalog.set_config('opengeni.workspace_id', member.id::text, true);
        SELECT
          pg_catalog.count(*) FILTER (WHERE lease.liveness IN ('warming', 'warm')
            AND lease.turn_holders = 0
            AND EXISTS (SELECT 1 FROM sandbox_lease_holders h
              WHERE h.lease_id = lease.id AND h.kind = 'viewer'))::integer,
          pg_catalog.count(*) FILTER (WHERE p_subject IS NOT NULL
            AND lease.liveness IN ('warming', 'warm')
            AND lease.turn_holders = 0
            AND EXISTS (SELECT 1 FROM sandbox_lease_holders h
              WHERE h.lease_id = lease.id AND h.kind = 'viewer'
                AND h.viewer_subject_id = p_subject))::integer,
          pg_catalog.count(*) FILTER (WHERE lease.liveness IN ('warming', 'warm', 'draining')
            AND lease.backend <> 'selfhosted')::integer,
          pg_catalog.count(*) FILTER (WHERE lease.liveness IN ('warming', 'warm', 'draining')
            AND lease.backend = 'compute'
            AND CASE WHEN lease.resume_state -> 'opengeniWarmBilling' ? 'sizeRecorded'
              THEN lease.resume_state #>> '{opengeniWarmBilling,sandboxSize}' = 'large'
              ELSE lease.resume_state #>> '{opengeniWarmBilling,sizeAdmitted}' = 'large'
            END)::integer
        INTO part_viewer_only, part_subject, part_running, part_large
        FROM sandbox_leases lease
        WHERE lease.account_id = p_account AND lease.workspace_id = member.id
          AND lease.id IS DISTINCT FROM p_exclude_lease
          -- A sleeping compute sandbox no turn holds runs nothing (1574).
          AND NOT (lease.backend = 'compute' AND lease.compute_asleep_since IS NOT NULL
            AND lease.turn_holders = 0);
        viewer_only := viewer_only + part_viewer_only;
        subject_viewer_only := subject_viewer_only + part_subject;
        running := running + part_running;
        large := large + part_large;
      END LOOP;
      PERFORM pg_catalog.set_config('opengeni.workspace_id', coalesce(prior_workspace, ''), true);
      RETURN QUERY SELECT viewer_only, subject_viewer_only, running, large;
    END
    $body$
  $definition$, data_schema);
END
$organization_large_sandbox_count$;

REVOKE ALL ON FUNCTION opengeni_private.organization_warm_sandbox_counts_v1(uuid, text, uuid)
  FROM PUBLIC;

DO $organization_large_sandbox_count_runtime_grant$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.organization_warm_sandbox_counts_v1(uuid, text, uuid) TO %I',
      application_role
    );
  END LOOP;
END $organization_large_sandbox_count_runtime_grant$;
