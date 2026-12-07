-- deployment-mode: rolling
-- Grants the runtime EXECUTE on two idle-pump definers that were withheld
-- because the binary then in production did not know them:
--   * queue_earliest_due_v1(text) (1714): when a pump's work next comes due.
--     A pump that (re)starts or reconnects its listener reads it, so work
--     hinted while it was not listening is claimed when due instead of at
--     the pump's idle cap.
--   * slack_interaction_delivery_open_v1() (1711): whether any Slack thread
--     waits for its chat's answer. The Slack answer pump then waits for a
--     hint while none is open instead of claiming every second.
-- The previous production release now contains 1714 (and 1711): it knows
-- both and accepts them with or without EXECUTE; this release requires them.
-- Every configured application role gets the grants, as provisioning does.
DO $idle_pump_grants$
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
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.slack_interaction_delivery_open_v1() TO %I',
      application_role
    );
  END LOOP;
END $idle_pump_grants$;
