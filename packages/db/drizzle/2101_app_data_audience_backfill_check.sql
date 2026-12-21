-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: after 2100 the update touches only targets restricted after their batch (normally none), and the marker insert only members-only targets without their marker (normally none); the reads take no lock that blocks writers.
-- Checks 2100's backfill before 2102-2108 close the owner-only policies,
-- so the previous release's safeguards (its marks, the members markers and
-- the triggers of 2092) are proven to cover every target first. In one
-- snapshot it records every target the previous release restricts (2100's
-- rule), then:
--
-- * fails if any row 2092 flagged is still unsettled;
-- * makes 'members' every settled target with a never-set audience that is
--   restricted now (a shared sync the previous release saved after the
--   target's batch), as 2088 would have had it committed now, and fails if
--   any recorded target that 2100 settled is still never set: no restricted
--   target is left broader than members;
-- * adds the members marker of any members-only target without one (as 2088
--   did; normally none, the triggers keep them) and fails if one is still
--   missing.
--
-- Nothing here waits for a lock that traffic needs: reads take ACCESS SHARE
-- and the updates lock only the rows they change. The temporary table goes
-- with the transaction. A database that ran 2088's own backfill has no
-- settled row, so only the marker check applies there.
--
-- FORCE RLS: the block sets opengeni.app_data_audience_backfill for this
-- transaction, the owner-only policies of 2093-2099.
SET LOCAL statement_timeout = '5min';

DO $app_data_audience_converged$
DECLARE
  unsettled bigint;
  narrowed bigint;
  broader bigint;
  unmarked bigint;
BEGIN
  PERFORM pg_catalog.set_config('opengeni.app_data_audience_backfill', '1', true);

  SELECT count(*) INTO unsettled FROM (
    SELECT 1 FROM site_data_collections c
    WHERE pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
      AND c.audience_backfill_pending
    UNION ALL
    SELECT 1 FROM site_sql_databases d
    WHERE pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
      AND d.audience_backfill_pending
  ) flagged;
  IF unsettled > 0 THEN
    RAISE EXCEPTION 'app data audience backfill left % rows unsettled', unsettled;
  END IF;

  CREATE TEMPORARY TABLE app_data_audience_restricted ON COMMIT DROP AS
  WITH shared_syncs AS (
    SELECT t.workspace_id, (t.action ->> 'siteId')::uuid AS site_id,
      CASE WHEN jsonb_typeof(t.action -> 'target') = 'object' THEN 'sql'
        ELSE 'collection:' || (t.action ->> 'collection') END AS target,
      t.deleted_at,
      coalesce(t.action -> 'tool' ->> 'serverId' = 'opengeni'
        AND t.action -> 'tool' ->> 'toolName' = 'app_server_run', false) AS server_code
    FROM scheduled_tasks t
    WHERE pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
      AND t.action ->> 'kind' = 'app_sync'
      AND t.action ->> 'mode' = 'shared'
      AND t.action ->> 'siteId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      AND (jsonb_typeof(t.action -> 'target') = 'object' OR t.action ->> 'collection' IS NOT NULL)
  )
  SELECT m.workspace_id, m.site_id, m.target FROM site_tool_data_sources m
  UNION
  SELECT s.workspace_id, s.site_id, s.target FROM shared_syncs s
  WHERE NOT s.server_code AND (s.deleted_at IS NULL OR NOT EXISTS (
    SELECT 1 FROM site_tool_data_resets r
    WHERE r.workspace_id = s.workspace_id AND r.site_id = s.site_id AND r.target = s.target
      AND r.reset_at - interval '1 minute' >= s.deleted_at
  ))
  UNION
  SELECT s.workspace_id, s.site_id, s.target FROM shared_syncs s
  JOIN workspace_artifacts a ON a.workspace_id = s.workspace_id AND a.id = s.site_id
  JOIN workspace_artifact_versions v
    ON v.workspace_id = a.workspace_id AND v.artifact_id = a.id AND v.id = a.current_version_id
  WHERE s.server_code AND s.deleted_at IS NULL
    AND jsonb_typeof(v.server_manifest) = 'object'
    AND (
      (jsonb_typeof(v.server_manifest -> 'tools') = 'array'
        AND jsonb_array_length(v.server_manifest -> 'tools') > 0)
      OR (jsonb_typeof(v.server_manifest -> 'secrets') = 'array'
        AND jsonb_array_length(v.server_manifest -> 'secrets') > 0)
    );

  WITH collections AS (
    UPDATE site_data_collections c SET audience = 'members'
    FROM app_data_audience_restricted r
    WHERE r.workspace_id = c.workspace_id AND r.site_id = c.site_id
      AND r.target = 'collection:' || c.name
      AND c.audience_backfill_pending = false AND c.audience IS NULL
    RETURNING 1
  ), databases AS (
    UPDATE site_sql_databases d SET audience = 'members'
    FROM app_data_audience_restricted r
    WHERE r.workspace_id = d.workspace_id AND r.site_id = d.site_id AND r.target = 'sql'
      AND d.audience_backfill_pending = false AND d.audience IS NULL
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM collections) + (SELECT count(*) FROM databases) INTO narrowed;

  SELECT count(*) INTO broader FROM app_data_audience_restricted r
  WHERE EXISTS (
      SELECT 1 FROM site_data_collections c
      WHERE r.workspace_id = c.workspace_id AND r.site_id = c.site_id
        AND r.target = 'collection:' || c.name
        AND c.audience_backfill_pending = false AND c.audience IS NULL)
    OR EXISTS (
      SELECT 1 FROM site_sql_databases d
      WHERE r.workspace_id = d.workspace_id AND r.site_id = d.site_id AND r.target = 'sql'
        AND d.audience_backfill_pending = false AND d.audience IS NULL);
  IF broader > 0 THEN
    RAISE EXCEPTION 'app data audience backfill left % restricted targets with a broader audience', broader;
  END IF;

  INSERT INTO site_tool_data_sources (account_id, workspace_id, site_id, target, connector, route, shared)
  SELECT c.account_id, c.workspace_id, c.site_id, 'collection:' || c.name, 'vault', 'members', false
  FROM site_data_collections c WHERE c.audience = 'members'
  UNION ALL
  SELECT d.account_id, d.workspace_id, d.site_id, 'sql', 'vault', 'members', false
  FROM site_sql_databases d WHERE d.audience = 'members'
  ON CONFLICT (workspace_id, site_id, target, connector, route) DO NOTHING;

  SELECT count(*) INTO unmarked FROM (
    SELECT c.workspace_id, c.site_id, 'collection:' || c.name AS target
    FROM site_data_collections c WHERE c.audience = 'members'
    UNION ALL
    SELECT d.workspace_id, d.site_id, 'sql' FROM site_sql_databases d WHERE d.audience = 'members'
  ) t
  WHERE NOT EXISTS (
    SELECT 1 FROM site_tool_data_sources s
    WHERE s.workspace_id = t.workspace_id AND s.site_id = t.site_id AND s.target = t.target
      AND s.connector = 'vault' AND s.route = 'members');
  IF unmarked > 0 THEN
    RAISE EXCEPTION 'app data audience backfill left % members-only targets without their marker', unmarked;
  END IF;
  RAISE NOTICE 'app data audiences: % restricted targets set to members after their batch', narrowed;
END
$app_data_audience_converged$;
