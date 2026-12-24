-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: 2174 already filled every older row, so this updates only browsers opened since then that no person used, at most some hundreds a day in the largest deployment measured, in one short statement.
-- Grants the runtime role EXECUTE on the list of agents' unused browsers, which
-- 2174 created withheld: the previous release now knows it (its runtime posture
-- accepts it granted or withheld). The clean-up stays a deployment setting and
-- off by default (docs/connected-machines.md, "Unused browsers"); granting
-- enables nothing by itself.
--
-- First it marks every browser that exists now as "unknown, so treated as a
-- person", like 2174 did. While 2174 rolled out, processes of the release
-- before it did not record a person's use, so a browser from those minutes can
-- look as if only agents used it. The release with this migration follows one
-- that has 2174 everywhere, so its own time is a safe limit that needs no guess
-- about when that rollout ended. Browsers agents opened between the two
-- migrations are kept too; only ones created from now on can be removed. (A
-- deployment that skips the release in between runs both migrations while its
-- old processes still work, so for browsers made in those minutes a person's
-- use can go unrecorded.)
--
-- browser_sessions forces row security on its owner too, so the update needs
-- the owner window. That and the update of a small table hold ACCESS EXCLUSIVE
-- for a moment: each attempt waits at most 300 ms for it, and a busy table is
-- retried after a short random pause.
DO $mark_earlier_browsers$
DECLARE
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      ALTER TABLE browser_sessions NO FORCE ROW LEVEL SECURITY;
      UPDATE browser_sessions SET person_last_used_at = now()
      WHERE person_last_used_at IS NULL;
      ALTER TABLE browser_sessions FORCE ROW LEVEL SECURITY;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END $mark_earlier_browsers$;

COMMENT ON COLUMN browser_sessions.person_last_used_at IS
  'When someone other than an agent last used or watched this browser, or an agent last used a saved password or passkey in it; NULL when neither happened. On rows from before migration 2188 it can be the time of 2174 or 2188, which means: unknown, so treated as a person.';

-- Every configured application role gets it, as provisioning does.
DO $unused_agent_browsers_runtime_grant$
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
      'GRANT EXECUTE ON FUNCTION opengeni_private.unused_agent_browsers_v1(bigint, integer, uuid) TO %I',
      application_role
    );
  END LOOP;
END $unused_agent_browsers_runtime_grant$;
