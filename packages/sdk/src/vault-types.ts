// Vault wire types (hand-written mirrors of `@opengeni/contracts` vaults.ts).
// SDK consumers do not need the contracts runtime; apps/web pins these
// mirrors against the zod schemas in a type-parity test.
import type { VaultPolicy } from "./types";

export type { VaultPolicy };

export type VaultOwnerKind = "user" | "workspace" | "organization" | "task";
export type VaultSource =
  | "opengeni"
  | "onepassword"
  | "host"
  | "external"
  | "protonpass"
  | "keeper"
  | "bitwarden"
  | "awssecretsmanager"
  | "azurekeyvault"
  | "gcpsecretmanager";
export type VaultMode = "read_write" | "read_only";
export type VaultSyncStatus = "ok" | "syncing" | "error" | "auth_expired" | "rate_limited";
export type VaultItemType =
  | "login"
  | "api_key"
  | "note"
  | "file"
  | "passkey"
  | "card"
  | "identity"
  | "ssh_key";
export type VaultFieldKind = "text" | "concealed" | "totp" | "file";

export type VaultProviderOperations = {
  createItemTypes: VaultItemType[];
  updateItem: boolean;
  removeField: boolean;
  archiveItem: boolean;
  archiveKind: "archive" | "trash" | "none";
  deleteItem: false;
  restoreItem: boolean;
  readFiles: boolean;
  writeFiles: boolean;
  createTotp: boolean;
  updateTotp: boolean;
  createVault: boolean;
  restoreFieldHistory: boolean;
};

export type VaultProviderFreshness = {
  state: "current" | "stale" | "refreshing" | "unavailable";
  lastCheckedAt: string | null;
  sourceSyncedAt: string | null;
  source: "live" | "cache" | "unknown";
  errorCode: string | null;
  retryAt: string | null;
};

export type VaultAvailability = {
  /** null = every workspace in the organization. */
  allowedWorkspaceIds: string[] | null;
  allowPersonalWorkspaces: boolean;
};

export type VaultSummary = {
  id: string;
  workspaceId: string;
  ownerKind: VaultOwnerKind;
  ownerLabel: string;
  rootSessionId: string | null;
  name: string;
  description: string | null;
  source: VaultSource;
  mode: VaultMode;
  syncStatus: VaultSyncStatus;
  syncErrorCode: string | null;
  syncErrorMessage: string | null;
  lastSyncedAt: string | null;
  rateLimitedUntil: string | null;
  providerConnectionId: string | null;
  providerOperations?: VaultProviderOperations | undefined;
  freshness?: VaultProviderFreshness | undefined;
  availability: VaultAvailability | null;
  isDefault: boolean;
  /** The connected vault its owner chose for the secrets their agents save. */
  takesNewSecrets?: boolean | undefined;
  itemCount: number;
  canWrite: boolean;
  canManage: boolean;
  generation: number;
  createdAt: string;
  updatedAt: string;
};

export type VaultItemReferences = {
  primary: string | null;
  otp: string | null;
  byField: Record<string, string>;
};

export type VaultItemSummary = {
  id: string;
  vaultId: string;
  type: VaultItemType;
  /** Provider-specific kind of item, such as "database" or "bank_account"; null for the plain type. */
  category: string | null;
  name: string;
  websites: string[];
  username: string | null;
  hasTotp: boolean;
  hasPasskey: boolean;
  expiresAt: string | null;
  archivedAt: string | null;
  lastUsedAt: string | null;
  updatedAt: string;
  references: VaultItemReferences;
};

export type VaultItemField = {
  id: string;
  name: string;
  kind: VaultFieldKind;
  position: number;
  /** null for provider fields. */
  currentVersion: number | null;
  /** Plaintext only for kind "text"; null otherwise. */
  value: string | null;
  fileName: string | null;
  fileSize: number | null;
  reference: string;
  updatedAt: string;
};

export type PasskeySummary = {
  rpId: string;
  userName: string | null;
  credentialIdSuffix: string;
  signCount: number;
  leasedUntil: string | null;
  lastUsedAt: string | null;
  /** Why it is kept here although its owner chose another vault for new secrets. */
  whyHere?: string | undefined;
};

export type VaultItem = VaultItemSummary & {
  fields: VaultItemField[];
  passkey: PasskeySummary | null;
  aliases: string[];
  primaryFieldId: string | null;
  createdBySubjectId: string | null;
  createdAt: string;
  generation: number;
  /** Use only: values are used by reference and never shown to anyone again. */
  useOnly?: boolean | undefined;
  /** Whether this caller may reveal, copy or download the item's values. */
  canReveal?: boolean | undefined;
};

export type VaultVersionCreatedByKind =
  | "human"
  | "agent"
  | "api_key"
  | "migration"
  | "provider"
  | "system";

export type VaultFieldVersionMeta = {
  version: number;
  current: boolean;
  createdAt: string;
  createdByKind: VaultVersionCreatedByKind;
  createdBySubjectId: string | null;
};

