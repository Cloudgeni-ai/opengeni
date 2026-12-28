import { VAULT_LIMITS } from "@opengeni/contracts";
import type {
  ConnectionCredentialsPort,
  SecretMaterial,
  VaultFieldKind,
  VaultItemType,
  VaultSource,
  VaultProviderOperations,
  VaultProviderFreshness,
} from "@opengeni/contracts";

export interface VaultProviderCapabilities {
  write: boolean;
  createVault: boolean;
  totp: boolean;
  files: boolean;
  groupGrants: boolean;
  /**
   * The provider can hand its own passkeys (for example a Bitwarden login's
   * passkey) to an agent's browser through `readPasskeys`. Whether it can
   * also keep a new passkey is told by `savePasskey` being there.
   */
  passkeys: boolean;
  /** Additive: older in-process providers retain the legacy capability flags. */
  operations?: VaultProviderOperations;
}
export interface ProviderVault {
  externalVaultId: string;
  name: string;
  contentVersion: string | null;
  itemCount: number | null;
  writeAccess?: "read_only" | "read_write" | "unknown";
  operations?: VaultProviderOperations;
}
export interface ProviderFieldMeta {
  externalFieldId: string;
  name: string;
  kind: VaultFieldKind;
}
/** A passkey a provider item holds, without its key material. */
export interface ProviderPasskeyMeta {
  /** The credential id, base64url without padding. */
  credentialId: string;
  /** The relying party (site) the passkey signs in to, such as "google.com". */
  rpId: string;
  /** The account name the site registered, when the provider keeps it. */
  userName?: string | null;
}
/** A provider passkey with the key material a browser authenticator needs. */
export interface ProviderPasskey {
  /** base64url without padding. */
  credentialId: string;
  rpId: string;
  /** The site's user handle, base64url without padding, when stored. */
  userHandle: string | null;
  userName: string | null;
  userDisplayName: string | null;
  /** The private key as PKCS#8 DER, base64url without padding. */
  privateKey: string;
  /** The provider's signature counter; 0 when it does not keep one. */
  signCount: number;
  /** WebAuthn backup flags, when known by the provider. BE must not change after registration. */
  backupEligibility?: boolean;
  backupState?: boolean;
}
export interface ProviderItemMeta {
  externalItemId: string;
  name: string;
  type: VaultItemType;
  /** Display hint from the existing inventory; at most VAULT_LIMITS.usernameMaxChars. */
  username?: string | null;
  /**
   * The provider's more specific kind of item as an Opengeni category token
   * (`VAULT_ITEM_CATEGORIES`), such as "database" for a 1Password database
   * item. Absent or null for the plain type.
   */
  category?: string | null;
  websites: string[];
  fields: ProviderFieldMeta[];
  version: string | null;
  updatedAt: string | null;
  /**
   * When the connected account archived the item, as the provider reports it
   * to that account (Bitwarden's archive is per person). Absent or null for an
   * active item. An archived item is mirrored but hidden by default and
   * resolves as archived.
   */
  archivedAt?: string | null;
  /**
   * The passkeys the item holds (a provider login can carry them next to its
   * password). Absent when the provider does not report passkeys; an empty
   * list when it does and the item has none.
   */
  passkeys?: ProviderPasskeyMeta[];
}

/** Never fetch a field just for this hint, or truncate it into a different username. */
export function providerUsernameHint(value: unknown): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= VAULT_LIMITS.usernameMaxChars
    ? value
    : null;
}
export interface ProviderFieldValue {
  externalFieldId: string;
  material: SecretMaterial;
}
export interface ProviderWriteField {
  /**
   * The field to change. On an update, a field without it is new: add it, or
   * refuse with `provider_conflict` when the item lists a field of that name.
   * Never match by name instead; the name can belong to another field, as a
   * mirrored field keeps its name when same-named fields come and go.
   * Opengeni sends at most one change per existing field.
   */
  externalFieldId?: string;
  /**
   * The mirrored name. For an existing field it can differ from the listed
   * one in trailing numbers ("pin (2)" for "pin"), which is no rename
   * unless `renamed` is set.
   */
  name: string;
  /**
   * The caller gave an existing field another name than its mirrored one:
   * save the name as well as the value, or refuse with `provider_conflict`
   * before writing anything. Not sent to HTTP vault hosts, whose released
   * versions refuse unknown keys.
   */
  renamed?: true;
  kind: VaultFieldKind;
  value?: string;
  /**
   * A file field's content and file name (kind `file` only, instead of
   * `value`). Sent only to providers whose operations allow `writeFiles`.
   */
  file?: { name: string; bytes: Uint8Array };
  remove?: true;
}
export interface ProviderWriteItem {
  externalItemId?: string;
  expectedVersion?: string | null;
  name: string;
  type: VaultItemType;
  /**
   * Kept by the provider natively or in its `opengeni.type` marker field.
   * Absent or null is the plain type: an update sends the category to keep.
   */
  category?: string | null;
  websites: string[];
  /**
   * On an update, the parts the caller left alone. `name` and `websites` then
   * hold the mirrored form, which can differ from the provider's own (a
   * cleaned or shortened name), so keep what the provider has. Not sent to
   * HTTP vault hosts, whose released versions refuse unknown keys.
   */
  unchanged?: { name?: true; websites?: true };
  fields: ProviderWriteField[];
  /**
   * Passkeys a new login holds from the start, so that it and they arrive in
   * one write or not at all. Only for a provider with `savePasskey`.
   */
  passkeys?: readonly ProviderPasskey[];
}
export type ProviderCallOperation = "list" | "read" | "write" | "admin";
export interface ProviderCallBudget {
  /** Throws VaultProviderError("provider_rate_limited") when exhausted. */
  take(op: ProviderCallOperation): void;
}
export interface VaultProviderContext {
  connectionId: string | null;
  budget: ProviderCallBudget;
  signal?: AbortSignal;
  /** Trusted native scope, supplied by the authorized registry, never model arguments. */
  authority?: VaultProviderAuthority;
  /** Last successful mirror-check identity; changes invalidate attempt value caches. */
  cacheEpoch?: string | null;
  /** Recheck upstream, without retrying a mutation or bypassing provider throttling. */
  forceRefresh?: boolean;
  /** Stable caller operation identity when available. No automatic replay is implied. */
  idempotencyKey?: string;
  /** Runtime-only observation; never supplied by an agent or persisted with values. */
  onFreshness?: (freshness: VaultProviderFreshness) => void;
}

