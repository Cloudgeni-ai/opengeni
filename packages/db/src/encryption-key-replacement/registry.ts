/**
 * Every column whose value is encrypted with the deployment's encryption key
 * (`OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`). The replacement command
 * (./command.ts) rewrites exactly these, and its check counts them. A column
 * missing here would become unreadable when the old key is removed, so
 * packages/db/test/encryption-key-registry.test.ts compares this list with the
 * migrated database and with the source.
 */
export type EncryptedColumn = {
  table: string;
  column: string;
  /**
   * `value`: one encrypted value. `json`: encrypted values anywhere in a JSON
   * document. `browser_state_key`: a data key wrapped for one browser state
   * artifact, bound to that row.
   */
  kind: "value" | "json" | "browser_state_key";
};

const value = (table: string, ...columns: string[]): EncryptedColumn[] =>
  columns.map((column) => ({ table, column, kind: "value" }));
const json = (table: string, ...columns: string[]): EncryptedColumn[] =>
  columns.map((column) => ({ table, column, kind: "json" }));

export const ENCRYPTED_COLUMNS: readonly EncryptedColumn[] = [
  ...value("app_webhooks", "secret_encrypted"),
  { table: "browser_state_artifacts", column: "encrypted_data_key", kind: "browser_state_key" },
  // `headersEncrypted`, by header name.
  ...json("capability_installations", "config"),
  ...value("connections", "credential_encrypted"),
  ...value("custom_api_oauth_apps", "client_secret_encrypted"),
  ...value("end_user_tool_credentials", "material_encrypted"),
  ...value("event_sources", "secret_encrypted"),
  ...value("host_mcp_resolvers", "secret_encrypted"),
  ...value("integration_oauth_clients", "client_secret_encrypted"),
  ...value("integration_oauth_pending_states", "state_encrypted"),
  ...value("mcp_event_subscriptions", "secret_encrypted"),
  // `headersEncrypted` by header name, and `placementsEncrypted[].valueEncrypted`.
  ...json("organization_connectors", "config"),
  ...value("organization_credential_providers", "secret_encrypted"),
  ...value(
    "organization_identity_issuers",
    "private_key_encrypted",
    "next_private_key_encrypted",
  ),
  ...value("organization_model_provider_connections", "credential_encrypted"),
  ...json("organization_model_provider_connections", "api_key_members"),
  ...value("organization_tool_servers", "shared_headers_encrypted"),
  // `clientSecretEncrypted`.
  ...json("organization_tool_servers", "oauth_refresh"),
  ...value("organization_webhooks", "secret_encrypted"),
  ...value("retired_secret_redaction_keys", "key_encrypted"),
  ...json("session_mcp_servers", "headers_encrypted"),
  ...value("session_title_operations", "request_encrypted", "response_encrypted"),
  ...value("social_connections", "credential_encrypted"),
  ...value("subscription_connections", "credential_encrypted"),
  ...value("vault_field_versions", "value_encrypted"),
  ...value("vault_items", "username_hint_encrypted"),
  ...value(
    "video_generation_operations",
    "request_encrypted",
    "credential_encrypted",
    "provider_request_encrypted",
  ),
  ...value("workspace_credential_providers", "secret_encrypted"),
  ...value("workspace_webhooks", "secret_encrypted"),
];

/** A value written by `encryptEnvironmentValue`, or a wrapped browser state key. */
const ENVELOPE = "(?:v1|v2|ogbk1):[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{20,}={0,2}";
/** The same inside any text, for JavaScript and for PostgreSQL. */
export const ENCRYPTED_VALUE_PATTERN = ENVELOPE;
export const WHOLE_ENCRYPTED_VALUE = new RegExp(`^${ENVELOPE}$`, "u");
