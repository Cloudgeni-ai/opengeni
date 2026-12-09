-- deployment-mode: rolling
-- A person's own appearance settings (mode, a theme per mode, fonts, text size),
-- synced across their devices. New standalone, subject-scoped RLS table; older
-- binaries never read it. The row holds only UI choices (fixed names, hex
-- colors and a font name), no personal data; account deletion tombstones
-- auth_users rather than deleting it, so the row stays on the pseudonymous
-- tombstone.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE user_appearance_preferences (
  auth_user_id text PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 4096),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE user_appearance_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_appearance_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY user_appearance_preferences_self ON user_appearance_preferences
  USING (('user:' || auth_user_id) = opengeni_private.current_subject_id())
  WITH CHECK (('user:' || auth_user_id) = opengeni_private.current_subject_id());

REVOKE ALL ON TABLE user_appearance_preferences FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE user_appearance_preferences FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE user_appearance_preferences TO %I', application_role);
  END LOOP;
END $$;
