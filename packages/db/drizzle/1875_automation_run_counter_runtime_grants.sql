-- deployment-mode: rolling
-- 1745 granted the invoker trigger's event table only to opengeni_app.
-- Grant the same table privileges that provisioning gives every configured
-- runtime role, so settlement and compaction work during a migration-only
-- upgrade. No trigger EXECUTE grant is needed to fire an installed trigger.
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  application_role text;
BEGIN
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(pg_catalog.current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT SELECT, INSERT, UPDATE ON TABLE %I.automation_run_counters TO %I',
      data_schema, application_role
    );
    EXECUTE pg_catalog.format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.automation_run_outcome_events TO %I',
      data_schema, application_role
    );
  END LOOP;
END
$migration$;
