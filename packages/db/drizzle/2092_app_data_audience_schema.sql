-- deployment-mode: rolling
-- The schema part of 2088 (collection and database audiences, the rolling
-- deploy triggers and app_server_grants; docs/app-server-code.md,
-- "Authority" and "Data from shared accounts"), without its backfill.
--
-- 2088 also backfilled audiences inside its own transaction after setting
-- seven FORCE-RLS tables NO FORCE ROW LEVEL SECURITY, so it held ACCESS
-- EXCLUSIVE on scheduled_tasks, workspace_artifacts and the app data tables
-- for the whole scan and every schedule read and artifact access queued
-- behind it. Shipped migration files never change, so migrate.ts
-- (SUPERSEDED_MIGRATIONS) runs this file's body in place of 2088's on a
-- database that has not applied 2088 yet, recorded as 2088, and this file
-- runs again at its own position. Every statement here is idempotent: on a
-- database that applied 2088 (or this body in its place) it changes nothing.
--
-- * site_data_collections.audience, site_sql_databases.audience: who a
--   collection or an app's SQL database is for. NULL (rows the previous
--   release or a client that sets no audience creates) means none was
--   chosen: read as 'app', and made 'members' by the first write of a shared
--   sync into it. 'members' is only live members of the app's workspace.
-- * audience_backfill_pending: true on every row that already existed when
--   this body added the audience columns, that is, only on a database that
--   never ran 2088's own backfill; NULL on every other row and on every
--   database that did. 2093-2099 open owner-only policies, 2100 sets those
--   rows' audiences in batches while traffic continues (what the previous
--   release restricts becomes 'members', as 2088 did), 2101 checks the
--   result, and 2102-2108 drop the policies and this column. Neither release
--   reads or writes it.
-- * Triggers (unchanged from 2088): a mark the previous release writes in
--   site_tool_data_sources during the rollout makes its target 'members';
--   every 'members' target keeps one members marker (connector 'vault',
--   route 'members') there for the previous release, which a reset by
--   either release cannot remove while the target stays 'members'.
-- * app_server_grants (unchanged from 2088): one version's server code (by
--   digest) granted to the app's own principal. No backfill.
--
-- Rolling: nullable columns (no rewrite; the pending flag is a constant
-- default kept in the catalog, then dropped), NOT VALID checks, a new table
-- and invoker triggers; no row is read or written. The previous release
-- neither reads nor writes the new columns or table, and keeps enforcing its
-- own marks. Lock waits use the runner's bounded lock timeout and retries.
SET LOCAL statement_timeout = '1min';

-- Before the audience columns exist: this body runs in place of 2088, so
-- every existing row still needs 2088's backfill.
DO $audience_backfill_pending$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_attribute
    WHERE attrelid = 'site_data_collections'::regclass AND attname = 'audience'
      AND NOT attisdropped
  ) THEN
    ALTER TABLE site_data_collections ADD COLUMN audience_backfill_pending boolean DEFAULT true;
    ALTER TABLE site_data_collections ALTER COLUMN audience_backfill_pending DROP DEFAULT;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_attribute
    WHERE attrelid = 'site_sql_databases'::regclass AND attname = 'audience'
      AND NOT attisdropped
  ) THEN
    ALTER TABLE site_sql_databases ADD COLUMN audience_backfill_pending boolean DEFAULT true;
    ALTER TABLE site_sql_databases ALTER COLUMN audience_backfill_pending DROP DEFAULT;
  END IF;
END
$audience_backfill_pending$;
ALTER TABLE site_data_collections ADD COLUMN IF NOT EXISTS audience_backfill_pending boolean;
ALTER TABLE site_sql_databases ADD COLUMN IF NOT EXISTS audience_backfill_pending boolean;

ALTER TABLE site_data_collections ADD COLUMN IF NOT EXISTS audience text;
ALTER TABLE site_sql_databases ADD COLUMN IF NOT EXISTS audience text;
DO $audience_checks$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_constraint
    WHERE conrelid = 'site_data_collections'::regclass
      AND conname = 'site_data_collections_audience_check'
  ) THEN
    ALTER TABLE site_data_collections
      ADD CONSTRAINT site_data_collections_audience_check CHECK (audience IN ('app', 'members')) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_constraint
    WHERE conrelid = 'site_sql_databases'::regclass
      AND conname = 'site_sql_databases_audience_check'
  ) THEN
    ALTER TABLE site_sql_databases
      ADD CONSTRAINT site_sql_databases_audience_check CHECK (audience IN ('app', 'members')) NOT VALID;
  END IF;
END
$audience_checks$;
COMMENT ON COLUMN site_data_collections.audience IS 'Who the collection is for: app (everyone the app reaches) or members (live workspace members only; may hold shared-account data). NULL: not chosen, read as app; the first write of a shared sync into it makes it members.';
COMMENT ON COLUMN site_sql_databases.audience IS 'Who the app''s SQL database is for: app or members (live workspace members only; may hold shared-account data). NULL: not chosen, read as app; the first write of a shared sync into it makes it members.';

-- A restriction the previous release records during the rollout makes its
-- target members-only here too. Invoker rights: the writer's own workspace
-- row-level security applies to the update.
CREATE OR REPLACE FUNCTION app_data_audience_from_tool_data_mark() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.target = 'sql' THEN
    UPDATE site_sql_databases SET audience = 'members'
    WHERE workspace_id = NEW.workspace_id AND site_id = NEW.site_id AND audience IS DISTINCT FROM 'members';
  ELSIF NEW.target LIKE 'collection:%' THEN
    UPDATE site_data_collections SET audience = 'members'
    WHERE workspace_id = NEW.workspace_id AND site_id = NEW.site_id
      AND name = substr(NEW.target, 12) AND audience IS DISTINCT FROM 'members';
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

