-- deployment-mode: rolling
-- Grants the runtime EXECUTE on the idle pumps' read of when their work next
-- comes due, which 1714 withheld because the binary then in production did
-- not know the routine. The previous production release now contains 1714: it
-- knows the reader and accepts it with or without EXECUTE; this release
-- requires it. From here a pump that (re)starts or reconnects its listener
-- reads its queue's next due time, so work hinted while it was not listening
-- is claimed when due instead of at the pump's idle cap.
-- Every configured application role gets the grant, as provisioning does.
DO $queue_earliest_due_grant$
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
      'GRANT EXECUTE ON FUNCTION opengeni_private.queue_earliest_due_v1(text) TO %I',
      application_role
    );
  END LOOP;
END $queue_earliest_due_grant$;
