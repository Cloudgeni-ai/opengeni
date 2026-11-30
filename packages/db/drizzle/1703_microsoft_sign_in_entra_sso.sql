-- deployment-mode: rolling
-- Microsoft sign-in and Entra ID single sign-on. Extends the existing provider
-- guards and receipts to Microsoft (as 1581 did for Apple), adds a nullable
-- session column older binaries never write, and three new authentication
-- tables older binaries never read. Only configure Microsoft after every API
-- replica knows the provider.
SET LOCAL lock_timeout = '5s';

ALTER TABLE managed_sign_in_method_operations
  DROP CONSTRAINT managed_sign_in_method_operations_provider_check,
  ADD CONSTRAINT managed_sign_in_method_operations_provider_check
    CHECK (provider IN ('password', 'google', 'github', 'passkey', 'apple', 'microsoft')) NOT VALID;

-- Preserve each routine's existing authority and unrelated branches; fail
-- instead of silently dropping an unmatched patch.
CREATE FUNCTION pg_temp.patch_microsoft_sign_in_routine(p_routine regprocedure, p_old text, p_new text, p_count integer)
RETURNS void LANGUAGE plpgsql AS $patch$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(p_routine);
  patched text := pg_catalog.replace(definition, p_old, p_new);
BEGIN
  IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, p_old, ''))
      <> p_count * pg_catalog.length(p_old) THEN
    RAISE EXCEPTION 'managed Microsoft auth: % changed near: %', p_routine, p_old;
  END IF;
  EXECUTE patched;
END
$patch$;

SELECT pg_temp.patch_microsoft_sign_in_routine('guard_managed_social_account()'::regprocedure,
  $$('google','github','apple')$$, $$('google','github','apple','microsoft')$$, 1);
SELECT pg_temp.patch_microsoft_sign_in_routine('bind_managed_social_account()'::regprocedure,
  $$('google','github','apple')$$, $$('google','github','apple','microsoft')$$, 1);
SELECT pg_temp.patch_microsoft_sign_in_routine('mutate_managed_sign_in_method(text,text,jsonb)'::regprocedure,
  $$('google','github','apple')$$, $$('google','github','apple','microsoft')$$, 3);
SELECT pg_temp.patch_microsoft_sign_in_routine('mutate_managed_passkey(text,text,jsonb)'::regprocedure,
  $$('google', 'github', 'apple')$$, $$('google', 'github', 'apple', 'microsoft')$$, 1);
SELECT pg_temp.patch_microsoft_sign_in_routine('opengeni_private.product_lifecycle_fact_valid(text,text)'::regprocedure,
  $$('email', 'google', 'github', 'apple', 'other')$$,
  $$('email', 'google', 'github', 'apple', 'microsoft', 'other')$$, 2);

