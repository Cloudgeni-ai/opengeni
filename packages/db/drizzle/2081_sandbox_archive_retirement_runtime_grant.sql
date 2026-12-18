-- deployment-mode: rolling
-- Grants the runtime role EXECUTE on the six workspace archive retirement
-- definers that 2036 created withheld (docs/workspace-archive-storage.md,
-- "Retiring unreferenced archives"): the previous release now knows them (its
-- runtime posture accepts them granted or withheld). Until now the sandbox
-- reaper's retirement reported itself unavailable in preview and enforce, and
-- the dry run needed the owner connection. Retirement stays off by default
-- (OPENGENI_SANDBOX_ARCHIVE_RETIREMENT); granting enables nothing by itself.
--
-- Every configured application role gets the six definers, as provisioning
-- does.
DO $sandbox_archive_retirement_runtime_grant$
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
      'opengeni_private.observe_sandbox_archive_objects_v1(jsonb, bigint)',
      'opengeni_private.sandbox_archive_retirement_due_v1(bigint, bigint, integer)',
      'opengeni_private.claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint)',
      'opengeni_private.settle_sandbox_archive_retirement_v1(text, uuid, boolean, text, bigint)',
      'opengeni_private.prune_sandbox_archive_retirements_v1(bigint, integer)',
      'opengeni_private.sandbox_archive_retirement_summary_v1(bigint, integer)'
    ] LOOP
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO %I', routine, application_role);
    END LOOP;
  END LOOP;
END $sandbox_archive_retirement_runtime_grant$;