export interface VaultProviderAuthority {
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  /** Where the encrypted connection is owned, not a replacement for the calling workspace. */
  connectionWorkspaceId: string;
  sessionId?: string;
  turnId?: string;
  attemptId?: string;
  siteId?: string;
}

export interface ProviderPageRequest {
  cursor?: string;
  limit: number;
  snapshot?: string;
}

export interface ProviderPage<T> {
  items: T[];
  nextCursor: string | null;
  /**
   * Null only when upstream cannot supply snapshot consistency. A single page
   * needs none, but a multi-page listing without a snapshot proves only what
   * it contains: Opengeni lists it for discovery, yet never replaces a mirror
   * from it (that would drop items skipped while the pages were read). Every
   * page of one listing carries the same snapshot.
   */
  snapshot: string | null;
  freshness?: VaultProviderFreshness;
}

export interface VaultProvider {
  readonly id: Exclude<VaultSource, "opengeni"> | "fake";
  capabilities(): VaultProviderCapabilities;
  validate(ctx: VaultProviderContext): Promise<{
    accountName: string | null;
    /** Stable identity, when supplied by the upstream account or bridge. */
    accountId?: string;
  }>;
  /**
   * One complete response, trusted as a consistent inventory. An adapter
   * that pages upstream should implement `listVaultPage`/`listItemPage`, so
   * page consistency is checked, rather than join pages here.
   */
  listVaults(ctx: VaultProviderContext): Promise<ProviderVault[]>;
  listItems(ctx: VaultProviderContext, externalVaultId: string): Promise<ProviderItemMeta[]>;
  listVaultPage?(
    ctx: VaultProviderContext,
    page: ProviderPageRequest,
  ): Promise<ProviderPage<ProviderVault>>;
  listItemPage?(
    ctx: VaultProviderContext,
    externalVaultId: string,
    page: ProviderPageRequest,
  ): Promise<ProviderPage<ProviderItemMeta>>;
  readFields(
    ctx: VaultProviderContext,
    externalVaultId: string,
    externalItemId: string,
    externalFieldIds: readonly string[],
  ): Promise<ProviderFieldValue[]>;
  /**
   * The item's passkeys with their key material, read live for a browser
   * authenticator. Present when `capabilities().passkeys` is true. A provider
   * that withholds secrets from this account (a hide-passwords collection)
   * refuses with `provider_permission_denied`.
   */
  readPasskeys?(
    ctx: VaultProviderContext,
    externalVaultId: string,
    externalItemId: string,
  ): Promise<ProviderPasskey[]>;
  /**
   * Raise one passkey's stored signature counter to at least `signCount` after
   * the agent signed in with it, so the person's own password manager keeps
   * counting from there. Absent when the provider cannot store it.
   */
  updatePasskeySignCount?(
    ctx: VaultProviderContext,
    externalVaultId: string,
    externalItemId: string,
    update: { credentialId: string; signCount: number },
  ): Promise<void>;
  /**
   * Keep a passkey a browser registered, so that the password manager's own
   * apps can sign in with it too. It goes on the one login `loginForPasskey`
   * picks, else into a new login with `name` and `websites`. An item that
   * already holds the credential id is left as it is, so saving again after an
   * unclear answer makes no second copy. A key the provider can't hold is
   * refused with `provider_conflict` before anything is written. Absent when
   * the provider can't store passkeys: they stay in Opengeni's own vaults.
   * `notOn` names items that never take a new passkey, whatever they match.
   */
  savePasskey?(
    ctx: VaultProviderContext,
    externalVaultId: string,
    input: {
      passkey: ProviderPasskey;
      name: string;
      websites: string[];
      notOn?: readonly string[];
    },
  ): Promise<{ externalItemId: string }>;
  writeItem(
    ctx: VaultProviderContext,
    externalVaultId: string,
    item: ProviderWriteItem,
  ): Promise<ProviderItemMeta>;
  archiveItem(
    ctx: VaultProviderContext,
    externalVaultId: string,
    externalItemId: string,
  ): Promise<void>;
  createVault?(
    ctx: VaultProviderContext,
    input: { name: string; description?: string; allowAdminsAccess: boolean; groupId?: string },
  ): Promise<ProviderVault>;
}

