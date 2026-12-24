-- deployment-mode: rolling
-- Lets the runtime role use the two routines decision cards installed withheld:
--
-- - sync_decision_card_pushes_v1 (2143): a decision that lands first in a
--   person's stack alerts their phone.
-- - list_due_decision_cards_v1 (2233, replaced by 2235): a card closes with what
--   its agent said it would go on with when that time comes, and a decision that
--   waits where cards were turned off is taken back.
--
-- The previous release now knows both: its runtime posture accepts them granted
-- or withheld, and it checks before each use, so it starts using them as soon as
-- they are granted. Readiness requires them from this release on.
--
-- Every configured application role gets both, as provisioning does.
DO $decision_card_runtime_grant$
DECLARE
  application_role text;
  routine text;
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
    FOREACH routine IN ARRAY ARRAY[
      'opengeni_private.sync_decision_card_pushes_v1(uuid)',
      'opengeni_private.list_due_decision_cards_v1(integer)'
    ] LOOP
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO %I', routine, application_role);
    END LOOP;
  END LOOP;
END $decision_card_runtime_grant$;
