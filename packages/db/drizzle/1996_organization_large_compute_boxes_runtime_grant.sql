-- deployment-mode: rolling
-- Grants the runtime role EXECUTE on the organization-wide large compute box
-- count (1982), which 1982 created withheld: the previous release now knows
-- the definer (its runtime posture accepts it granted or withheld).
-- Readiness requires it from this release on, and the large-size cap reads
-- one organization-wide count under the organization lock instead of one
-- query per workspace.
--
-- Every configured application role gets it, as provisioning does.
DO $organization_large_compute_boxes_runtime_grant$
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
      'GRANT EXECUTE ON FUNCTION opengeni_private.organization_large_compute_boxes_v1(uuid, uuid) TO %I',
      application_role
    );
  END LOOP;
END $organization_large_compute_boxes_runtime_grant$;