export const VAULT_PROVIDER_ERROR_CODES = [
  "provider_auth_invalid",
  "provider_auth_expired",
  "provider_rate_limited",
  "provider_unavailable",
  "provider_conflict",
  "provider_not_found",
  /**
   * The provider refused the operation for this credential (for example a
   * write into a 1Password vault the service account can only read). The vault
   * service reports `vault_read_only` for writes, `vault_permission_denied` otherwise.
   */
  "provider_permission_denied",
  "provider_locked",
  "provider_inventory_incomplete",
  "provider_outcome_unknown",
] as const;
export type VaultProviderErrorCode = (typeof VAULT_PROVIDER_ERROR_CODES)[number];

export class VaultProviderError extends Error {
  readonly code: VaultProviderErrorCode;
  readonly retryAfterMs: number | undefined;
  /**
   * Set when Opengeni's own limit of this many provider requests per turn
   * attempt stopped the call: the provider was not asked and is not limiting.
   */
  readonly attemptLimit: number | undefined;
  constructor(
    code: VaultProviderErrorCode,
    message: string,
    retryAfterMs?: number,
    attemptLimit?: number,
  ) {
    super(message);
    this.attemptLimit = attemptLimit;
    this.name = "VaultProviderError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isVaultProviderError(error: unknown): error is VaultProviderError {
  return error instanceof VaultProviderError;
}

/**
 * The embedder's connection-credential port with its password-manager leg
 * (design §10.9, OP-6). `@opengeni/contracts` cannot name `VaultProvider`
 * (this package depends on it), so the leg is added here; core and worker
 * dependencies use this type. A host provider is linked as a vault with
 * `source: "host"` and resolved through `createVaultProviderRegistry({ host })`.
 */
export type VaultConnectionCredentialsPort = ConnectionCredentialsPort & {
  vaultProvider?: VaultProvider | null;
};

export interface VaultProviderRegistry {
  /** onepassword: loads the connection credential and the SDK lazily; host: the embedder port; fake: tests/dev. */
  forVault(vault: {
    source: VaultSource;
    providerConnectionId: string | null;
  }): Promise<VaultProvider>;
}

/**
 * A registry over fixed provider factories. Missing providers raise
 * `provider_unavailable`; `opengeni` (hosted) vaults never reach a provider.
 */
export function createVaultProviderRegistry(factories: {
  onepassword?: (connectionId: string | null) => Promise<VaultProvider>;
  host?: () => Promise<VaultProvider>;
  external?: (connectionId: string | null) => Promise<VaultProvider>;
  protonpass?: (connectionId: string | null) => Promise<VaultProvider>;
  keeper?: (connectionId: string | null) => Promise<VaultProvider>;
  bitwarden?: (connectionId: string | null) => Promise<VaultProvider>;
  awssecretsmanager?: (connectionId: string | null) => Promise<VaultProvider>;
  azurekeyvault?: (connectionId: string | null) => Promise<VaultProvider>;
  gcpsecretmanager?: (connectionId: string | null) => Promise<VaultProvider>;
}): VaultProviderRegistry {
  return {
    async forVault(vault) {
      if (vault.source === "onepassword" && factories.onepassword) {
        return factories.onepassword(vault.providerConnectionId);
      }
      if (vault.source === "host" && factories.host) return factories.host();
      if (
        vault.source !== "opengeni" &&
        vault.source !== "host" &&
        vault.source !== "onepassword"
      ) {
        const factory = factories[vault.source];
        if (factory) return factory(vault.providerConnectionId);
      }
      throw new VaultProviderError(
        "provider_unavailable",
        vault.source === "opengeni"
          ? "hosted vaults are read from the database, not a provider"
          : `no ${vault.source} vault provider is configured`,
      );
    },
  };
}

/** A registry with no providers: every provider vault is unavailable. */
export const EMPTY_VAULT_PROVIDER_REGISTRY: VaultProviderRegistry = createVaultProviderRegistry({});

/**
 * A simple counting budget: at most `limit` calls of any kind (Q-18 uses 50
 * reads per attempt). An adapter charges it only for a request it really
 * makes, never for a value it reuses. Exhaustion raises
 * `provider_rate_limited` with `attemptLimit` set.
 */
export function createProviderCallBudget(limit: number): ProviderCallBudget & { used(): number } {
  let used = 0;
  return {
    take(op) {
      if (used >= limit) {
        throw new VaultProviderError(
          "provider_rate_limited",
          `this attempt used its ${limit} vault provider calls (last: ${op})`,
          undefined,
          limit,
        );
      }
      used += 1;
    },
    used: () => used,
  };
}
