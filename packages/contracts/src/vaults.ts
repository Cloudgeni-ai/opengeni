import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
/**
 * Vaults: the Opengeni secrets model (replaces variable sets).
 *
 * A vault holds a flat list of items; an item holds named fields; hosted
 * fields keep encrypted versions. Every type here is `z.infer` of its schema.
 *
 * This module must not import runtime values from `./index` (the index
 * re-exports it); only types cross that edge.
 */
import { z } from "zod";
import { GeneratePasswordSpec } from "./secret-generator";

export const VaultOwnerKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user", "workspace", "organization", "task"]),
);
export type VaultOwnerKind = z.infer<typeof VaultOwnerKind>;
export const VaultSource = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "opengeni",
    "onepassword",
    "host",
    "external",
    "protonpass",
    "keeper",
    "bitwarden",
    "awssecretsmanager",
    "azurekeyvault",
    "gcpsecretmanager",
  ]),
);
export type VaultSource = z.infer<typeof VaultSource>;
export const VaultMode = /* @__PURE__ */ defineSchema(() => z.enum(["read_write", "read_only"]));
export type VaultMode = z.infer<typeof VaultMode>;
export const VaultSyncStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["ok", "syncing", "error", "auth_expired", "rate_limited"]),
);
export type VaultSyncStatus = z.infer<typeof VaultSyncStatus>;
/**
 * The kind of item, which decides its standard fields and its primary field.
 * Each provider item maps to one type; anything more specific (a database
 * login, a bank account, a passport) is its `category` (see
 * `VAULT_ITEM_CATEGORIES`), so an item keeps both when it moves between
 * providers.
 */
export const VaultItemType = /* @__PURE__ */ defineSchema(() =>
  z.enum(["login", "api_key", "note", "file", "passkey", "card", "identity", "ssh_key"]),
);
export type VaultItemType = z.infer<typeof VaultItemType>;

/** The item types that exist; `createItemTypes` lists at most all of them. */
export const VAULT_ITEM_TYPE_COUNT = 8;

/**
 * A provider-specific kind of item, as a lower-case snake_case token. Known
 * categories use the names in `VAULT_ITEM_CATEGORIES`; a provider category
 * Opengeni does not know is kept as the snake_case form of its own name.
 */
export const VAULT_ITEM_CATEGORY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const VaultItemCategory = /* @__PURE__ */ defineSchema(() =>
  z.string().regex(VAULT_ITEM_CATEGORY_PATTERN, "a lower-case snake_case category"),
);
export type VaultItemCategory = z.infer<typeof VaultItemCategory>;

/**
 * Categories with a shared meaning across providers, and the item type each
 * belongs to. An item with no category is the plain form of its type.
 */
export const VAULT_ITEM_CATEGORIES = {
  password: "api_key",
  database: "api_key",
  server: "api_key",
  wifi: "api_key",
  email_account: "api_key",
  software_license: "api_key",
  crypto_wallet: "api_key",
  bank_account: "note",
  membership: "note",
  passport: "note",
  driver_license: "note",
  outdoor_license: "note",
  reward_program: "note",
  national_id: "note",
  medical_record: "note",
  health_insurance: "note",
  birth_certificate: "note",
  email_alias: "note",
  address: "identity",
  person: "identity",
  photo: "file",
} as const satisfies Record<string, VaultItemType>;
export type KnownVaultItemCategory = keyof typeof VAULT_ITEM_CATEGORIES;

/**
 * The category token for a provider's own category or record-type name:
 * "BankAccount", "bank account" and "bankAccount" all become "bank_account".
 * Null when nothing usable remains.
 */
export function vaultItemCategoryToken(raw: string): string | null {
  const token = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .slice(0, 64)
    .replace(/_+$/, "");
  return VAULT_ITEM_CATEGORY_PATTERN.test(token) ? token : null;
}

/**
 * The standard fields of each type, in display order, as Opengeni names them
 * in every vault. Providers store them in their own built-in slots; any other
 * field is kept as a custom field under its own name.
 */
export const VAULT_ITEM_TYPE_FIELDS: Readonly<
  Record<VaultItemType, ReadonlyArray<{ name: string; kind: "text" | "concealed" | "totp" }>>
> = {
  login: [
    { name: "username", kind: "text" },
    { name: "password", kind: "concealed" },
    { name: "one-time password", kind: "totp" },
  ],
  api_key: [{ name: "value", kind: "concealed" }],
  note: [{ name: "note", kind: "concealed" }],
  file: [],
  passkey: [],
  card: [
    { name: "cardholder name", kind: "text" },
    { name: "brand", kind: "text" },
    { name: "number", kind: "concealed" },
    { name: "expiry month", kind: "text" },
    { name: "expiry year", kind: "text" },
    { name: "security code", kind: "concealed" },
  ],
  identity: [
    { name: "title", kind: "text" },
    { name: "first name", kind: "text" },
    { name: "middle name", kind: "text" },
    { name: "last name", kind: "text" },
    { name: "username", kind: "text" },
    { name: "company", kind: "text" },
    { name: "email", kind: "text" },
    { name: "phone", kind: "text" },
    { name: "address 1", kind: "text" },
    { name: "address 2", kind: "text" },
    { name: "address 3", kind: "text" },
    { name: "city", kind: "text" },
    { name: "state", kind: "text" },
    { name: "postal code", kind: "text" },
    { name: "country", kind: "text" },
    { name: "national ID number", kind: "concealed" },
    { name: "passport number", kind: "concealed" },
    { name: "license number", kind: "concealed" },
  ],
  ssh_key: [
    { name: "private key", kind: "concealed" },
    { name: "public key", kind: "text" },
    { name: "fingerprint", kind: "text" },
  ],
};

/**
 * A freshly generated SSH key pair for an `ssh_key` item's "private key"
 * field. Opengeni writes the private key in OpenSSH format and fills in the
 * "public key" and "fingerprint" fields; the private key never leaves the
 * vault.
 */
export const GenerateSshKeySpec = /* @__PURE__ */ defineSchema(() =>
  z.object({ algorithm: z.enum(["ed25519", "rsa4096"]).default("ed25519") }).strict(),
);
export type GenerateSshKeySpec = z.infer<typeof GenerateSshKeySpec>;

/**
 * Other names password managers give a type's standard fields (1Password's
 * "verification number" is Bitwarden's "security code"). A write stores a
 * field under any of these names in the provider's own slot, and a reference
 * that names one of them still resolves when the item names it another way.
 */
