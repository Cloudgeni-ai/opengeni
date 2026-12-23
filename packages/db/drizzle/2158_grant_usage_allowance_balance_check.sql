-- deployment-mode: rolling
-- Grants the runtime role EXECUTE on the check of allowance balances against the
-- credit ledger (2148), which 2148 created withheld: the previous release now
-- knows the definer (its runtime posture accepts it granted or withheld, and its
-- control worker starts checking within minutes of the grant). Readiness
-- requires it from this release on.
--
-- Every configured application role gets it, as provisioning does.
DO $usage_allowance_balance_check_runtime_grant$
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
      'GRANT EXECUTE ON FUNCTION opengeni_private.check_usage_allowance_balances_v1(integer, integer) TO %I',
      application_role
    );
  END LOOP;
END $usage_allowance_balance_check_runtime_grant$;
