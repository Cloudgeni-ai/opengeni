-- deployment-mode: rolling
-- "Show only the newest version of each model" in model pickers: an
-- organization's default for its people, and each person's own choice.
-- Visibility only: nothing here changes which models can run, policy or
-- default models.
--
-- organization_model_defaults.newest_model_versions_only: nullable with no
-- default, and null reads as off, so every organization keeps today's
-- pickers until an owner or admin turns it on. The previous release neither
-- reads nor writes the column (its updates name their columns), so a value
-- saved by this release stays. No backfill.
--
-- user_model_picker_preferences: a person's own choice, the same in every
-- organization; null follows their organization's default. New standalone,
-- subject-scoped RLS table modelled on user_appearance_preferences (1722);
-- older binaries never read it. Account deletion tombstones auth_users
-- rather than deleting it, so the row stays on the pseudonymous tombstone.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE organization_model_defaults
  ADD COLUMN IF NOT EXISTS newest_model_versions_only boolean;

CREATE TABLE user_model_picker_preferences (
  auth_user_id text PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
  newest_model_versions_only boolean,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE user_model_picker_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_model_picker_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY user_model_picker_preferences_self ON user_model_picker_preferences
  USING (('user:' || auth_user_id) = opengeni_private.current_subject_id())
  WITH CHECK (('user:' || auth_user_id) = opengeni_private.current_subject_id());

REVOKE ALL ON TABLE user_model_picker_preferences FROM PUBLIC;
DO $$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    -- Older databases can still have default DML grants for newly created tables.
    EXECUTE format('REVOKE ALL ON TABLE user_model_picker_preferences FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE user_model_picker_preferences TO %I', application_role);
  END LOOP;
END $$;