export const VAULT_FIELD_NAME_SYNONYMS: Readonly<
  Partial<Record<VaultItemType, Readonly<Record<string, readonly string[]>>>>
> = {
  card: {
    "cardholder name": ["cardholder", "name on card"],
    brand: ["type", "card type"],
    number: ["card number"],
    "security code": ["verification number", "cvv", "cvc", "cvv2", "csc"],
    "expiry month": ["exp month", "expiration month"],
    "expiry year": ["exp year", "expiration year"],
  },
  identity: {
    "first name": ["firstname", "given name"],
    "middle name": ["initial", "middle initial"],
    "last name": ["lastname", "surname", "family name"],
    email: ["email address"],
    phone: ["phone number", "default phone"],
    "address 1": ["address", "street address"],
    "postal code": ["zip", "zip code", "postcode"],
    "national ID number": ["ssn", "social security number"],
  },
  ssh_key: {},
};

function fieldNameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

/**
 * The standard field a field name stands for in an item of this type, as
 * Opengeni names it ("cvv" is a card's "security code"), or null for a
 * custom field.
 */
export function standardVaultFieldName(type: VaultItemType, name: string): string | null {
  const key = fieldNameKey(name);
  const standard = VAULT_ITEM_TYPE_FIELDS[type].find((field) => fieldNameKey(field.name) === key);
  if (standard) return standard.name;
  for (const [canonical, synonyms] of Object.entries(VAULT_FIELD_NAME_SYNONYMS[type] ?? {})) {
    if (synonyms.some((synonym) => fieldNameKey(synonym) === key)) return canonical;
  }
  return null;
}

/**
 * Every other name a reference's field name may have in another password
 * manager, across all types: a group's names when it belongs to one, else
 * nothing. Used only when the exact name finds no field.
 */
export function vaultFieldNameAlternatives(name: string): string[] {
  const key = fieldNameKey(name);
  const out = new Set<string>();
  for (const table of Object.values(VAULT_FIELD_NAME_SYNONYMS)) {
    for (const [canonical, synonyms] of Object.entries(table ?? {})) {
      const group = [canonical, ...synonyms];
      if (!group.some((entry) => fieldNameKey(entry) === key)) continue;
      for (const entry of group) if (fieldNameKey(entry) !== key) out.add(entry);
    }
  }
  return [...out];
}
export const VaultFieldKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["text", "concealed", "totp", "file"]),
);
export type VaultFieldKind = z.infer<typeof VaultFieldKind>;

/** Effective operations, not a promise that upstream permissions cannot change. */
export const VaultProviderOperations = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      createItemTypes: z.array(VaultItemType).max(VAULT_ITEM_TYPE_COUNT),
      updateItem: primitives.boolean,
      removeField: primitives.boolean,
      archiveItem: primitives.boolean,
      archiveKind: z.enum(["archive", "trash", "none"]),
      /** Permanent provider deletion is deliberately not exposed. */
      deleteItem: z.literal(false),
      restoreItem: primitives.boolean,
      readFiles: primitives.boolean,
      writeFiles: primitives.boolean,
      createTotp: primitives.boolean,
      updateTotp: primitives.boolean,
      createVault: primitives.boolean,
      restoreFieldHistory: primitives.boolean,
    })
    .strict(),
);
export type VaultProviderOperations = z.infer<typeof VaultProviderOperations>;

const ARCHIVE_KIND_STRENGTH = { archive: 2, trash: 1, none: 0 } as const;

/**
 * The weaker of two archive kinds: an archive (hidden, restorable as is) is
 * stronger than a trash (restorable until emptied), which is stronger than
 * none. A vault may narrow its adapter's archive to a trash, never widen it.
 */
export function weakerArchiveKind(
  left: VaultProviderOperations["archiveKind"],
  right: VaultProviderOperations["archiveKind"],
): VaultProviderOperations["archiveKind"] {
  return ARCHIVE_KIND_STRENGTH[left] <= ARCHIVE_KIND_STRENGTH[right] ? left : right;
}

/** A successful mirror check does not prove a customer's upstream cache is current. */
export const VaultProviderFreshness = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      state: z.enum(["current", "stale", "refreshing", "unavailable"]),
      lastCheckedAt: z.string().datetime().nullable(),
      sourceSyncedAt: z.string().datetime().nullable(),
      source: z.enum(["live", "cache", "unknown"]),
      errorCode: z.string().max(100).nullable(),
      retryAt: z.string().datetime().nullable(),
    })
    .strict(),
);
export type VaultProviderFreshness = z.infer<typeof VaultProviderFreshness>;
/** Lookup order for references that name no vault; index = tier. */
export const VAULT_LOOKUP_TIERS = ["task", "user", "workspace", "organization"] as const;
export type VaultLookupTier = (typeof VAULT_LOOKUP_TIERS)[number];

export const VAULT_LIMITS = {
  vaultsPerOwnerScope: 200,
  itemsPerVault: 2_000,
  fieldsPerItem: 50,
  versionsPerField: 10,
  nameMaxChars: 120,
  descriptionMaxChars: 2_000,
  websitesPerItem: 20,
  websiteMaxChars: 2_048,
  usernameMaxChars: 1_024,
  textValueMaxBytes: 65_536,
  fileValueMaxBytes: 262_144,
  referenceMaxChars: 300,
  execEnvMaxBytes: 262_144,
  execValueMaxBytes: 102_400,
  policyVaultIdsMax: 200,
  searchResultsMax: 50,
  /** Items one agent search call examines before it returns a cursor. */
  searchScanMax: 1_000,
  searchCursorMaxChars: 1_024,
  providerReadsPerAttempt: 50,
  providerValueCacheMs: 60_000,
} as const;

/** Default names of lazily created hosted vaults (Q-06). */
export const DEFAULT_VAULT_NAMES = {
  user: "Private",
  workspace: "Shared",
  task: "Task",
} as const;

/**
 * Default primary field per item type (§10B.2); passkeys have none, and an
 * identity's primary is its first concealed field.
 */
export const VAULT_DEFAULT_PRIMARY_FIELD: Readonly<Record<VaultItemType, string | null>> = {
  login: "password",
  api_key: "value",
  note: "note",
  file: "file",
  passkey: null,
  card: "number",
  identity: null,
  ssh_key: "private key",
};

