-- deployment-mode: rolling
-- Grants the runtime role EXECUTE on the lookup of whose personal machine a
-- chat runs on, which 0978 created withheld: the previous release now knows
-- the definer (its runtime posture accepts it granted or withheld, and its
-- claim, Steer and message paths use it as soon as it is granted). From then
-- on a message or Steer from anyone but the machine's owner waits for the
-- owner, instead of ending the owner's running turn and then being refused.
-- The lookup authorizes nothing; the attempt admission trigger still decides.
--
-- Every configured application role gets it, as provisioning does.
DO $session_machine_owner_runtime_grant$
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
      'GRANT EXECUTE ON FUNCTION opengeni_private.session_machine_owner_subject_v1(uuid, uuid, uuid) TO %I',
      application_role
    );
  END LOOP;
END $session_machine_owner_runtime_grant$;
