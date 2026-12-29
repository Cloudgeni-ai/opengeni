-- deployment-mode: rolling
-- A person's own keyboard shortcuts, synced across their devices. New
-- standalone, subject-scoped RLS table; older binaries never read it. The row
-- holds only action names and keys, no personal data; account deletion
-- tombstones auth_users rather than deleting it, so the row stays on the
-- pseudonymous tombstone.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE user_keyboard_shortcuts (
  auth_user_id text PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
  -- {"mac": {action: [key]}, "other": {action: [key]}}
  shortcuts jsonb NOT NULL CHECK (jsonb_typeof(shortcuts) = 'object' AND octet_length(shortcuts::text) <= 65536),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE user_keyboard_shortcuts ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_keyboard_shortcuts FORCE ROW LEVEL SECURITY;
CREATE POLICY user_keyboard_shortcuts_self ON user_keyboard_shortcuts
  USING (('user:' || auth_user_id) = opengeni_private.current_subject_id())
  WITH CHECK (('user:' || auth_user_id) = opengeni_private.current_subject_id());

REVOKE ALL ON TABLE user_keyboard_shortcuts FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE user_keyboard_shortcuts FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE user_keyboard_shortcuts TO %I', application_role);
  END LOOP;
END $$;
