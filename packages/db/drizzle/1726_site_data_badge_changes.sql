-- deployment-mode: rolling
-- App sidebar badges, part 2 of 4: site_data_badge_changes, when and by whom
-- the records of a collection with a dot rule last changed, per record owner
-- ('*' for collections everyone reads), for the "changed since you last
-- opened it" dot. others_changed_at is the last change by anyone but
-- changed_by, so a person's own write never hides someone else's. Its foreign
-- key locks site_data_collections only. hinted_at is when a stamp last sent a
-- live hint, so a steady writer hints every few seconds, not on every write.
--
-- Rolling: a new FORCE-RLS table the previous release neither reads nor
-- writes; its writes, should it serve any after a rule exists, leave the
-- stamp as it was, so the dot shows at the next change.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE TABLE site_data_badge_changes (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  site_id uuid NOT NULL,
  collection_id uuid NOT NULL,
  owner_principal text NOT NULL,
  changed_at timestamptz NOT NULL,
  changed_by text NOT NULL,
  others_changed_at timestamptz,
  hinted_at timestamptz NOT NULL,
  CONSTRAINT site_data_badge_changes_pkey PRIMARY KEY (workspace_id, collection_id, owner_principal),
  CONSTRAINT site_data_badge_changes_owner_check
    CHECK (char_length(owner_principal) BETWEEN 1 AND 300),
  CONSTRAINT site_data_badge_changes_changed_by_check
    CHECK (char_length(changed_by) BETWEEN 1 AND 300),
  CONSTRAINT site_data_badge_changes_collection_fk FOREIGN KEY (workspace_id, site_id, collection_id)
    REFERENCES site_data_collections(workspace_id, site_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE site_data_badge_changes IS 'When records of a badge dot collection last changed, per owner (''*'' when everyone reads them), for the changed-since-opened dot.';

ALTER TABLE site_data_badge_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_data_badge_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON site_data_badge_changes
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE site_data_badge_changes FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE site_data_badge_changes TO opengeni_app';
  END IF;
END
$$;