/** Fixed passkey fields (D20). `privateKey` is concealed; the rest are text. */
export const PASSKEY_FIELD_NAMES = [
  "rpId",
  "credentialId",
  "userHandle",
  "userName",
  "privateKey",
  "backupEligibility",
  "backupState",
] as const;

// Forbidden anywhere in a name: / { } # \ and C0/C1 control characters.
// oxlint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARACTERS = /[/{}#\\\u0000-\u001f\u007f-\u009f]/;

/**
 * Q-10: 1–120 characters, no `/ { } # \` or control characters, no leading
 * or trailing whitespace, and not starting with `id:` (reserved for the ID
 * reference form). Interior spaces and any other Unicode are allowed.
 */
export function isValidSecretName(name: string): boolean {
  if (typeof name !== "string") return false;
  const length = [...name].length;
  if (length < 1 || length > VAULT_LIMITS.nameMaxChars) return false;
  if (FORBIDDEN_NAME_CHARACTERS.test(name)) return false;
  if (name.trim() !== name) return false;
  if (name.toLowerCase().startsWith("id:")) return false;
  return true;
}

/** True when `name` is reserved as a field name (the `/otp` suffix). */
export function isReservedVaultFieldName(name: string): boolean {
  return name.normalize("NFC").trim().toLowerCase() === "otp";
}

export const VaultName = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString
    .max(VAULT_LIMITS.nameMaxChars)
    .refine(isValidSecretName, "invalid_secret_name"),
);
export const VaultFieldName = /* @__PURE__ */ defineSchema(() =>
  VaultName.refine((name) => !isReservedVaultFieldName(name), "invalid_secret_name"),
);

export const VaultPolicy = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("all") }).strict(),
    z
      .object({
        mode: z.literal("selected"),
        vaultIds: z.array(primitives.uuid).max(VAULT_LIMITS.policyVaultIdsMax),
      })
      .strict(),
  ]),
);
export type VaultPolicy = z.infer<typeof VaultPolicy>;
export const VAULT_POLICY_ALL: VaultPolicy = Object.freeze({ mode: "all" }) as VaultPolicy;

/**
 * Intersect two policies. `all` is the identity; two selections keep the IDs
 * present in both (order of `a`).
 */
export function intersectVaultPolicies(a: VaultPolicy, b: VaultPolicy): VaultPolicy {
  if (a.mode === "all")
    return b.mode === "all" ? VAULT_POLICY_ALL : { mode: "selected", vaultIds: [...b.vaultIds] };
  if (b.mode === "all") return { mode: "selected", vaultIds: [...a.vaultIds] };
  const allowed = new Set(b.vaultIds);
  return { mode: "selected", vaultIds: a.vaultIds.filter((id) => allowed.has(id)) };
}

export const VaultAvailability = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      allowedWorkspaceIds: z.array(primitives.uuid).max(500).nullable(), // null = every workspace
      allowPersonalWorkspaces: primitives.boolean,
    })
    .strict(),
);
export type VaultAvailability = z.infer<typeof VaultAvailability>;

export const VaultSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    ownerKind: VaultOwnerKind,
    /** "Only me" | workspace name | organization name | "This task" */
    ownerLabel: primitives.string,
    rootSessionId: primitives.nullableUuid,
    name: primitives.string,
    description: primitives.nullableString,
    source: VaultSource,
    mode: VaultMode,
    syncStatus: VaultSyncStatus,
    syncErrorCode: primitives.nullableString,
    syncErrorMessage: primitives.nullableString,
    lastSyncedAt: primitives.nullableString,
    rateLimitedUntil: primitives.nullableString,
    providerConnectionId: primitives.nullableUuid,
    providerOperations: VaultProviderOperations.optional(),
    freshness: VaultProviderFreshness.optional(),
    /** Organization and Only-me vaults; null for workspace and task vaults. */
    availability: VaultAvailability.nullable(),
    isDefault: primitives.boolean,
    itemCount: z.number().int(),
    canWrite: primitives.boolean,
    canManage: primitives.boolean,
    generation: z.number().int(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);
export type VaultSummary = z.infer<typeof VaultSummary>;

export const VaultItemReferences = /* @__PURE__ */ defineSchema(() =>
  z.object({
    primary: primitives.nullableString,
    otp: primitives.nullableString,
    byField: z.record(primitives.string, primitives.string),
  }),
);
export type VaultItemReferences = z.infer<typeof VaultItemReferences>;

export const VaultItemSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    vaultId: primitives.uuid,
    type: VaultItemType,
    /** Provider-specific kind of item (`VAULT_ITEM_CATEGORIES`); null for the plain type. */
    category: primitives.nullableString,
    name: primitives.string,
    websites: z.array(primitives.string),
    /** Native username text field or the connected provider's display hint. */
    username: primitives.nullableString,
    hasTotp: primitives.boolean,
    hasPasskey: primitives.boolean,
    expiresAt: primitives.nullableString,
    archivedAt: primitives.nullableString,
    lastUsedAt: primitives.nullableString,
    updatedAt: primitives.string,
    references: VaultItemReferences,
  }),
);
export type VaultItemSummary = z.infer<typeof VaultItemSummary>;

export const VaultItemField = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    name: primitives.string,
    kind: VaultFieldKind,
    position: z.number().int(),
    /** null for provider fields */
    currentVersion: z.number().int().nullable(),
    /** Plaintext ONLY for kind "text"; null otherwise. */
    value: primitives.nullableString,
    fileName: primitives.nullableString,
    fileSize: z.number().int().nullable(),
    reference: primitives.string,
    updatedAt: primitives.string,
  }),
);
export type VaultItemField = z.infer<typeof VaultItemField>;

export const PasskeySummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    rpId: primitives.string,
    userName: primitives.nullableString,
    /** Last 8 characters of the credential ID. */
    credentialIdSuffix: primitives.string,
    signCount: z.number().int(),
    leasedUntil: primitives.nullableString,
    lastUsedAt: primitives.nullableString,
  }),
);
export type PasskeySummary = z.infer<typeof PasskeySummary>;