export type GeneratePasswordOptions = {
  length?: number | undefined;
  lowercase?: boolean | undefined;
  uppercase?: boolean | undefined;
  digits?: boolean | undefined;
  symbols?: boolean | undefined;
  symbolSet?: string | undefined;
  excludeAmbiguous?: boolean | undefined;
  requireEachClass?: boolean | undefined;
};

export type CreateVaultRequest = {
  name: string;
  description?: string | undefined;
  ownerKind: "user" | "workspace" | "organization";
  availability?: VaultAvailability | undefined;
};

export type UpdateVaultRequest = {
  expectedGeneration: number;
  name?: string | undefined;
  description?: string | null | undefined;
  availability?: VaultAvailability | undefined;
  /** Your own writable connected vault: agents save new secrets there instead of Private. */
  takesNewSecrets?: boolean | undefined;
};

export type VaultFieldInput = {
  fieldId?: string | undefined;
  name: string;
  kind?: VaultFieldKind | undefined;
  value?: string | undefined;
  generate?: GeneratePasswordOptions | undefined;
  /** An `ssh_key` item's "private key" only: generate a new key pair. */
  generateKey?: { algorithm?: "ed25519" | "rsa4096" | undefined } | undefined;
  fromReference?: string | undefined;
  fileBase64?: string | undefined;
  fileName?: string | undefined;
  restoreVersion?: number | undefined;
  remove?: true | undefined;
};

export type CreateVaultItemRequest = {
  type: VaultItemType;
  category?: string | null | undefined;
  name: string;
  websites?: string[] | undefined;
  expiresAt?: string | null | undefined;
  fields: VaultFieldInput[];
  primaryFieldName?: string | undefined;
  /** Make the item use-only (hosted vaults only). It cannot be turned off. */
  useOnly?: true | undefined;
};

export type UpdateVaultItemRequest = Partial<CreateVaultItemRequest> & {
  expectedGeneration: number;
};

export type MoveVaultItemRequest = {
  targetVaultId: string;
  mode: "move" | "copy";
  newName?: string | undefined;
};

export type RevealVaultFieldResponse = {
  value: string;
  encoding: "utf8" | "base64";
  version: number | null;
  totp: { code: string; periodSeconds: number; expiresAt: string } | null;
};

/** How long an approval for a secret's use lasts. */
export type SecretUseGrantScope = "once" | "session" | "window";

/** One approval in force for an item's use by agents. */
export type SecretUseGrant = {
  id: string;
  /** once: the next use; session: the chat until revoked; window: 1 hour in any of the person's chats. */
  scope: SecretUseGrantScope;
  sessionId: string;
  /** The field names the approval covers on this item. */
  fields: string[];
  surface: string;
  toolName: string;
  destination: string | null;
  decidedAt: string;
  decidedBySubjectId: string | null;
  expiresAt: string | null;
};

/** Which agent uses of an item need the acting person's approval each time. */
export type VaultItemApproval = {
  /** Every field of the item needs approval. */
  item: boolean;
  /** Field names that need approval on their own. */
  fields: string[];
  grants: SecretUseGrant[];
  /**
   * The caller may change the marks freely and revoke approvals: a signed-in
   * person with secrets:write. Others with secrets:write (agents, API keys)
   * may only add marks; see `canAddMarks`.
   */
  canChange: boolean;
  /** The caller may add marks (secrets:write); only `canChange` callers may lift them. */
  canAddMarks: boolean;
  /**
   * Set on the answer to a change: whether the marks are now different from
   * before it. False when the request matched the marks already in force.
   */
  changed?: boolean | undefined;
};

export type SetVaultItemApprovalRequest = {
  item: boolean;
  fields?: string[];
};

export type ListVaultItemsQuery = {
  q?: string | undefined;
  type?: VaultItemType | undefined;
  includeArchived?: boolean | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
};

export type SessionSecretsVault = VaultSummary & { selected: boolean; selectable: boolean };

export type SessionSecretsView = {
  capabilityEnabled: boolean;
  policy: VaultPolicy;
  effectiveVaultIds: string[];
  /** Nearest ancestor that narrowed, if any. */
  narrowedBySessionId: string | null;
  taskVault: VaultSummary | null;
  taskItems: VaultItemSummary[];
  reachableVaults: SessionSecretsVault[];
};

export type OnePasswordPlanTier = "family" | "teams" | "business";

export type InstallOnePasswordRequest = {
  token: string;
  ownership: "user" | "workspace" | "organization";
  planTier?: OnePasswordPlanTier | undefined;
  label?: string | undefined;
};

export type ProviderVaultMeta = {
  externalVaultId: string;
  name: string;
  itemCount: number | null;
  linkedVaultId: string | null;
  writeAccess?: "read_only" | "read_write" | "unknown" | undefined;
  operations?: VaultProviderOperations | undefined;
};

export type InstallOnePasswordResponse = {
  connectionId: string;
  accountName: string | null;
  vaults: ProviderVaultMeta[];
};