CREATE OR REPLACE FUNCTION opengeni_private.product_lifecycle_auth_method(p_provider_id text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE lower(btrim(coalesce(p_provider_id, '')))
    WHEN 'credential' THEN 'email'
    WHEN 'google' THEN 'google'
    WHEN 'github' THEN 'github'
    WHEN 'apple' THEN 'apple'
    WHEN 'microsoft' THEN 'microsoft'
    ELSE 'other'
  END
$$;

-- The Entra tenant (`tid`) a Microsoft sign-in session came from. Require SSO
-- keeps only sessions from the organization's own tenant.
ALTER TABLE auth_sessions ADD COLUMN microsoft_tenant_id text;

-- One Entra tenant per organization, and each tenant connects to at most one.
CREATE TABLE entra_sso_connections (
  account_id uuid PRIMARY KEY REFERENCES managed_accounts(id) ON DELETE CASCADE,
  tenant_id text NOT NULL UNIQUE CHECK (tenant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  tenant_name text CHECK (tenant_name IS NULL OR length(tenant_name) <= 256),
  -- Domains Entra lists as verified for the tenant when an admin last connected.
  verified_domains text[] NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT false,
  require_sso boolean NOT NULL DEFAULT false,
  emergency_owner_subject_id text,
  connected_by_subject_id text NOT NULL,
  -- The last admin who changed (or viewed, when no recorded admin is still
  -- active) the settings; adds people when the connecting admin has left.
  updated_by_subject_id text,
  connected_by_label text CHECK (connected_by_label IS NULL OR length(connected_by_label) <= 320),
  connected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  CHECK (NOT require_sso OR (enabled AND emergency_owner_subject_id IS NOT NULL))
);

-- The email domains an organization's SSO covers; a domain belongs to one.
CREATE TABLE entra_sso_domains (
  domain text PRIMARY KEY CHECK (domain = lower(domain) AND length(domain) BETWEEN 3 AND 253),
  account_id uuid NOT NULL REFERENCES entra_sso_connections(account_id) ON DELETE CASCADE
);
CREATE INDEX entra_sso_domains_account_idx ON entra_sso_domains (account_id);

-- People who signed in through an organization's SSO, and their daily check
-- with Microsoft.
CREATE TABLE entra_sso_users (
  auth_user_id text PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES entra_sso_connections(account_id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  object_id text NOT NULL,
  next_check_at timestamptz NOT NULL,
  last_checked_at timestamptz,
  failure_count integer NOT NULL DEFAULT 0,
  access_paused_at timestamptz,
  -- Advances on every SSO sign-in, so a check that started earlier can't
  -- settle (or pause) over it.
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX entra_sso_users_due_idx ON entra_sso_users (next_check_at)
  WHERE access_paused_at IS NULL;
CREATE INDEX entra_sso_users_account_idx ON entra_sso_users (account_id);

-- Authentication-tier tables, like auth_identities: sign-in reads them by email
-- domain and Entra subject before any organization or workspace context
-- exists, so the access layer scopes every read and write. Row security is
-- still enabled and forced, with one explicit policy per command, so the
-- previous release's readiness accepts them as additive tables and nothing
-- but these policies can ever expose a row.
REVOKE ALL ON TABLE entra_sso_connections, entra_sso_domains, entra_sso_users FROM PUBLIC;
ALTER TABLE entra_sso_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE entra_sso_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE entra_sso_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE entra_sso_domains FORCE ROW LEVEL SECURITY;
ALTER TABLE entra_sso_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE entra_sso_users FORCE ROW LEVEL SECURITY;
CREATE POLICY authentication_tier_read ON entra_sso_connections FOR SELECT USING (true);
CREATE POLICY authentication_tier_insert ON entra_sso_connections FOR INSERT WITH CHECK (true);
CREATE POLICY authentication_tier_update ON entra_sso_connections FOR UPDATE USING (true) WITH CHECK (true);
CREATE POLICY authentication_tier_delete ON entra_sso_connections FOR DELETE USING (true);
CREATE POLICY authentication_tier_read ON entra_sso_domains FOR SELECT USING (true);
CREATE POLICY authentication_tier_insert ON entra_sso_domains FOR INSERT WITH CHECK (true);
CREATE POLICY authentication_tier_update ON entra_sso_domains FOR UPDATE USING (true) WITH CHECK (true);
CREATE POLICY authentication_tier_delete ON entra_sso_domains FOR DELETE USING (true);
CREATE POLICY authentication_tier_read ON entra_sso_users FOR SELECT USING (true);
CREATE POLICY authentication_tier_insert ON entra_sso_users FOR INSERT WITH CHECK (true);
CREATE POLICY authentication_tier_update ON entra_sso_users FOR UPDATE USING (true) WITH CHECK (true);
CREATE POLICY authentication_tier_delete ON entra_sso_users FOR DELETE USING (true);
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
    EXECUTE format('REVOKE ALL ON TABLE entra_sso_connections, entra_sso_domains, entra_sso_users FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE entra_sso_connections, entra_sso_domains, entra_sso_users TO %I', application_role);
  END LOOP;
END $$;