export const VaultItem = /* @__PURE__ */ defineSchema(() =>
  VaultItemSummary.extend({
    fields: z.array(VaultItemField),
    passkey: PasskeySummary.nullable(),
    aliases: z.array(primitives.string),
    primaryFieldId: primitives.nullableUuid,
    createdBySubjectId: primitives.nullableString,
    createdAt: primitives.string,
    generation: z.number().int(),
    /**
     * Use only: agents use the values by reference, and nobody can reveal,
     * copy or download them, the creator and admins included. Never undone.
     * Absent from servers before migration 1563.
     */
    useOnly: primitives.boolean.optional(),
    /**
     * Whether this caller may see the item's concealed, one-time-code and
     * file values: false when the item is use-only, or when it is shared and
     * the caller neither created it nor administers where it lives.
     * Absent from servers before migration 1563 (they let everyone who may
     * use a value reveal it).
     */
    canReveal: primitives.boolean.optional(),
  }),
);
export type VaultItem = z.infer<typeof VaultItem>;

export const VaultVersionCreatedByKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["human", "agent", "api_key", "migration", "provider", "system"]),
);
export type VaultVersionCreatedByKind = z.infer<typeof VaultVersionCreatedByKind>;

export const VaultFieldVersionMeta = /* @__PURE__ */ defineSchema(() =>
  z.object({
    version: z.number().int(),
    current: primitives.boolean,
    createdAt: primitives.string,
    createdByKind: VaultVersionCreatedByKind,
    createdBySubjectId: primitives.nullableString,
  }),
);
export type VaultFieldVersionMeta = z.infer<typeof VaultFieldVersionMeta>;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export const CreateVaultRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: VaultName,
      description: primitives.string.max(VAULT_LIMITS.descriptionMaxChars).optional(),
      ownerKind: z.enum(["user", "workspace", "organization"]),
      availability: VaultAvailability.optional(),
    })
    .strict(),
);
export type CreateVaultRequest = z.infer<typeof CreateVaultRequest>;

export const UpdateVaultRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedGeneration: z.number().int(),
      name: VaultName.optional(),
      description: primitives.string.max(VAULT_LIMITS.descriptionMaxChars).nullable().optional(),
      availability: VaultAvailability.optional(),
    })
    .strict(),
);
export type UpdateVaultRequest = z.infer<typeof UpdateVaultRequest>;

export const DeleteVaultRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ confirmName: primitives.nonEmptyString }).strict(),
);
export type DeleteVaultRequest = z.infer<typeof DeleteVaultRequest>;

const VALUE_SOURCE_KEYS = [
  "value",
  "generate",
  "generateKey",
  "fromReference",
  "fileBase64",
  "restoreVersion",
  "remove",
] as const;

/** Exactly one value source per field input. */
export function exactlyOneValueSource(
  input: Partial<Record<(typeof VALUE_SOURCE_KEYS)[number], unknown>>,
): boolean {
  return VALUE_SOURCE_KEYS.filter((key) => input[key] !== undefined).length === 1;
}

export const VaultFieldInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      fieldId: primitives.optionalUuid,
      name: VaultFieldName,
      /** Default concealed; a field named "username" defaults to text. */
      kind: VaultFieldKind.optional(),
      value: z.string().optional(),
      generate: GeneratePasswordSpec.optional(),
      generateKey: GenerateSshKeySpec.optional(),
      fromReference: primitives.string.max(VAULT_LIMITS.referenceMaxChars).optional(),
      fileBase64: z.string().optional(),
      fileName: z.string().max(255).optional(),
      restoreVersion: z.number().int().optional(),
      remove: z.literal(true).optional(),
    })
    .strict()
    .refine(
      exactlyOneValueSource,
      "exactly one of value|generate|generateKey|fromReference|fileBase64|restoreVersion|remove",
    ),
);
export type VaultFieldInput = z.infer<typeof VaultFieldInput>;

const CreateVaultItemShape = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: VaultItemType,
      category: VaultItemCategory.nullable().optional(),
      name: VaultName,
      websites: z
        .array(primitives.string.max(VAULT_LIMITS.websiteMaxChars))
        .max(VAULT_LIMITS.websitesPerItem)
        .optional(),
      expiresAt: primitives.string.datetime({ offset: true }).nullable().optional(),
      fields: z.array(VaultFieldInput).max(VAULT_LIMITS.fieldsPerItem),
      primaryFieldName: z.string().optional(),
      /**
       * Make the item use-only: its values can be used by reference and
       * replaced, but never shown again to anyone. Hosted vaults only; it
       * cannot be turned off.
       */
      useOnly: z.literal(true).optional(),
    })
    .strict(),
);
export const CreateVaultItemRequest = CreateVaultItemShape;
export type CreateVaultItemRequest = z.infer<typeof CreateVaultItemRequest>;

export const UpdateVaultItemRequest = /* @__PURE__ */ defineSchema(() =>
  CreateVaultItemShape.partial().extend({ expectedGeneration: z.number().int() }).strict(),
);
export type UpdateVaultItemRequest = z.infer<typeof UpdateVaultItemRequest>;

export const MoveVaultItemRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      targetVaultId: primitives.uuid,
      mode: z.enum(["move", "copy"]),
      newName: VaultName.optional(),
    })
    .strict(),
);
export type MoveVaultItemRequest = z.infer<typeof MoveVaultItemRequest>;

export const RevealVaultFieldRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ version: z.number().int().optional() }).strict(),
);
export type RevealVaultFieldRequest = z.infer<typeof RevealVaultFieldRequest>;

export const RevealVaultFieldResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    value: primitives.string,
    encoding: z.enum(["utf8", "base64"]),
    version: z.number().int().nullable(),
    totp: z
      .object({
        code: primitives.string,
        periodSeconds: z.number().int(),
        expiresAt: primitives.string,
      })
      .nullable(),
  }),
);
export type RevealVaultFieldResponse = z.infer<typeof RevealVaultFieldResponse>;

export const RestoreVaultFieldVersionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ version: primitives.positiveInteger }).strict(),
);
export type RestoreVaultFieldVersionRequest = z.infer<typeof RestoreVaultFieldVersionRequest>;

const QUERY_TRUE = new Set(["true", "1", "yes"]);
const QUERY_FALSE = new Set(["false", "0", "no"]);
const QueryBoolean = /* @__PURE__ */ defineSchema(() =>
  z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    return QUERY_TRUE.has(normalized) ? true : QUERY_FALSE.has(normalized) ? false : value;
  }, primitives.boolean),
);
const QueryInt = /* @__PURE__ */ defineSchema(() =>
  z.preprocess(
    (value) => (typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value),
    z.number().int().min(1).max(200),
  ),
);

/**
 * Query strings are accepted as strings too ("true", "1", "50"). Archived
 * items are left out unless `includeArchived` is set; a connected vault's
 * archived items are the ones its connected account archived.
 */