/** A 1Password service account connected in a workspace. Never carries the token. */
export type OnePasswordConnectionSummary = {
  id: string;
  /** Who can use the vaults linked through it. */
  ownership: "user" | "workspace" | "organization";
  /** Sign-in host from the token, for example "my.1password.com". */
  accountName: string | null;
  label: string | null;
  planTier: OnePasswordPlanTier;
  /** When the current token was last checked against 1Password. */
  verifiedAt: string;
  createdAt: string;
  createdBySubjectId: string | null;
  /** The caller can link vaults, replace the token and disconnect it. */
  canManage: boolean;
};

/** A new token for an existing connection; its linked vaults keep working. */
export type ReplaceOnePasswordTokenRequest = {
  token: string;
  planTier?: OnePasswordPlanTier | undefined;
};

export type DisconnectOnePasswordResponse = {
  /** The Opengeni vaults that were unlinked. Nothing is deleted in 1Password. */
  unlinkedVaultIds: string[];
};

export type LinkProviderVaultRequest = {
  provider: Exclude<VaultSource, "opengeni">;
  connectionId?: string | undefined;
  externalVaultId: string;
  ownerKind: "user" | "workspace" | "organization";
  mode: VaultMode;
  name?: string | undefined;
  availability?: VaultAvailability | undefined;
};

export type CreateManagedProviderVaultRequest = {
  name: string;
  ownerKind: "user" | "workspace" | "organization";
  groupId?: string | undefined;
};

export type VaultErrorCode =
  | "vault_not_found"
  | "vault_item_not_found"
  | "vault_field_not_found"
  | "vault_name_conflict"
  | "vault_item_name_conflict"
  | "vault_limit_reached"
  | "vault_read_only"
  | "vault_operation_unsupported"
  | "vault_generation_conflict"
  | "vault_permission_denied"
  | "vault_reveal_requires_human"
  | "vault_policy_outside_parent"
  | "encryption_key_missing"
  | "provider_auth_invalid"
  | "provider_auth_expired"
  | "provider_rate_limited"
  | "provider_unavailable"
  | "provider_conflict"
  | "provider_locked"
  | "provider_inventory_incomplete"
  | "provider_outcome_unknown"
  | "variable_sets_removed"
  | "secret_save_forbidden"
  | "invalid_secret_name"
  | "secret_value_too_large"
  | "human_auth_required"
  | "secret_search_cursor_invalid";

export type ExternalVaultProviderKind =
  | "external"
  | "protonpass"
  | "keeper"
  | "bitwarden"
  | "awssecretsmanager"
  | "azurekeyvault"
  | "gcpsecretmanager";
export type VaultProviderCredentials =
  | { provider: "external"; endpoint: string; signingSecret: string }
  | {
      provider: "bitwarden";
      /** https://vault.bitwarden.com, https://vault.bitwarden.eu or a self-hosted server. */
      serverUrl: string;
      /** The account's personal API key: `user.<uuid>` and its secret. */
      clientId: string;
      clientSecret: string;
      /** Opens the account once during setup; never stored. */
      masterPassword: string;
    }
  | { provider: "protonpass"; token: string }
  | { provider: "keeper"; oneTimeToken: string; hostname?: string | undefined }
  /** Cloud secret stores authenticate with the workspace's cloud identity; no secret. */
  | { provider: "awssecretsmanager"; regions: string[] }
  | { provider: "azurekeyvault"; vaults: string[] }
  | { provider: "gcpsecretmanager"; projects: string[] };
export type InstallVaultProviderRequest = {
  credentials: VaultProviderCredentials;
  ownership: "user" | "workspace" | "organization";
  label?: string | undefined;
};
export type ReplaceVaultProviderCredentialsRequest = { credentials: VaultProviderCredentials };
export type VaultProviderConnectionSummary = {
  id: string;
  provider: "onepassword" | ExternalVaultProviderKind;
  ownership: "user" | "workspace" | "organization";
  accountName: string | null;
  label: string | null;
  verifiedAt: string;
  createdAt: string;
  createdBySubjectId: string | null;
  canManage: boolean;
  operations: VaultProviderOperations;
  planTier?: OnePasswordPlanTier | undefined;
  available: boolean;
  verificationStatus?: "ready" | "pending" | undefined;
};
export type ListVaultProviderConnectionsResponse = {
  connections: VaultProviderConnectionSummary[];
  providers?: VaultProviderAvailability[] | undefined;
};
export type VaultProviderAvailability = {
  provider: VaultProviderConnectionSummary["provider"];
  available: boolean;
  reason: "not_enabled" | null;
};
export type InstallVaultProviderResponse = {
  connectionId: string;
  accountName: string | null;
  provider: ExternalVaultProviderKind;
  operations: VaultProviderOperations;
  vaults: ProviderVaultMeta[];
  discoveryPending?: boolean | undefined;
  errorCode?: string | undefined;
};
export type DisconnectVaultProviderResponse = { unlinkedVaultIds: string[] };
