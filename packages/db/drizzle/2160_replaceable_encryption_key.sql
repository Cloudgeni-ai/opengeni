-- deployment-mode: rolling
-- Lets an operator replace the encryption key (docs/deployment.md,
-- "Replacing the encryption key"). The replacement command reads each stored
-- value and writes the same value back under the new key.
--
-- 1. retired_secret_redaction_keys: the derived key that hides saved secrets
--    in tool output (1921), one row per replaced encryption key, itself
--    encrypted with the current one. The stored fingerprints can't be computed
--    again without the secrets, so they keep the derived key they were made
--    with. It decrypts nothing else. The runtime role may only read it.
-- 2. Six BEFORE UPDATE triggers treat a changed ciphertext as a changed
--    credential: they refuse it, or advance a version or generation, which
--    would discard a token refresh in progress. They now let one write
--    through unchanged: the replacement command's, which must run in a session
--    that holds the table owner's rights, with a transaction-local setting,
--    and change nothing but the encrypted column. The runtime role can't
--    execute the function that decides this, and it is refused by the function
--    as well.
--
-- Rolling: one new FORCE-RLS table, one owner-only invoker function, and
-- CREATE OR REPLACE of six trigger functions with their settings, owner and
-- grants kept. Without the setting every trigger behaves as before, so the
-- previous release is unaffected. No rows are read or written.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE retired_secret_redaction_keys (
  -- Names the derived key; not a value (the first 64 bits of a keyed hash).
  key_id text PRIMARY KEY CHECK (key_id ~ '^[0-9a-f]{16}$'),
  key_encrypted text NOT NULL CHECK (char_length(key_encrypted) BETWEEN 1 AND 1024),
  retired_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE retired_secret_redaction_keys IS 'Derived keys of replaced encryption keys, for hiding secrets delivered before the replacement in tool output.';
ALTER TABLE retired_secret_redaction_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE retired_secret_redaction_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY deployment_read ON retired_secret_redaction_keys FOR SELECT USING (true);
CREATE POLICY owner_write ON retired_secret_redaction_keys TO CURRENT_USER USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE retired_secret_redaction_keys FROM PUBLIC;

CREATE FUNCTION opengeni_private.encryption_key_replacement_write(
  relation oid, old_row jsonb, new_row jsonb, encrypted_columns text[]
) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  -- session_user, not current_user: a SECURITY DEFINER routine called by the
  -- runtime role runs as the owner, but its session is still the runtime's.
  SELECT coalesce(current_setting('opengeni.encryption_key_replacement', true) = 'on', false)
    AND (SELECT pg_has_role(session_user, target.relowner, 'MEMBER')
         FROM pg_class target WHERE target.oid = relation)
    AND (old_row - encrypted_columns) = (new_row - encrypted_columns)
$$;
COMMENT ON FUNCTION opengeni_private.encryption_key_replacement_write(oid, jsonb, jsonb, text[]) IS 'Whether an update is the owner''s encryption key replacement and changes only the encrypted columns.';
REVOKE ALL ON FUNCTION opengeni_private.encryption_key_replacement_write(oid, jsonb, jsonb, text[]) FROM PUBLIC;

DO $grants$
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
    -- Older databases can still have default grants for newly created objects.
    EXECUTE format('REVOKE ALL ON TABLE retired_secret_redaction_keys FROM %I', application_role);
    EXECUTE format('GRANT SELECT ON TABLE retired_secret_redaction_keys TO %I', application_role);
    EXECUTE format(
      'REVOKE ALL ON FUNCTION opengeni_private.encryption_key_replacement_write(oid, jsonb, jsonb, text[]) FROM %I',
      application_role);
  END LOOP;
END $grants$;

DO $triggers$
DECLARE
  data_schema constant text := current_schema();
  signature text;
  encrypted_columns text;
  routine oid;
  body text;
  patched text;
  definition text;
BEGIN
  FOR signature, encrypted_columns IN VALUES
    ('opengeni_private.browser_state_artifacts_update_guard()', 'encrypted_data_key'),
    ('opengeni_private.guard_host_mcp_resolver_write()', 'secret_encrypted'),
    ('opengeni_private.guard_session_title_operation()', 'request_encrypted,response_encrypted'),
    ('opengeni_private.invalidate_stale_verified_install()', 'credential_encrypted'),
    (format('%I.bump_social_connection_version()', data_schema), 'credential_encrypted'),
    (format('%I.enforce_subscription_refresh_generation()', data_schema), 'credential_encrypted')
  LOOP
    routine := to_regprocedure(signature);
    IF routine IS NULL THEN
      RAISE EXCEPTION 'trigger function % is missing', signature;
    END IF;
    SELECT p.prosrc INTO body FROM pg_proc p WHERE p.oid = routine;
    CONTINUE WHEN position('encryption_key_replacement' IN body) > 0;
    -- After the outermost BEGIN: the setting is read first, so an ordinary
    -- update costs one comparison and never needs EXECUTE on the function.
    patched := regexp_replace(body, '(^|\n)([ \t]*BEGIN)[ \t]*\n', format(
      E'\\1\\2\n'
      '  IF TG_OP = ''UPDATE'' AND current_setting(''opengeni.encryption_key_replacement'', true) = ''on'' THEN\n'
      '    IF opengeni_private.encryption_key_replacement_write(\n'
      '      TG_RELID, to_jsonb(OLD), to_jsonb(NEW), %L::text[]\n'
      '    ) THEN\n'
      '      RETURN NEW;\n'
      '    END IF;\n'
      '  END IF;\n', '{' || encrypted_columns || '}'));
    IF patched = body THEN
      RAISE EXCEPTION 'trigger function % has an unexpected body', signature;
    END IF;
    definition := pg_get_functiondef(routine);
    IF position(body IN definition) = 0 THEN
      RAISE EXCEPTION 'trigger function % has an unexpected definition', signature;
    END IF;
    EXECUTE replace(definition, body, patched);
  END LOOP;
END $triggers$;
