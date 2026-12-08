-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: the updates touch only the collections and databases that already hold shared-account data (marked targets and shared sync targets), a handful per app, and the reads are one pass over the marks and the app sync schedules.
-- Collection and database audiences, and grants of server code to the app's
-- own principal (docs/app-server-code.md, "Authority" and "Data from shared
-- accounts").
--
-- * site_data_collections.audience, site_sql_databases.audience: who a
--   collection or an app's SQL database is for, declared in the app's schema.
--   'app' (the default) is everyone the app reaches; 'members' is only live
--   members of the app's workspace. Data from the workspace's shared accounts
--   (a shared sync, server code with tools or secrets) is written only into
--   'members', checked when it is written.
-- * Backfill: every collection and database the previous release restricts
--   (a row in site_tool_data_sources, or the target of a shared sync, deleted
--   ones too until a reset after their deletion) becomes 'members', so what
--   it already holds stays from guests and its shared syncs keep running.
--   The check at the end fails the migration if any such target is left out.
-- * Trigger: while the previous release still runs in a rolling deploy, it
--   records its shared-account writes in site_tool_data_sources; each such
--   row makes its target 'members' here too. Dropped with the table in a
--   later release.
-- * app_server_grants: one version's server code (by digest) granted to the
--   app's own principal by a person who manages the app. Runs then need no
--   live person; a version without a grant is granted on its first run by
--   whoever made it current, while they still may, as the previous release
--   checks on every run. No backfill: the first run of each version grants it.
--
-- Rolling: new columns with constant defaults (no rewrite) and NOT VALID
-- checks, a new table and an invoker trigger. The previous release neither
-- reads nor writes the new columns or table, and keeps enforcing its own
-- marks.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE site_data_collections ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'app';
ALTER TABLE site_data_collections
  ADD CONSTRAINT site_data_collections_audience_check CHECK (audience IN ('app', 'members')) NOT VALID;
COMMENT ON COLUMN site_data_collections.audience IS 'Who the collection is for: app (everyone the app reaches) or members (live workspace members only; may hold shared-account data).';

ALTER TABLE site_sql_databases ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'app';
ALTER TABLE site_sql_databases
  ADD CONSTRAINT site_sql_databases_audience_check CHECK (audience IN ('app', 'members')) NOT VALID;
COMMENT ON COLUMN site_sql_databases.audience IS 'Who the app''s SQL database is for: app or members (live workspace members only; may hold shared-account data).';

-- The backfill reads and writes FORCE-RLS tables as their owner
-- (docs/force-rls-migration-backfills.md): open the owner-only window for
-- this transaction only. The application role stays policy-bound throughout.
ALTER TABLE site_data_collections NO FORCE ROW LEVEL SECURITY;
ALTER TABLE site_sql_databases NO FORCE ROW LEVEL SECURITY;
ALTER TABLE site_tool_data_sources NO FORCE ROW LEVEL SECURITY;
ALTER TABLE site_tool_data_resets NO FORCE ROW LEVEL SECURITY;
ALTER TABLE scheduled_tasks NO FORCE ROW LEVEL SECURITY;

CREATE TEMPORARY TABLE restricted_app_data_targets ON COMMIT DROP AS
WITH shared_syncs AS (
  SELECT t.workspace_id, (t.action ->> 'siteId')::uuid AS site_id,
    CASE WHEN jsonb_typeof(t.action -> 'target') = 'object' THEN 'sql'
      ELSE 'collection:' || (t.action ->> 'collection') END AS target,
    t.deleted_at
  FROM scheduled_tasks t
  WHERE t.action ->> 'kind' = 'app_sync'
    AND t.action ->> 'mode' = 'shared'
    AND t.action ->> 'siteId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND (jsonb_typeof(t.action -> 'target') = 'object' OR t.action ->> 'collection' IS NOT NULL)
)
SELECT workspace_id, site_id, target FROM site_tool_data_sources
UNION
SELECT s.workspace_id, s.site_id, s.target FROM shared_syncs s
WHERE s.deleted_at IS NULL OR NOT EXISTS (
  -- As the previous release reads it: a reset a minute or more after the
  -- sync's deletion removed what it stored.
  SELECT 1 FROM site_tool_data_resets r
  WHERE r.workspace_id = s.workspace_id AND r.site_id = s.site_id AND r.target = s.target
    AND r.reset_at - interval '1 minute' >= s.deleted_at
);

DO $backfill$
DECLARE
  targets bigint;
  collections_updated bigint;
  databases_updated bigint;
  left_out bigint;
BEGIN
  SELECT count(*) INTO targets FROM restricted_app_data_targets;

  UPDATE site_data_collections c SET audience = 'members'
  FROM restricted_app_data_targets t
  WHERE t.workspace_id = c.workspace_id AND t.site_id = c.site_id
    AND t.target = 'collection:' || c.name AND c.audience <> 'members';
  GET DIAGNOSTICS collections_updated = ROW_COUNT;

  UPDATE site_sql_databases d SET audience = 'members'
  FROM restricted_app_data_targets t
  WHERE t.workspace_id = d.workspace_id AND t.site_id = d.site_id
    AND t.target = 'sql' AND d.audience <> 'members';
  GET DIAGNOSTICS databases_updated = ROW_COUNT;

  SELECT count(*) INTO left_out FROM restricted_app_data_targets t
  WHERE EXISTS (
      SELECT 1 FROM site_data_collections c
      WHERE t.workspace_id = c.workspace_id AND t.site_id = c.site_id
        AND t.target = 'collection:' || c.name AND c.audience <> 'members')
    OR EXISTS (
      SELECT 1 FROM site_sql_databases d
      WHERE t.workspace_id = d.workspace_id AND t.site_id = d.site_id
        AND t.target = 'sql' AND d.audience <> 'members');
  IF left_out > 0 THEN
    RAISE EXCEPTION 'app data audience backfill left % restricted targets with a broader audience', left_out;
  END IF;
  RAISE NOTICE 'app data audiences: % restricted targets, % collections and % databases set to members',
    targets, collections_updated, databases_updated;
END
$backfill$;

ALTER TABLE site_data_collections FORCE ROW LEVEL SECURITY;
ALTER TABLE site_sql_databases FORCE ROW LEVEL SECURITY;
ALTER TABLE site_tool_data_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE site_tool_data_resets FORCE ROW LEVEL SECURITY;
ALTER TABLE scheduled_tasks FORCE ROW LEVEL SECURITY;

-- A restriction the previous release records during the rollout makes its
-- target members-only here too. Invoker rights: the writer's own workspace
-- row-level security applies to the update.
CREATE FUNCTION app_data_audience_from_tool_data_mark() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.target = 'sql' THEN
    UPDATE site_sql_databases SET audience = 'members'
    WHERE workspace_id = NEW.workspace_id AND site_id = NEW.site_id AND audience <> 'members';
  ELSIF NEW.target LIKE 'collection:%' THEN
    UPDATE site_data_collections SET audience = 'members'
    WHERE workspace_id = NEW.workspace_id AND site_id = NEW.site_id
      AND name = substr(NEW.target, 12) AND audience <> 'members';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_data_audience_from_tool_data_mark() FROM PUBLIC;

DO $audience_search_path$
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION app_data_audience_from_tool_data_mark() SET search_path = pg_catalog, %I, pg_temp',
    current_schema());
