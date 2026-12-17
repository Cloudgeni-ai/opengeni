-- deployment-mode: rolling
-- The pinned previous binary knows the 1972 definer, including 2002's
-- fold/backfill implementation, and accepts it with or without EXECUTE.
-- Only change its ACL. Control workers discover the grant on their next
-- check and backfill in separate transactions, not under migration locks.
DO $charge_rollups_grant$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''),
        '["opengeni_app"]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles r ON r.rolname::text = configured.value
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(integer, boolean) TO %I',
      application_role
    );
  END LOOP;
END $charge_rollups_grant$;
