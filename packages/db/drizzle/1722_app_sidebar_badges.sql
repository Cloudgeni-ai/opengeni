-- deployment-mode: rolling
-- App sidebar badges (docs/site-data.md#sidebar-badges).
--
--   1. site_data_collections.badge: the collection's optional badge rule, a
--      count filter and/or a "changed since you opened it" dot.
--      records_changed_at/records_changed_by: when and by whom a collection
--      with a dot rule last had a record written, for the dot.
--   2. site_data_badge_matches: the records that currently match their
--      collection's count rule, maintained in each write transaction, so a
--      sidebar read counts index entries instead of scanning record data.
--   3. site_sidebar_states.badge_muted_at: one person's mute of an app's
--      badge, beside their pin and archive of the same row.
--
-- Rolling: one new FORCE-RLS table and new nullable columns. The previous
-- release neither reads nor writes them. Its writes, should it serve any
-- after a rule exists, leave the matches stale until those records are
-- written again or the rule is defined again, which resyncs it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE TABLE site_data_badge_matches (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  collection_id uuid NOT NULL,
  record_id uuid NOT NULL,
  owner_principal text NOT NULL,
  CONSTRAINT site_data_badge_matches_pkey PRIMARY KEY (workspace_id, record_id),
  CONSTRAINT site_data_badge_matches_owner_check
    CHECK (char_length(owner_principal) BETWEEN 1 AND 300),
  CONSTRAINT site_data_badge_matches_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT site_data_badge_matches_record_fk FOREIGN KEY (workspace_id, record_id)
    REFERENCES site_data_records(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX site_data_badge_matches_collection_owner_idx
  ON site_data_badge_matches (workspace_id, collection_id, owner_principal);
COMMENT ON TABLE site_data_badge_matches IS 'Records matching their collection''s badge count rule, maintained on write; record data never leaves site_data_records.';

ALTER TABLE site_data_badge_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_data_badge_matches FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON site_data_badge_matches
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE site_data_badge_matches FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE site_data_badge_matches TO opengeni_app';
  END IF;
END
$$;

ALTER TABLE site_data_collections
  ADD COLUMN badge jsonb,
  ADD COLUMN records_changed_at timestamptz,
  ADD COLUMN records_changed_by text,
  ADD CONSTRAINT site_data_collections_badge_check
    CHECK (badge IS NULL OR (jsonb_typeof(badge) = 'object' AND octet_length(badge::text) <= 32768)) NOT VALID,
  ADD CONSTRAINT site_data_collections_records_changed_by_check
    CHECK (records_changed_by IS NULL OR char_length(records_changed_by) BETWEEN 1 AND 300) NOT VALID;

ALTER TABLE site_sidebar_states
  ADD COLUMN badge_muted_at timestamptz;