export const ListVaultItemsQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    q: z.string().max(200).optional(),
    type: VaultItemType.optional(),
    includeArchived: QueryBoolean.optional(),
    cursor: z.string().optional(),
    limit: QueryInt.optional(),
  }),
);
export type ListVaultItemsQuery = z.infer<typeof ListVaultItemsQuery>;

export const ListVaultsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ vaults: z.array(VaultSummary) }),
);
export type ListVaultsResponse = z.infer<typeof ListVaultsResponse>;
/**
 * Every organization vault, wherever it works. `complete` is false while the
 * server can only list the ones that work in the requested workspace.
 */
export const ListOrganizationVaultsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ vaults: z.array(VaultSummary), complete: z.boolean() }),
);
export type ListOrganizationVaultsResponse = z.infer<typeof ListOrganizationVaultsResponse>;
export const ListVaultItemsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    items: z.array(VaultItemSummary),
    nextCursor: primitives.nullableString,
  }),
);
export type ListVaultItemsResponse = z.infer<typeof ListVaultItemsResponse>;
export const ListVaultFieldVersionsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    versions: z.array(VaultFieldVersionMeta),
  }),
);
export type ListVaultFieldVersionsResponse = z.infer<typeof ListVaultFieldVersionsResponse>;

export const SetSessionVaultPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ policy: VaultPolicy }).strict(),
);
export type SetSessionVaultPolicyRequest = z.infer<typeof SetSessionVaultPolicyRequest>;

export const SessionSecretsView = /* @__PURE__ */ defineSchema(() =>
  z.object({
    capabilityEnabled: primitives.boolean,
    policy: VaultPolicy,
    effectiveVaultIds: z.array(primitives.uuid),
    /** Nearest ancestor that narrowed, if any. */
    narrowedBySessionId: primitives.nullableUuid,
    taskVault: VaultSummary.nullable(),
    taskItems: z.array(VaultItemSummary),
    reachableVaults: z.array(
      VaultSummary.extend({ selected: primitives.boolean, selectable: primitives.boolean }),
    ),
  }),
);
export type SessionSecretsView = z.infer<typeof SessionSecretsView>;

export const InstallOnePasswordRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      // Real service-account tokens are long; the dev fakes (ops_fake_healthy) are 16 chars.
      token: primitives.string.trim().min(16).max(4_096),
      ownership: z.enum(["user", "workspace", "organization"]),
      planTier: z.enum(["family", "teams", "business"]).default("teams"),
      label: z.string().max(120).optional(),
    })
    .strict(),
);
export type InstallOnePasswordRequest = z.infer<typeof InstallOnePasswordRequest>;

export const ProviderVaultMeta = /* @__PURE__ */ defineSchema(() =>
  z.object({
    externalVaultId: primitives.string,
    name: primitives.string,
    itemCount: z.number().int().nullable(),
    linkedVaultId: primitives.nullableUuid,
    /** Unknown means the provider does not expose the grant; writes still check upstream. */
    writeAccess: z.enum(["read_only", "read_write", "unknown"]).optional(),
    operations: VaultProviderOperations.optional(),
  }),
);
export type ProviderVaultMeta = z.infer<typeof ProviderVaultMeta>;

export const InstallOnePasswordResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connectionId: primitives.uuid,
    accountName: primitives.nullableString,
    vaults: z.array(ProviderVaultMeta),
  }),
);
export type InstallOnePasswordResponse = z.infer<typeof InstallOnePasswordResponse>;

/** A 1Password service account connected in a workspace. Never carries the token. */
export const OnePasswordConnectionSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    /** Who can use the vaults linked through it. */
    ownership: z.enum(["user", "workspace", "organization"]),
    /** Sign-in host from the token, for example "my.1password.com". */
    accountName: primitives.nullableString,
    label: primitives.nullableString,
    planTier: z.enum(["family", "teams", "business"]),
    /** When the current token was last checked against 1Password. */
    verifiedAt: primitives.string,
    createdAt: primitives.string,
    createdBySubjectId: primitives.nullableString,
    /** The caller can link vaults, replace the token and disconnect it. */
    canManage: primitives.boolean,
  }),
);
export type OnePasswordConnectionSummary = z.infer<typeof OnePasswordConnectionSummary>;

export const ListOnePasswordConnectionsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connections: z.array(OnePasswordConnectionSummary),
  }),
);
export type ListOnePasswordConnectionsResponse = z.infer<typeof ListOnePasswordConnectionsResponse>;

/** A new token for an existing connection; its linked vaults keep working. */
export const ReplaceOnePasswordTokenRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      token: primitives.string.trim().min(16).max(4_096),
      planTier: z.enum(["family", "teams", "business"]).optional(),
    })
    .strict(),
);
export type ReplaceOnePasswordTokenRequest = z.infer<typeof ReplaceOnePasswordTokenRequest>;

export const DisconnectOnePasswordResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The Opengeni vaults that were unlinked. Nothing is deleted in 1Password. */
    unlinkedVaultIds: z.array(primitives.uuid),
  }),
);
export type DisconnectOnePasswordResponse = z.infer<typeof DisconnectOnePasswordResponse>;

/** Providers installed through the generic connection lifecycle. */
export const ExternalVaultProviderKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "external",
    "protonpass",
    "keeper",
    "bitwarden",
    "awssecretsmanager",
    "azurekeyvault",
    "gcpsecretmanager",
  ]),
);
export type ExternalVaultProviderKind = z.infer<typeof ExternalVaultProviderKind>;