CREATE OR REPLACE TRIGGER site_tool_data_sources_audience
  AFTER INSERT OR UPDATE ON site_tool_data_sources
  FOR EACH ROW EXECUTE FUNCTION app_data_audience_from_tool_data_mark();

-- The members marker follows a collection's audience. Invoker rights: the
-- writer's own workspace row-level security applies.
CREATE OR REPLACE FUNCTION app_data_collection_members_marker() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.audience = 'members' THEN
      DELETE FROM site_tool_data_sources
      WHERE workspace_id = OLD.workspace_id AND site_id = OLD.site_id
        AND target = 'collection:' || OLD.name AND connector = 'vault' AND route = 'members';
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.audience = 'members' AND (NEW.audience IS DISTINCT FROM 'members' OR NEW.name <> OLD.name) THEN
      DELETE FROM site_tool_data_sources
      WHERE workspace_id = OLD.workspace_id AND site_id = OLD.site_id
        AND target = 'collection:' || OLD.name AND connector = 'vault' AND route = 'members';
    END IF;
  END IF;
  IF NEW.audience = 'members' THEN
    INSERT INTO site_tool_data_sources
      (account_id, workspace_id, site_id, target, connector, route, shared)
    VALUES (NEW.account_id, NEW.workspace_id, NEW.site_id, 'collection:' || NEW.name,
      'vault', 'members', false)
    ON CONFLICT (workspace_id, site_id, target, connector, route) DO NOTHING;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app_data_collection_members_marker() FROM PUBLIC;

-- The members marker follows the app's SQL database's audience.
CREATE OR REPLACE FUNCTION app_data_database_members_marker() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.audience = 'members' THEN
      DELETE FROM site_tool_data_sources
      WHERE workspace_id = OLD.workspace_id AND site_id = OLD.site_id
        AND target = 'sql' AND connector = 'vault' AND route = 'members';
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.audience = 'members' AND NEW.audience IS DISTINCT FROM 'members' THEN
      DELETE FROM site_tool_data_sources
      WHERE workspace_id = OLD.workspace_id AND site_id = OLD.site_id
        AND target = 'sql' AND connector = 'vault' AND route = 'members';
    END IF;
  END IF;
  IF NEW.audience = 'members' THEN
    INSERT INTO site_tool_data_sources
      (account_id, workspace_id, site_id, target, connector, route, shared)
    VALUES (NEW.account_id, NEW.workspace_id, NEW.site_id, 'sql', 'vault', 'members', false)
    ON CONFLICT (workspace_id, site_id, target, connector, route) DO NOTHING;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app_data_database_members_marker() FROM PUBLIC;

-- A reset (by either release) removes marks, but not the members marker of a
-- target that is still members-only. Once the app or its workspace is gone
-- (a cascade, in whatever order its foreign keys fire), it goes with the rest.
CREATE OR REPLACE FUNCTION app_data_members_marker_kept() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id)
    OR NOT EXISTS (
      SELECT 1 FROM workspace_artifacts
      WHERE workspace_id = OLD.workspace_id AND id = OLD.site_id
    ) THEN
    RETURN OLD;
  END IF;
  IF OLD.target = 'sql' THEN
    IF EXISTS (
      SELECT 1 FROM site_sql_databases
      WHERE workspace_id = OLD.workspace_id AND site_id = OLD.site_id AND audience = 'members'
    ) THEN
      RETURN NULL;
    END IF;
  ELSIF OLD.target LIKE 'collection:%' THEN
    IF EXISTS (
      SELECT 1 FROM site_data_collections
      WHERE workspace_id = OLD.workspace_id AND site_id = OLD.site_id
        AND name = substr(OLD.target, 12) AND audience = 'members'
    ) THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN OLD;
END
$$;
REVOKE ALL ON FUNCTION app_data_members_marker_kept() FROM PUBLIC;

DO $marker_search_path$
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION app_data_collection_members_marker() SET search_path = pg_catalog, %I, pg_temp',
    current_schema());
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION app_data_database_members_marker() SET search_path = pg_catalog, %I, pg_temp',
    current_schema());
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION app_data_members_marker_kept() SET search_path = pg_catalog, %I, pg_temp',
    current_schema());
END
$marker_search_path$;

CREATE OR REPLACE TRIGGER site_data_collections_members_marker
  AFTER INSERT OR UPDATE OF audience, name OR DELETE ON site_data_collections
  FOR EACH ROW EXECUTE FUNCTION app_data_collection_members_marker();

CREATE OR REPLACE TRIGGER site_sql_databases_members_marker
  AFTER INSERT OR UPDATE OF audience OR DELETE ON site_sql_databases
  FOR EACH ROW EXECUTE FUNCTION app_data_database_members_marker();

CREATE OR REPLACE TRIGGER site_tool_data_sources_members_marker_kept
  BEFORE DELETE ON site_tool_data_sources
  FOR EACH ROW WHEN (OLD.connector = 'vault' AND OLD.route = 'members')
  EXECUTE FUNCTION app_data_members_marker_kept();

CREATE TABLE IF NOT EXISTS app_server_grants (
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
DO $grants_policy$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_policy
    WHERE polrelid = 'app_server_grants'::regclass AND polname = 'workspace_isolation'
  ) THEN
    CREATE POLICY workspace_isolation ON app_server_grants
      USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
      WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
  END IF;
END
$grants_policy$;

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