END
$audience_search_path$;

CREATE TRIGGER site_tool_data_sources_audience
  AFTER INSERT OR UPDATE ON site_tool_data_sources
  FOR EACH ROW EXECUTE FUNCTION app_data_audience_from_tool_data_mark();

CREATE TABLE app_server_grants (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  site_id uuid NOT NULL,
  -- The version's server code digest (main, files, egress, secrets, tools).
  digest text NOT NULL,
  -- Declared server id -> connector (canonical server id), as resolved when granted.
  tool_connectors jsonb NOT NULL DEFAULT '{}'::jsonb,
  granted_by_subject_id text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_server_grants_pkey PRIMARY KEY (workspace_id, site_id, digest),
  CONSTRAINT app_server_grants_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT app_server_grants_tool_connectors_check
    CHECK (jsonb_typeof(tool_connectors) = 'object' AND octet_length(tool_connectors::text) <= 65536),
  CONSTRAINT app_server_grants_granted_by_check
    CHECK (char_length(granted_by_subject_id) BETWEEN 1 AND 1024),
  CONSTRAINT app_server_grants_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT app_server_grants_site_fk FOREIGN KEY (workspace_id, site_id)
    REFERENCES workspace_artifacts(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE app_server_grants IS 'Server code versions (by digest) a person who manages the app granted to the app''s own principal; owned by the workspace.';

ALTER TABLE app_server_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_server_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON app_server_grants
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

DO $grants$
DECLARE
  application_role name;
BEGIN
  REVOKE ALL ON TABLE app_server_grants FROM PUBLIC;
  FOR application_role IN
    SELECT role.rolname FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) AS configured(value) JOIN pg_roles role ON role.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE app_server_grants FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE app_server_grants TO %I', application_role);
  END LOOP;
END
$grants$;