/** Write-only setup material. Never included in connection summaries or logs. */
export const VaultProviderCredentials = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("provider", [
    z
      .object({
        provider: z.literal("external"),
        endpoint: z.string().url().max(2_048),
        signingSecret: z.string().min(32).max(4_096),
      })
      .strict(),
    /**
     * Bitwarden or Vaultwarden: the server address, the account's personal
     * API key (Settings, Security, Keys) and the master password. The master
     * password opens the account once during setup and is never stored.
     */
    z
      .object({
        provider: z.literal("bitwarden"),
        serverUrl: z.string().trim().min(1).max(2_048),
        clientId: z.string().trim().min(1).max(200),
        clientSecret: z.string().trim().min(1).max(1_024),
        masterPassword: z.string().min(1).max(1_024),
      })
      .strict(),
    z
      .object({
        provider: z.literal("protonpass"),
        token: z.string().min(16).max(4_096),
      })
      .strict(),
    z
      .object({
        provider: z.literal("keeper"),
        oneTimeToken: z.string().min(16).max(4_096),
        /** Optional region host for tokens that do not encode one. */
        hostname: z.string().max(253).optional(),
      })
      .strict(),
    /**
     * Cloud secret stores hold no setup secret: they authenticate with the
     * connection's workspace cloud identity (docs/credentials.md#cloud-identities).
     * Each region, key vault or project becomes one linkable vault.
     */
    z
      .object({
        provider: z.literal("awssecretsmanager"),
        regions: z
          .array(
            z
              .string()
              .trim()
              .regex(/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/u, {
                message: "Use AWS region names, like eu-north-1",
              }),
          )
          .min(1)
          .max(20),
      })
      .strict(),
    z
      .object({
        provider: z.literal("azurekeyvault"),
        /** Key vault names, as in https://<name>.vault.azure.net. */
        vaults: z
          .array(
            z
              .string()
              .trim()
              .regex(/^[a-z][a-z0-9-]{1,22}[a-z0-9]$/iu, {
                message: "Use key vault names, like contoso-prod",
              }),
          )
          .min(1)
          .max(50),
      })
      .strict(),
    z
      .object({
        provider: z.literal("gcpsecretmanager"),
        projects: z
          .array(
            z
              .string()
              .trim()
              .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u, {
                message: "Use project IDs, like my-project",
              }),
          )
          .min(1)
          .max(20),
      })
      .strict(),
  ]),
);
export type VaultProviderCredentials = z.infer<typeof VaultProviderCredentials>;

export const InstallVaultProviderRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      credentials: VaultProviderCredentials,
      ownership: z.enum(["user", "workspace", "organization"]),
      label: primitives.string.trim().min(1).max(120).optional(),
    })
    .strict(),
);
export type InstallVaultProviderRequest = z.infer<typeof InstallVaultProviderRequest>;

export const ReplaceVaultProviderCredentialsRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ credentials: VaultProviderCredentials }).strict(),
);
export type ReplaceVaultProviderCredentialsRequest = z.infer<
  typeof ReplaceVaultProviderCredentialsRequest
>;

/** Includes legacy 1Password connections; existing 1Password routes remain supported. */
export const VaultProviderConnectionSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    provider: z.enum([
      "onepassword",
      "external",
      "protonpass",
      "keeper",
      "bitwarden",
      "awssecretsmanager",
      "azurekeyvault",
      "gcpsecretmanager",
    ]),
    ownership: z.enum(["user", "workspace", "organization"]),
    accountName: primitives.nullableString,
    label: primitives.nullableString,
    verifiedAt: primitives.string,
    createdAt: primitives.string,
    createdBySubjectId: primitives.nullableString,
    canManage: primitives.boolean,
    operations: VaultProviderOperations,
    /** Only 1Password uses a plan tier. */
    planTier: z.enum(["family", "teams", "business"]).optional(),
    /** Unavailable means this deployment cannot run the adapter, not bad credentials. */
    available: primitives.boolean,
    /** Setup material is saved, but provider verification has not completed. */
    verificationStatus: z.enum(["ready", "pending"]).optional(),
  }),
);
export type VaultProviderConnectionSummary = z.infer<typeof VaultProviderConnectionSummary>;

/** Deployment configuration, independent of whether anyone has connected yet. */
export const VaultProviderAvailability = /* @__PURE__ */ defineSchema(() =>
  z.object({
    provider: VaultProviderConnectionSummary.shape.provider,
    available: primitives.boolean,
    reason: z.enum(["not_enabled"]).nullable(),
  }),
);
export type VaultProviderAvailability = z.infer<typeof VaultProviderAvailability>;

export const ListVaultProviderConnectionsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connections: z.array(VaultProviderConnectionSummary),
    /** Additive: older servers may omit this metadata-only deployment catalog. */
    providers: z.array(VaultProviderAvailability).optional(),
  }),
);
export type ListVaultProviderConnectionsResponse = z.infer<
  typeof ListVaultProviderConnectionsResponse
>;

export const InstallVaultProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connectionId: primitives.uuid,
    accountName: primitives.nullableString,
    provider: ExternalVaultProviderKind,
    operations: VaultProviderOperations,
    vaults: z.array(ProviderVaultMeta),
    /** Retry verification on this connection; never replay a consumed bootstrap token. */
    discoveryPending: primitives.optionalBoolean,
    errorCode: z.string().max(100).optional(),
  }),
);
export type InstallVaultProviderResponse = z.infer<typeof InstallVaultProviderResponse>;

export const DisconnectVaultProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ unlinkedVaultIds: z.array(primitives.uuid) }),
);
export type DisconnectVaultProviderResponse = z.infer<typeof DisconnectVaultProviderResponse>;

export const LinkProviderVaultRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      provider: z.enum([
        "onepassword",
        "host",
        "external",
        "protonpass",
        "keeper",
        "bitwarden",
        "awssecretsmanager",
        "azurekeyvault",
        "gcpsecretmanager",
      ]),
      /** Required except for an in-process host provider. */
      connectionId: primitives.optionalUuid,
      externalVaultId: primitives.string,
      ownerKind: z.enum(["user", "workspace", "organization"]),
      mode: VaultMode,
      name: VaultName.optional(),
      availability: VaultAvailability.optional(),
    })
    .strict(),
);
export type LinkProviderVaultRequest = z.infer<typeof LinkProviderVaultRequest>;

export const CreateManagedProviderVaultRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: VaultName,
      ownerKind: z.enum(["user", "workspace", "organization"]),
      groupId: z.string().optional(),
    })
    .strict(),
);
export type CreateManagedProviderVaultRequest = z.infer<typeof CreateManagedProviderVaultRequest>;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const VaultErrorCode = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "vault_not_found",
    "vault_item_not_found",
    "vault_field_not_found",
    "vault_name_conflict",
    "vault_item_name_conflict",
    "vault_limit_reached",
    "vault_read_only",
    /**
     * A writable connected vault cannot do this one thing (an item type, a
     * file, a one-time password or an operation its provider does not
     * offer). Unlike `vault_read_only`, other writes still work.
     */
    "vault_operation_unsupported",
    "vault_generation_conflict",
    "vault_permission_denied",
    /** A session's vault policy reaches outside its parent's effective vaults (AX-2). */
    "vault_policy_outside_parent",
    "vault_reveal_requires_human",
    "encryption_key_missing",
    "provider_auth_invalid",
    "provider_auth_expired",
    "provider_rate_limited",
    "provider_unavailable",
    "provider_conflict",
    "provider_locked",
    "provider_inventory_incomplete",
    "provider_outcome_unknown",
    "variable_sets_removed",
    "secret_save_forbidden",
    "invalid_secret_name",
    "secret_value_too_large",
    "human_auth_required",
    "secret_search_cursor_invalid",
  ]),
);
export type VaultErrorCode = z.infer<typeof VaultErrorCode>;

