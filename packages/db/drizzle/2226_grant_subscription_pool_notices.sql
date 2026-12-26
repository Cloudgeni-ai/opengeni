-- deployment-mode: rolling
-- Grants the runtime role EXECUTE on the two routines behind the early warning
-- that a pool of subscription accounts is running out, which 2111 created
-- withheld: the previous release now knows both definers, and its runtime
-- posture accepts them granted or withheld. Readiness requires them from this
-- release on. This comes after 2225, which replaced both bodies: a worker of the
-- previous release may check within a minute of the grant, and 2225 ignores what
-- it writes, so nobody gets the old notice for each pool.
--
-- The first check tells people only about pools that are running out or empty
-- then; it reads nothing about earlier ones.
--
-- Every configured application role gets them, as provisioning does.
DO $subscription_pool_notices_runtime_grant$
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
      'GRANT EXECUTE ON FUNCTION
        opengeni_private.claim_subscription_pool_notice_sweep_v1(integer),
        opengeni_private.sync_subscription_pool_notice_v1(uuid, text, text, uuid, uuid[], text, timestamptz, timestamptz, text, text, text, jsonb)
        TO %I',
      application_role
    );
  END LOOP;
END $subscription_pool_notices_runtime_grant$;
