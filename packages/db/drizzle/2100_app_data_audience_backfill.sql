-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=500 lock-timeout=5s statement-timeout=120s
-- online-safety-exception: unbatched-data: each transaction settles at most 500 collections and 500 databases chosen by LIMIT among the rows 2092 flagged, committing before the next batch; it locks only those rows, and its reads of app syncs, marks and apps block no writer.
-- 2088's backfill, in batches while traffic continues: every collection and
-- database that 2092 flagged (rows that existed before the audience columns,
-- only on a database that never ran 2088's own backfill) and that the
-- previous release restricts becomes 'members', so what it already holds
-- stays from guests and its shared syncs keep running. The rule is 2088's:
--
-- * a row in site_tool_data_sources for the target (a mark the previous
--   release wrote before storing shared-account data), or
-- * the target of a shared sync that is not the app's own server code, live
--   or deleted until a reset a minute or more after its deletion (as the
--   previous release reads it), or
-- * the target of a live shared sync of the app's own server code (tool
--   opengeni/app_server_run) whose app's current version reaches shared
--   accounts (tools or vault secrets); its next run under the previous
--   release would have marked it. Code without them leaves its target alone.
--
-- Only a never-set audience (NULL) is set; nothing is ever made broader.
-- Each batch locks its rows in key order, settles them (pending = false)
-- and commits; the members marker trigger (2092) adds each new members-only
-- target's marker in the same transaction. A rerun after an interruption
-- continues with the rows still flagged, and the loop ends when none remain.
-- 2101 then checks the result. A database that ran 2088's own backfill has
-- no flagged row, so this changes nothing there.
--
-- The seven tables are FORCE RLS: migrate.ts runs this file with
-- opengeni.app_data_audience_backfill = 1 in each batch transaction, the
-- owner-only policies of 2093-2099; the statement sets the same
-- transaction-local value again where the RLS backfill guard reads it.
WITH capability AS MATERIALIZED (
  SELECT pg_catalog.set_config('opengeni.app_data_audience_backfill', '1', true) AS active
), collection_batch AS MATERIALIZED (
  SELECT c.workspace_id, c.id, c.site_id, 'collection:' || c.name AS target
  FROM capability, site_data_collections c
  WHERE capability.active = '1' AND c.audience_backfill_pending
  ORDER BY c.workspace_id, c.site_id, c.name
  LIMIT 500
  FOR NO KEY UPDATE OF c
), database_batch AS MATERIALIZED (
  SELECT d.workspace_id, d.site_id, 'sql' AS target
  FROM capability, site_sql_databases d
  WHERE capability.active = '1' AND d.audience_backfill_pending
  ORDER BY d.workspace_id, d.site_id
  LIMIT 500
  FOR NO KEY UPDATE OF d
), shared_syncs AS MATERIALIZED (
  SELECT t.workspace_id, (t.action ->> 'siteId')::uuid AS site_id,
    CASE WHEN jsonb_typeof(t.action -> 'target') = 'object' THEN 'sql'
      ELSE 'collection:' || (t.action ->> 'collection') END AS target,
    t.deleted_at,
    coalesce(t.action -> 'tool' ->> 'serverId' = 'opengeni'
      AND t.action -> 'tool' ->> 'toolName' = 'app_server_run', false) AS server_code
  FROM capability, scheduled_tasks t
  WHERE capability.active = '1'
    AND t.action ->> 'kind' = 'app_sync'
    AND t.action ->> 'mode' = 'shared'
    AND t.action ->> 'siteId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND (jsonb_typeof(t.action -> 'target') = 'object' OR t.action ->> 'collection' IS NOT NULL)
    AND (t.workspace_id IN (SELECT workspace_id FROM collection_batch)
      OR t.workspace_id IN (SELECT workspace_id FROM database_batch))
), restricted AS MATERIALIZED (
  SELECT m.workspace_id, m.site_id, m.target
  FROM site_tool_data_sources m
  JOIN (SELECT workspace_id, site_id, target FROM collection_batch
    UNION ALL SELECT workspace_id, site_id, target FROM database_batch) b
    ON b.workspace_id = m.workspace_id AND b.site_id = m.site_id AND b.target = m.target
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
    )
), collections_settled AS (
  UPDATE site_data_collections c
  SET audience = CASE
      WHEN c.audience IS NULL AND EXISTS (
        SELECT 1 FROM restricted r
        WHERE r.workspace_id = b.workspace_id AND r.site_id = b.site_id AND r.target = b.target)
      THEN 'members' ELSE c.audience END,
    audience_backfill_pending = false
  FROM collection_batch b
  WHERE c.workspace_id = b.workspace_id AND c.id = b.id
  RETURNING c.id
), databases_settled AS (
  UPDATE site_sql_databases d
  SET audience = CASE
      WHEN d.audience IS NULL AND EXISTS (
        SELECT 1 FROM restricted r
        WHERE r.workspace_id = b.workspace_id AND r.site_id = b.site_id AND r.target = b.target)
      THEN 'members' ELSE d.audience END,
    audience_backfill_pending = false
  FROM database_batch b
  WHERE d.workspace_id = b.workspace_id AND d.site_id = b.site_id
  RETURNING d.site_id
)
SELECT id FROM collections_settled
UNION ALL
SELECT site_id FROM databases_settled