export const VaultApiError = /* @__PURE__ */ defineSchema(() =>
  z.object({
    error: VaultErrorCode,
    message: primitives.string,
    details: z.record(primitives.string, z.unknown()).optional(),
  }),
);
export type VaultApiError = z.infer<typeof VaultApiError>;

/** HTTP status for every vault error code (§10B.1.1). */
export const VAULT_ERROR_HTTP_STATUS: Readonly<Record<VaultErrorCode, number>> = {
  vault_not_found: 404,
  vault_item_not_found: 404,
  vault_field_not_found: 404,
  vault_name_conflict: 409,
  vault_item_name_conflict: 409,
  vault_generation_conflict: 409,
  provider_conflict: 409,
  vault_limit_reached: 422,
  invalid_secret_name: 422,
  secret_value_too_large: 422,
  secret_save_forbidden: 422,
  secret_search_cursor_invalid: 422,
  vault_policy_outside_parent: 422,
  vault_read_only: 403,
  vault_operation_unsupported: 422,
  vault_permission_denied: 403,
  vault_reveal_requires_human: 403,
  human_auth_required: 403,
  variable_sets_removed: 422,
  encryption_key_missing: 503,
  provider_unavailable: 503,
  provider_rate_limited: 429,
  provider_auth_invalid: 401,
  provider_auth_expired: 401,
  provider_locked: 423,
  provider_inventory_incomplete: 503,
  provider_outcome_unknown: 503,
};

// ---------------------------------------------------------------------------
// Agent tools (capability `secrets`)
// ---------------------------------------------------------------------------

export const SECRET_TOOL_NAMES = [
  "secret_search",
  "secret_save",
  "secret_get",
  "secret_move",
  "secret_delete",
] as const;
export type SecretToolName = (typeof SECRET_TOOL_NAMES)[number];

export const SECRET_SAVE_TO = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user", "task", "workspace"]),
);
export type SecretSaveTo = z.infer<typeof SECRET_SAVE_TO>;

export const SecretSearchInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      query: z.string().max(200).optional(),
      website: primitives.string.max(VAULT_LIMITS.websiteMaxChars).optional(),
      type: VaultItemType.optional(),
      /** Vault name or ID. */
      vault: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(VAULT_LIMITS.searchResultsMax).default(20),
      /** `nextCursor` from the previous call with the same filters. */
      cursor: primitives.string.max(VAULT_LIMITS.searchCursorMaxChars).optional(),
      /** Refresh provider metadata and subsequent value reads; never bypass rate limits. */
      refresh: primitives.optionalBoolean,
    })
    .strict(),
);
export type SecretSearchInput = z.infer<typeof SecretSearchInput>;

export const SecretSearchResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    vault: z.object({
      id: primitives.uuid,
      name: primitives.string,
      ownerKind: VaultOwnerKind,
      source: VaultSource,
      mode: VaultMode,
    }),
    item: z.object({
      id: primitives.uuid,
      name: primitives.string,
      type: VaultItemType,
      category: primitives.nullableString,
      websites: z.array(primitives.string),
      username: primitives.nullableString,
      hasTotp: primitives.boolean,
      hasPasskey: primitives.boolean,
      expiresAt: primitives.nullableString,
    }),
    fields: z.array(z.object({ name: primitives.string, kind: VaultFieldKind })),
    references: VaultItemReferences,
  }),
);
export type SecretSearchResult = z.infer<typeof SecretSearchResult>;
export const SecretSearchVault = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    name: primitives.string,
    ownerKind: VaultOwnerKind,
    source: VaultSource,
    mode: VaultMode,
    itemCount: primitives.nonnegativeInteger,
    freshness: VaultProviderFreshness.optional(),
  }),
);
export type SecretSearchVault = z.infer<typeof SecretSearchVault>;
export const SecretSearchOutput = /* @__PURE__ */ defineSchema(() =>
  z.object({
    items: z.array(SecretSearchResult),
    /** True when more matches remain; pass `nextCursor` to continue. */
    truncated: primitives.boolean,
    nextCursor: primitives.nullableString,
    /** Every vault the caller can reach, on the first page only. */
    vaults: z.array(SecretSearchVault).optional(),
    /** False when a reachable provider could not be checked; empty items are not proof of absence. */
    complete: primitives.optionalBoolean,
    /** Included on every page so failures are not lost after page one. */
    sources: z
      .array(
        z.object({
          vaultId: primitives.uuid,
          freshness: VaultProviderFreshness,
        }),
      )
      .optional(),
  }),
);
export type SecretSearchOutput = z.infer<typeof SecretSearchOutput>;

export const SecretSaveFieldInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: VaultFieldName,
      kind: VaultFieldKind.optional(),
      value: z.string().optional(),
      generate: GeneratePasswordSpec.optional(),
      /** An `ssh_key` item's "private key" only: a new key pair. */
      generateKey: GenerateSshKeySpec.optional(),
      fromReference: primitives.string.max(VAULT_LIMITS.referenceMaxChars).optional(),
      restoreVersion: z.number().int().optional(),
    })
    .strict()
    .refine(
      exactlyOneValueSource,
      "exactly one of value|generate|generateKey|fromReference|restoreVersion",
    ),
);
export type SecretSaveFieldInput = z.infer<typeof SecretSaveFieldInput>;

export const SecretSaveInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      item: VaultName,
      /** Vault name or ID; defaults to the saveTo scope's default vault. */
      vault: z.string().max(200).optional(),
      saveTo: SECRET_SAVE_TO.optional(),
      type: VaultItemType.default("login"),
      /** A more specific kind of item, such as "database" or "bank_account". */
      category: VaultItemCategory.nullable().optional(),
      websites: z
        .array(primitives.string.max(VAULT_LIMITS.websiteMaxChars))
        .max(VAULT_LIMITS.websitesPerItem)
        .optional(),
      username: z.string().max(512).optional(),
      fields: z.array(SecretSaveFieldInput).max(VAULT_LIMITS.fieldsPerItem).optional(),
      mode: z.enum(["create", "update", "upsert"]).default("upsert"),
    })
    .strict(),
);
export type SecretSaveInput = z.infer<typeof SecretSaveInput>;
export const SecretSaveOutput = /* @__PURE__ */ defineSchema(() =>
  z.object({
    item: VaultItemSummary,
    references: VaultItemReferences,
    generatedFields: z.array(primitives.string),
  }),
);
export type SecretSaveOutput = z.infer<typeof SecretSaveOutput>;

