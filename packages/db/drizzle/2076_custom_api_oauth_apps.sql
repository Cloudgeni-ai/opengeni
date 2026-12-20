-- deployment-mode: rolling
-- A workspace administrator can give a custom API (an Integration created from
-- an OpenAPI document or GraphQL endpoint) its own OAuth 2.0
-- authorization-code app, so each member signs in to that API with their own
-- account instead of pasting a token (docs/capabilities.md, "Custom API
-- sign-in"). One row per workspace and API provider domain holds the
-- authorization and token endpoints, the client ID, the client secret
-- (AES-256-GCM under the deployment's environments encryption key, never
-- returned by the API), the scopes to ask for and whether the RFC 8707
-- `resource` parameter is sent.
--
-- Members' sign-ins are ordinary oauth2 rows in `connections`. Each one is
-- bound to its app through `connections.oauth_client` (source
-- `custom_api_app`, docs/remote-mcp-credentials.md, "Which client a refresh
-- uses"): no client secret is copied into the Connection, every refresh reads
-- the app's current secret, and a removed app stops every refresh.
--
-- Removing an app keeps its row as a tombstone (`deleted_at`, no secret,
-- version advanced), so an administrator's stale version can never match an
-- app set up again later. `generation` is the app's identity across its
-- edits: it changes only when an app is set up again after a removal, and a
-- Connection's binding names it, so a sign-in made with the removed app never
-- refreshes through its replacement, even one with the same client.
--
-- Rolling: a new table, plus a wider NOT VALID shape check on
-- `connections.oauth_client` that still accepts every value the previous
-- release writes. The previous release never writes `custom_api_app`; reading
-- one, it finds no configured client and refuses the refresh (fails closed).
SET LOCAL lock_timeout = '5s';

CREATE TABLE custom_api_oauth_apps (
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  provider_domain text NOT NULL,
  authorization_url text NOT NULL,
  token_url text NOT NULL,
  client_id text NOT NULL,
  client_secret_encrypted text,
  token_endpoint_auth_method text NOT NULL,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  send_resource_parameter boolean NOT NULL DEFAULT false,
  resource text,
  version integer NOT NULL DEFAULT 1,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  created_by_subject_id text NOT NULL,
  updated_by_subject_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT custom_api_oauth_apps_pkey PRIMARY KEY (workspace_id, provider_domain),
  CONSTRAINT custom_api_oauth_apps_workspace_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT custom_api_oauth_apps_provider_domain_chk CHECK (char_length(provider_domain) BETWEEN 1 AND 253),
  CONSTRAINT custom_api_oauth_apps_urls_chk CHECK (
    char_length(authorization_url) BETWEEN 1 AND 2048
    AND char_length(token_url) BETWEEN 1 AND 2048
    AND (resource IS NULL OR char_length(resource) BETWEEN 1 AND 2048)
  ),
  CONSTRAINT custom_api_oauth_apps_client_chk CHECK (
    char_length(client_id) BETWEEN 1 AND 512
    AND (client_secret_encrypted IS NULL OR char_length(client_secret_encrypted) BETWEEN 1 AND 16384)
  ),
  CONSTRAINT custom_api_oauth_apps_auth_method_chk CHECK (
    (token_endpoint_auth_method = 'none' AND client_secret_encrypted IS NULL)
    OR (token_endpoint_auth_method IN ('client_secret_post', 'client_secret_basic')
      AND client_secret_encrypted IS NOT NULL)
  ),
  CONSTRAINT custom_api_oauth_apps_scopes_chk CHECK (
    jsonb_typeof(scopes) = 'array' AND jsonb_array_length(scopes) BETWEEN 1 AND 64
    AND octet_length(scopes::text) <= 32768
  ),
  CONSTRAINT custom_api_oauth_apps_resource_chk CHECK (
    send_resource_parameter = false OR resource IS NOT NULL
  ),
  CONSTRAINT custom_api_oauth_apps_version_chk CHECK (version >= 1),
  CONSTRAINT custom_api_oauth_apps_tombstone_chk CHECK (
    deleted_at IS NULL OR client_secret_encrypted IS NULL
  ),
  CONSTRAINT custom_api_oauth_apps_subjects_chk CHECK (
    char_length(created_by_subject_id) BETWEEN 1 AND 512
    AND char_length(updated_by_subject_id) BETWEEN 1 AND 512
  )
);
CREATE INDEX custom_api_oauth_apps_account_idx
  ON custom_api_oauth_apps (account_id);
COMMENT ON TABLE custom_api_oauth_apps IS
  'Per workspace and custom API provider domain: the OAuth 2.0 authorization-code app members sign in with (client secret encrypted, never returned).';

ALTER TABLE custom_api_oauth_apps ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_api_oauth_apps FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON custom_api_oauth_apps
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE custom_api_oauth_apps FROM PUBLIC;
DO $custom_api_oauth_apps_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE custom_api_oauth_apps FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE custom_api_oauth_apps TO %I', application_role);
  END LOOP;
END
$custom_api_oauth_apps_grants$;

-- A connection may name its workspace's custom API sign-in app for its
-- provider domain, with the app generation, client ID and token endpoint the
-- sign-in used.
-- NOT VALID: every existing value already satisfies the narrower check this
-- replaces, and new writes are checked.
ALTER TABLE connections
  DROP CONSTRAINT connections_oauth_client_shape_check,
  ADD CONSTRAINT connections_oauth_client_shape_check
    CHECK (
      oauth_client IS NULL
      OR (
        jsonb_typeof(oauth_client) = 'object'
        AND (
          (oauth_client->>'source' = 'connection')
          OR (
            oauth_client->>'source' = 'operator'
            AND jsonb_typeof(oauth_client->'key') = 'string'
            AND jsonb_typeof(oauth_client->'clientId') = 'string'
            AND jsonb_typeof(oauth_client->'tokenEndpoint') = 'string'
          )
          OR (
            oauth_client->>'source' = 'custom_api_app'
            AND jsonb_typeof(oauth_client->'providerDomain') = 'string'
            AND jsonb_typeof(oauth_client->'appGeneration') = 'string'
            AND jsonb_typeof(oauth_client->'clientId') = 'string'
            AND jsonb_typeof(oauth_client->'tokenEndpoint') = 'string'
          )
        )
      )
    ) NOT VALID;

COMMENT ON COLUMN connections.oauth_client IS
  'OAuth connections: the client their refresh authenticates with, a configured client by key, the workspace''s custom API sign-in app, or the connection''s own. Server-written only; null on rows saved before it existed.';