export const SecretGetInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      reference: primitives.nonEmptyString.max(VAULT_LIMITS.referenceMaxChars),
      version: z.number().int().optional(),
    })
    .strict(),
);
export type SecretGetInput = z.infer<typeof SecretGetInput>;
export const SecretGetOutput = RevealVaultFieldResponse;
export type SecretGetOutput = RevealVaultFieldResponse;

export const SecretMoveInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      reference: primitives.nonEmptyString.max(VAULT_LIMITS.referenceMaxChars),
      /** Vault name or ID. */
      toVault: z.string().min(1).max(200),
      mode: z.enum(["move", "copy"]).default("move"),
      newName: VaultName.optional(),
    })
    .strict(),
);
export type SecretMoveInput = z.infer<typeof SecretMoveInput>;
export const SecretMoveOutput = /* @__PURE__ */ defineSchema(() =>
  z.object({
    item: VaultItemSummary,
    references: VaultItemReferences,
  }),
);
export type SecretMoveOutput = z.infer<typeof SecretMoveOutput>;

export const SecretDeleteInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      reference: primitives.nonEmptyString.max(VAULT_LIMITS.referenceMaxChars),
      erase: z.boolean().optional(),
    })
    .strict(),
);
export type SecretDeleteInput = z.infer<typeof SecretDeleteInput>;
export const SecretDeleteOutput = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.object({ archived: z.literal(true), restoreHint: primitives.string }),
    // erase: true on an item this chat created that nothing else moved,
    // copied, edited or used (2060).
    z.object({ erased: z.literal(true), note: primitives.string }),
  ]),
);
export type SecretDeleteOutput = z.infer<typeof SecretDeleteOutput>;

/**
 * The model-facing `secret_delete` description: the archive text it always
 * had, plus one sentence for the opt-in erase (2060).
 */
export const SECRET_DELETE_DESCRIPTION =
  "Archive a saved item you no longer need. A person can restore it from the vault's archived items. With erase: true, an item this chat created with secret_save or a secret question is erased for good instead, unless it was since archived, moved or copied, saved by reference in a credential profile or schedule, or edited or used outside this chat; the result says which happened.";

/** `secret_delete` result for an erased item (erase: true, and the item qualified). */
export function secretDeleteErased(name: string): SecretDeleteOutput {
  return {
    erased: true,
    note: `${name} was created in this chat, so it is erased for good; it can't be restored.`,
  };
}

/**
 * `secret_delete` result for an archived item without erase, unchanged from
 * before 2060; `place` names where a person restores it.
 */
export function secretDeleteArchived(name: string, place: string): SecretDeleteOutput {
  return { archived: true, restoreHint: `A person can restore ${name} from ${place}.` };
}

/**
 * `secret_delete` result when erase was asked for but the item was archived
 * instead. `providerPlace` is set for a connected vault, whose items are never
 * erased here, and names where a person restores it.
 */
export function secretDeleteNotErased(name: string, providerPlace?: string): SecretDeleteOutput {
  return {
    archived: true,
    restoreHint:
      providerPlace === undefined
        ? `${name} was archived, not erased: it wasn't created in this chat, or since then it was archived, moved, copied, saved by reference in a credential profile or schedule, or edited or used outside this chat. A person can restore it or delete it permanently from the vault's archived items.`
        : `${name} was archived, not erased: items in a connected vault are never erased here. A person can restore it from ${providerPlace}.`,
  };
}

/**
 * `secret_delete` result when erase was asked for an item this chat created
 * but that is archived already, so no reachable item matches any more.
 */
export function secretDeleteAlreadyArchived(name: string): SecretDeleteOutput {
  return {
    archived: true,
    restoreHint: `${name} is already archived, so it can't be erased here. A person can delete it permanently from the vault's archived items.`,
  };
}

/**
 * `secret_delete` result when erase was asked for but whether something saved
 * for later still uses the item couldn't be checked, so it was archived.
 */
export function secretDeleteUnconfirmed(name: string): SecretDeleteOutput {
  return {
    archived: true,
    restoreHint: `${name} was archived, not erased: it couldn't be confirmed that nothing saved for later still uses it. A person can restore it or delete it permanently from the vault's archived items.`,
  };
}

// ---------------------------------------------------------------------------
// Events, audit and metrics (§10B.1.9)
// ---------------------------------------------------------------------------

export const VAULT_POLICY_UPDATED_EVENT_TYPE = "session.vaultPolicy.updated" as const;

export const VAULT_AUDIT_ACTIONS = [
  "vault.created",
  "vault.updated",
  "vault.deleted",
  "vault.item.created",
  "vault.item.updated",
  "vault.item.archived",
  "vault.item.restored",
  "vault.item.deleted",
  "vault.item.moved",
  "vault.item.copied",
  "vault.field.set",
  "vault.field.revealed",
  "vault.secret.used",
  "vault.secret.read",
  "vault.secret.read.denied",
  "vault.reference.failed",
  "vault.provider.connected",
  "vault.provider.linked",
  "vault.provider.synced",
  "vault.provider.error",
  "vault.passkey.registered",
  "vault.passkey.asserted",
  "vault.policy.updated",
  "vault.migrated",
] as const;
export const VaultAuditAction = /* @__PURE__ */ defineSchema(() => z.enum(VAULT_AUDIT_ACTIONS));
export type VaultAuditAction = z.infer<typeof VaultAuditAction>;
export const VAULT_AUDIT_TARGET_TYPES = ["vault", "vault_item"] as const;

export const VAULT_METRIC_NAMES = {
  resolutions: "opengeni_secret_resolutions_total",
  resolutionDuration: "opengeni_secret_resolution_duration_seconds",
  execEnvBytes: "opengeni_secret_exec_env_bytes",
  providerCalls: "opengeni_vault_provider_calls_total",
  providerRateLimited: "opengeni_vault_provider_rate_limited_total",
  passkeyAssertions: "opengeni_passkey_assertions_total",
} as const;
