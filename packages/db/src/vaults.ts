/**
 * Vault storage (migration 0739). Every vault table is reachable only through
 * the SECURITY DEFINER routines of that migration; each function here calls
 * exactly one of them inside `withRlsContext` (plus the subject GUC for
 * people). Values stay encrypted at this layer: callers encrypt before writes
 * and decrypt after reads with `environment-crypto`.
 */
import { sql } from "drizzle-orm";
import {
  VaultErrorCode,
  type SecretPrincipal,
  type SecretSaveTo,
  type VaultFieldKind,
  type VaultItemType,
  type VaultMode,
  type VaultOwnerKind,
  type VaultPolicy,
  type VaultProviderOperations,
  type VaultSource,
  type VaultSyncStatus,
  type VaultVersionCreatedByKind,
} from "@opengeni/contracts";
import {
  rawRows,
  setSubjectRlsContext,
  withoutSessionRlsActor,
  withRlsContext,
  type Database,
} from "./database";
import { nestedPostgresSqlState } from "./persistence-errors";

export type VaultDbContext =
  | { kind: "subject"; accountId: string; workspaceId: string; subjectId: string }
  | { kind: "principal"; principal: SecretPrincipal };

/** A vault routine refused the call; `code` is the API error code. */
export class VaultError extends Error {
  override readonly name = "VaultError";
  constructor(
    readonly code: VaultErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function isVaultError(error: unknown): error is VaultError {
  return error instanceof VaultError;
}

const VAULT_ERROR_HINT = "opengeni.vault_error";

/** Map a database error raised by a vault routine to VaultError; null otherwise. */
export function vaultErrorFromDatabase(error: unknown): VaultError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { hint?: unknown; message?: unknown; detail?: unknown };
    if (candidate.hint === VAULT_ERROR_HINT && typeof candidate.message === "string") {
      const separator = candidate.message.indexOf(": ");
      const parsedCode = VaultErrorCode.safeParse(
        separator > 0 ? candidate.message.slice(0, separator) : candidate.message,
      );
      let details: Record<string, unknown> | undefined;
      if (typeof candidate.detail === "string" && candidate.detail.length > 0) {
        try {
          const parsed: unknown = JSON.parse(candidate.detail);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            details = parsed as Record<string, unknown>;
          }
        } catch {
          details = undefined;
        }
      }
      return new VaultError(
        parsedCode.success ? parsedCode.data : "vault_permission_denied",
        separator > 0 ? candidate.message.slice(separator + 2) : candidate.message,
        details && Object.keys(details).length > 0 ? details : undefined,
      );
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function contextScope(context: VaultDbContext): {
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  principal: string | null;
} {
  if (context.kind === "subject") {
    return {
      accountId: context.accountId,
      workspaceId: context.workspaceId,
      subjectId: context.subjectId,
      principal: null,
    };
  }
  const principal = context.principal;
  return {
    accountId: principal.accountId,
    workspaceId: principal.workspaceId,
    subjectId:
      principal.kind === "attempt" || principal.kind === "service_connection"
        ? null
        : principal.subjectId,
    principal: JSON.stringify(principal),
  };
}

async function inVaultContext<T>(
  db: Database,
  context: VaultDbContext,
  fn: (scoped: Database, principal: string | null) => Promise<T>,
): Promise<T> {
  const scope = contextScope(context);
  // A shared service connection reads as the workspace itself, never as
  // whoever's request is running (an API route or a sync acting for a
  // person): drop the ambient actor and any subject the caller set.
  const asService = context.kind !== "subject" && context.principal.kind === "service_connection";
  const run = async () =>
    await withRlsContext(
      db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (scoped) => {
        if (asService)
          await rawRows(scoped, sql`select set_config('opengeni.subject_id', '', true)`);
        else if (scope.subjectId) await setSubjectRlsContext(scoped, scope.subjectId);
        return await fn(scoped, scope.principal);
      },
    );
  try {
    return asService ? await withoutSessionRlsActor(run) : await run();
  } catch (error) {
    throw vaultErrorFromDatabase(error) ?? error;
  }
}

async function one<T>(scoped: Database, query: ReturnType<typeof sql>): Promise<T> {
  const rows = await rawRows<{ value: T }>(scoped, query);
  if (rows.length !== 1) throw new Error("vault routine returned no row");
  return rows[0]!.value;
}

async function many<T>(scoped: Database, query: ReturnType<typeof sql>): Promise<T[]> {
  const rows = await rawRows<{ value: T }>(scoped, query);
  return rows.map((row) => row.value);
}

function json(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// Row shapes (as the routines return them; values encrypted)
// ---------------------------------------------------------------------------

/**
 * What a provider (or its bridge) said about its own upstream freshness at
 * the last successful check (0789). Opengeni's own check time is
 * `lastSyncedAt`; it never stands in for `sourceSyncedAt`.
 */
export type StoredProviderFreshness = {
  source: "live" | "cache" | "unknown";
  sourceSyncedAt: string | null;
};

export type VaultRow = {
  id: string;
  workspaceId: string;
  ownerKind: VaultOwnerKind;
  ownerLabel: string | null;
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
  providerVaultRef: string | null;
  /** Effective operations the provider last reported (0789); null before the first check. */
  providerOperations?: VaultProviderOperations | null;
  /** The provider's own freshness observation from the last successful check (0789). */
  providerFreshness?: StoredProviderFreshness | null;
  /**
   * Durable value-cache epoch (0789, bigint as text). Every complete mirror
   * replacement advances it; provider value caches compare it before reuse.
   */
  providerCacheEpoch?: string;
  availability: { allowedWorkspaceIds: string[] | null; allowPersonalWorkspaces: boolean } | null;
  isDefault: boolean;
  /** The connected vault its owner chose for the secrets their agents save. */
  takesNewSecrets: boolean;
  itemCount: number;
  /** A user vault owned by the caller's membership. */
  ownedByCaller: boolean;
  generation: number;
  createdBySubjectId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Lookup tier: 0 task, 1 Only me, 2 workspace, 3 organization. */
  tier: number;
};

export type VaultFieldRow = {
  id: string;
  name: string;
  kind: VaultFieldKind;
  position: number;
  currentVersion: number | null;
  providerFieldRef: string | null;
  fileName: string | null;
  fileSize: number | null;
  updatedAt: string;
  /** Current ciphertext for text fields only (all text fields on item reads; username/rpId/credentialId on lists). */
  valueEncrypted: string | null;
};

export type VaultItemRow = {
  id: string;
  vaultId: string;
  vaultName: string;
  vaultOwnerKind: VaultOwnerKind;
  vaultSource: VaultSource;
  vaultMode: VaultMode;
  type: VaultItemType;
  /** Provider-specific kind of item (0956); null for the plain type. */
  category: string | null;
  name: string;
  nameKey: string;
  websites: string[];
  /** Encrypted provider display hint; never a locally resolvable field value. */
  usernameHintEncrypted?: string | null;
  expiresAt: string | null;
  archivedAt: string | null;
  lastUsedAt: string | null;
  updatedAt: string;
  createdAt: string;
  createdBySubjectId: string | null;
  generation: number;
  primaryFieldId: string | null;
  passkeySignCount: number | null;
  passkeyLeasedUntil: string | null;
  /**
   * Passkeys a connected item holds (0986), without key material; null when it
   * holds none or for hosted items. Absent on rows from older servers.
   */
  providerPasskeys?: VaultProviderPasskeyRow[] | null;
  aliases: string[];
  fields: VaultFieldRow[];
};

/** One passkey a connected item holds, as mirrored (0986). */
export type VaultProviderPasskeyRow = {
  /** base64url without padding. */
  credentialId: string;
  rpId: string;
  userName: string | null;
};

export type VaultFieldCiphertext = {
  valueEncrypted: string | null;
  version: number | null;
  currentVersion: number | null;
  kind: VaultFieldKind;
  fieldId: string;
  fieldName: string;
  fileName: string | null;
  itemId: string;
  itemName: string;
  itemType: VaultItemType;
  vaultId: string;
  vaultName: string;
  vaultOwnerKind: VaultOwnerKind;
  source: VaultSource;
  providerConnectionId: string | null;
  providerVaultRef: string | null;
  /** The vault's value-cache epoch (0789). */
  providerCacheEpoch?: string;
  providerItemRef: string | null;
  providerFieldRef: string | null;
};

export type VaultFieldVersionRow = {
  version: number;
  current: boolean;
  createdAt: string;
  createdByKind: VaultVersionCreatedByKind;
  createdBySubjectId: string | null;
};

/** A parsed reference target as the lookup routine takes it. */
export type SecretReferenceLookup = {
  index: number;
  form: "path" | "id";
  segments?: string[];
  itemId?: string;
  field?: string | null;
  otp: boolean;
  previous: boolean;
};

export type SecretReferenceCandidateInterpretation =
  | "item"
  | "item_field"
  | "vault_item"
  | "vault_item_field"
  | "id";

export type SecretReferenceCandidate = {
  refIndex: number;
  interpretation: SecretReferenceCandidateInterpretation;
  tier: number;
  matchedBy: "name" | "alias" | "id";
  vaultId: string;
  vaultName: string;
  vaultOwnerKind: VaultOwnerKind;
  source: VaultSource;
  providerConnectionId: string | null;
  providerVaultRef: string | null;
  /** The vault's value-cache epoch (0789). */
  providerCacheEpoch?: string;
  itemId: string;
  itemName: string;
  itemType: VaultItemType;
  archived: boolean;
  providerItemRef: string | null;
  fieldId: string | null;
  fieldName: string | null;
  fieldKind: VaultFieldKind | null;
  fileName: string | null;
  providerFieldRef: string | null;
  currentVersion: number | null;
  version: number | null;
  valueEncrypted: string | null;
  /** Why no value: the named field, the TOTP field, the primary field, the previous version or the value is absent. */
  missing: "field" | "totp_field" | "primary_field" | "previous_version" | "value" | null;
};

export type SecretResolutionMeta = {
  kind: SecretPrincipal["kind"] | "subject";
  subjectId: string | null;
  humanExpected: boolean;
  humanValid: boolean;
  hasSecretsUse: boolean;
  agentAllowed: boolean;
  includeUser: boolean;
  includeShared: boolean;
  policyVaultIds: string[] | null;
  reachableVaultCount: number;
};

export type SessionSecretsViewRow = {
  policy: VaultPolicy;
  effectiveVaultIds: string[];
  narrowedBySessionId: string | null;
  taskVault: VaultRow | null;
  taskItems: VaultItemRow[];
  reachableVaults: Array<VaultRow & { selected: boolean; selectable: boolean }>;
};

export type VaultFieldWrite = {
  fieldId?: string;
  name: string;
  newName?: string;
  kind?: VaultFieldKind;
  valueEncrypted?: string;
  /** Plaintext size in bytes, checked against the text and file limits. */
  valueSize?: number;
  restoreVersion?: number;
  remove?: true;
  fileName?: string;
};

export type VaultItemWrite = {
  name?: string;
  type?: VaultItemType;
  /** A category token, or null to clear it (0956). */
  category?: string | null;
  websites?: string[];
  expiresAt?: string | null;
  primaryFieldName?: string;
  expectedGeneration?: number;
  createdByKind?: VaultVersionCreatedByKind;
  passkeySignCount?: number;
  /**
   * secret_save from an agent attempt (2060): a new item remembers the chat
   * that created it, which may later erase it for good, and that chat's own
   * updates keep it so. Ignored for every other caller.
   */
  chatOrigin?: "secret_save";
  fields?: VaultFieldWrite[];
};

// ---------------------------------------------------------------------------
// Vaults
// ---------------------------------------------------------------------------

export async function listVaultsForSubject(
  db: Database,
  context: VaultDbContext,
  input: { workspaceId: string },
): Promise<VaultRow[]> {
  return await inVaultContext(db, context, (scoped, principal) =>
    many<VaultRow>(
      scoped,
      sql`select value from list_vaults_for_subject(${input.workspaceId}::uuid, ${principal}::jsonb) value`,
    ),
  );
}

/**
 * Every organization vault, wherever it works (migration 1218), for the
 * people who manage organization vaults; the caller checks organization
 * administration (the owner or an admin).
 * Summaries only: a vault's items still need it to reach the workspace.
 */
export async function listOrganizationVaults(
  db: Database,
  context: VaultDbContext,
  input: { workspaceId: string },
): Promise<VaultRow[]> {
  return await inVaultContext(db, context, (scoped, principal) =>
    many<VaultRow>(
      scoped,
      sql`select value from opengeni_private.list_organization_vaults_v1(${input.workspaceId}::uuid, ${principal}::jsonb) value`,
    ),
  );
}

export async function getVault(
  db: Database,
  context: VaultDbContext,
  input: { vaultId: string },
): Promise<VaultRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultRow>(
      scoped,
      sql`select get_vault_for_subject(${input.vaultId}::uuid, ${principal}::jsonb) as value`,
    ),
  );
}

export async function createVault(
  db: Database,
  context: VaultDbContext,
  input: {
    name: string;
    description?: string | null;
    ownerKind: "user" | "workspace" | "organization";
    availability?: { allowedWorkspaceIds: string[] | null; allowPersonalWorkspaces: boolean };
    /** The caller administers the organization (the owner or an admin). */
    allowOrganization?: boolean;
  },
): Promise<VaultRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultRow>(
      scoped,
      sql`select create_vault(${json(input)}::jsonb, ${principal}::jsonb) as value`,
    ),
  );
}

export async function updateVault(
  db: Database,
  context: VaultDbContext,
  input: {
    vaultId: string;
    expectedGeneration: number;
    name?: string;
    description?: string | null;
    availability?: { allowedWorkspaceIds: string[] | null; allowPersonalWorkspaces: boolean };
    takesNewSecrets?: boolean;
    allowOrganization?: boolean;
  },
): Promise<VaultRow> {
  const { vaultId, expectedGeneration, ...changes } = input;
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultRow>(
      scoped,
      sql`select update_vault(${vaultId}::uuid, ${expectedGeneration}::bigint,
        ${JSON.stringify(changes)}::jsonb, ${principal}::jsonb) as value`,
    ),
  );
}

export async function deleteVault(
  db: Database,
  context: VaultDbContext,
  input: { vaultId: string; confirmName: string; allowOrganization?: boolean },
): Promise<void> {
  await inVaultContext(db, context, async (scoped, principal) => {
    await scoped.execute(
      sql`select delete_vault(${input.vaultId}::uuid, ${input.confirmName},
        ${input.allowOrganization === true}, ${principal}::jsonb)`,
    );
  });
}

export type DefaultVaultRow = VaultRow & {
  /** "user" only: the connected vault the person chose for new secrets, if any. */
  newSecretsVault?: {
    id: string;
    name: string;
    /** Whether its owner made it available in this workspace. */
    availableHere: boolean;
    reachable: boolean;
  } | null;
};

export async function ensureDefaultVault(
  db: Database,
  context: VaultDbContext,
  input: { workspaceId: string; ownerKind: "user" | "workspace" },
): Promise<DefaultVaultRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<DefaultVaultRow>(
      scoped,
      sql`select ensure_default_vault(${input.workspaceId}::uuid, ${input.ownerKind},
        ${principal}::jsonb) as value`,
    ),
  );
}

export async function ensureTaskVault(
  db: Database,
  context: VaultDbContext,
  input: { workspaceId: string; sessionId: string },
): Promise<VaultRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultRow>(
      scoped,
      sql`select ensure_task_vault(${input.workspaceId}::uuid, ${input.sessionId}::uuid,
        ${principal}::jsonb) as value`,
    ),
  );
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

export function vaultItemCursor(item: Pick<VaultItemRow, "nameKey" | "id">): string {
  return `${item.nameKey}|${item.id}`;
}

export async function listVaultItems(
  db: Database,
  context: VaultDbContext,
  input: {
    vaultId: string;
    q?: string;
    type?: VaultItemType;
    includeArchived?: boolean;
    cursor?: string;
    limit?: number;
  },
): Promise<{ items: VaultItemRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const rows = await inVaultContext(db, context, (scoped, principal) =>
    many<VaultItemRow>(
      scoped,
      sql`select value from list_vault_items(${input.vaultId}::uuid, ${input.q ?? null},
        ${input.type ?? null}, ${input.includeArchived === true}, ${input.cursor ?? null},
        ${limit}::integer, ${principal}::jsonb) value`,
    ),
  );
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit && items.length > 0 ? vaultItemCursor(items.at(-1)!) : null,
  };
}

export async function getVaultItem(
  db: Database,
  context: VaultDbContext,
  input: { itemId: string },
): Promise<VaultItemRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultItemRow>(
      scoped,
      sql`select get_vault_item(${input.itemId}::uuid, ${principal}::jsonb) as value`,
    ),
  );
}

/** `getVaultItem` for several items, in the order given and in one transaction.
 * An item that cannot be read fails the whole read, as it would alone. */
export async function getVaultItems(
  db: Database,
  context: VaultDbContext,
  input: { itemIds: readonly string[] },
): Promise<VaultItemRow[]> {
  if (input.itemIds.length === 0) return [];
  return await inVaultContext(db, context, (scoped, principal) =>
    many<VaultItemRow>(
      scoped,
      sql`select get_vault_item(item.id::uuid, ${principal}::jsonb) as value
        from jsonb_array_elements_text(${JSON.stringify(input.itemIds)}::jsonb)
          with ordinality as item(id, position)
        order by item.position`,
    ),
  );
}

/**
 * Create (`vaultId`), upsert by name (`vaultId` + `mode: "upsert"`) or update
 * (`itemId`) one hosted item in one transaction.
 */
export async function upsertVaultItem(
  db: Database,
  context: VaultDbContext,
  input: VaultItemWrite &
    ({ itemId: string } | { vaultId: string; mode?: "create" | "upsert" }) & {
      /** Also mark the written item use-only, in the same transaction (1563). */
      useOnly?: true;
    },
): Promise<VaultItemRow & { created: boolean }> {
  const { useOnly, ...write } = input;
  return await inVaultContext(db, context, async (scoped, principal) => {
    const row = await one<VaultItemRow & { created: boolean }>(
      scoped,
      sql`select upsert_vault_item(${JSON.stringify(write)}::jsonb, ${principal}::jsonb) as value`,
    );
    if (useOnly) await insertUseOnly(scoped, context, row.id);
    return row;
  });
}

export async function archiveVaultItem(
  db: Database,
  context: VaultDbContext,
  input: { itemId: string },
): Promise<
  VaultItemRow & {
    /** Only for an agent: its own chat created this item (2060). */
    createdInThisChat?: true;
  }
> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultItemRow & { createdInThisChat?: true }>(
      scoped,
      sql`select archive_vault_item(${input.itemId}::uuid, ${principal}::jsonb) as value`,
    ),
  );
}

export async function restoreVaultItem(
  db: Database,
  context: VaultDbContext,
  input: { itemId: string },
): Promise<VaultItemRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultItemRow>(
      scoped,
      sql`select restore_vault_item(${input.itemId}::uuid, ${principal}::jsonb) as value`,
    ),
  );
}

export async function deleteVaultItemPermanently(
  db: Database,
  context: VaultDbContext,
  input: { itemId: string },
): Promise<void> {
  await inVaultContext(db, context, async (scoped, principal) => {
    await scoped.execute(
      sql`select delete_vault_item_permanently(${input.itemId}::uuid, ${principal}::jsonb)`,
    );
  });
}

export async function moveVaultItem(
  db: Database,
  context: VaultDbContext,
  input: {
    itemId: string;
    targetVaultId: string;
    mode: "move" | "copy";
    newName?: string;
    /** Also mark the moved item or the copy use-only, in the same transaction (1563). */
    useOnly?: true;
  },
): Promise<VaultItemRow> {
  return await inVaultContext(db, context, async (scoped, principal) => {
    const row = await one<VaultItemRow>(
      scoped,
      sql`select move_vault_item(${input.itemId}::uuid, ${input.targetVaultId}::uuid, ${input.mode},
        ${input.newName ?? null}, ${principal}::jsonb) as value`,
    );
    if (input.useOnly) {
      await insertUseOnly(scoped, context, row.id);
    } else if (row.id !== input.itemId) {
      // A copy of a use-only item is use-only, decided in this transaction so
      // a mark set meanwhile can't be missed.
      const scope = contextScope(context);
      await scoped.execute(
        sql`insert into vault_item_use_only (account_id, item_id, set_by_subject_id)
          select ${scope.accountId}::uuid, ${row.id}::uuid, ${scope.subjectId}
          where exists (select 1 from vault_item_use_only
            where account_id = ${scope.accountId}::uuid and item_id = ${input.itemId}::uuid)
          on conflict do nothing`,
      );
    }
    return row;
  });
}

// ---------------------------------------------------------------------------
// Use-only items (1563)
// ---------------------------------------------------------------------------

/** Adds the mark; an existing mark is kept as it is. Marks are never removed. */
async function insertUseOnly(
  scoped: Database,
  context: VaultDbContext,
  itemId: string,
): Promise<void> {
  const scope = contextScope(context);
  await scoped.execute(
    sql`insert into vault_item_use_only (account_id, item_id, set_by_subject_id)
      values (${scope.accountId}::uuid, ${itemId}::uuid, ${scope.subjectId})
      on conflict do nothing`,
  );
}

/** Which of these items are use-only. */
export async function listVaultItemsUseOnly(
  db: Database,
  context: VaultDbContext,
  itemIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(itemIds)];
  if (ids.length === 0) return new Set();
  const scope = contextScope(context);
  const rows = await inVaultContext(db, context, (scoped) =>
    rawRows<{ item_id: string }>(
      scoped,
      sql`select item_id::text as item_id from vault_item_use_only
        where account_id = ${scope.accountId}::uuid
          and item_id = any(ARRAY[${sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}]::uuid[])`,
    ),
  );
  return new Set(rows.map((row) => row.item_id));
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

/**
 * One field value with its audit row in the same statement. Purposes:
 * `reveal` (human reveal, `vault.field.revealed`), `agent_read` (`secret_get`,
 * `vault.secret.read`) and `internal` (service-side copies; not audited).
 */
export async function readVaultFieldCiphertext(
  db: Database,
  context: VaultDbContext,
  input: {
    fieldId: string;
    version?: number;
    purpose: "reveal" | "agent_read" | "internal";
    metadata?: Record<string, unknown>;
  },
): Promise<VaultFieldCiphertext> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultFieldCiphertext>(
      scoped,
      sql`select read_vault_field_ciphertext(${input.fieldId}::uuid, ${input.version ?? null}::integer,
        ${input.purpose}, ${principal}::jsonb, ${json(input.metadata)}::jsonb) as value`,
    ),
  );
}

/** `readVaultFieldCiphertext` of the current version of several fields, in the
 * order given and in one transaction. A field that cannot be read fails them all. */
export async function readVaultFieldCiphertexts(
  db: Database,
  context: VaultDbContext,
  input: {
    fieldIds: readonly string[];
    purpose: "reveal" | "agent_read" | "internal";
    metadata?: Record<string, unknown>;
  },
): Promise<VaultFieldCiphertext[]> {
  if (input.fieldIds.length === 0) return [];
  return await inVaultContext(db, context, (scoped, principal) =>
    many<VaultFieldCiphertext>(
      scoped,
      sql`select read_vault_field_ciphertext(field.id::uuid, null, ${input.purpose},
          ${principal}::jsonb, ${json(input.metadata)}::jsonb) as value
        from jsonb_array_elements_text(${JSON.stringify(input.fieldIds)}::jsonb)
          with ordinality as field(id, position)
        order by field.position`,
    ),
  );
}

export async function listVaultFieldVersions(
  db: Database,
  context: VaultDbContext,
  input: { fieldId: string },
): Promise<VaultFieldVersionRow[]> {
  return await inVaultContext(db, context, (scoped, principal) =>
    many<VaultFieldVersionRow>(
      scoped,
      sql`select value from list_vault_field_versions(${input.fieldId}::uuid, ${principal}::jsonb) value`,
    ),
  );
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/** One roundtrip: principal facts plus every candidate for every reference. */
export async function resolveSecretReferenceCandidates(
  db: Database,
  context: VaultDbContext,
  input: { refs: SecretReferenceLookup[] },
): Promise<{ meta: SecretResolutionMeta; candidates: SecretReferenceCandidate[] }> {
  const principalJson =
    context.kind === "principal"
      ? JSON.stringify(context.principal)
      : JSON.stringify({
          kind: "human",
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          subjectId: context.subjectId,
          verifiedHuman: true,
          viaApiKey: false,
        });
  const rows = await inVaultContext(db, context, (scoped) =>
    many<Record<string, unknown>>(
      scoped,
      sql`select value from resolve_secret_reference_candidates(${principalJson}::jsonb,
        ${JSON.stringify(input.refs)}::jsonb) value`,
    ),
  );
  const [meta, ...candidates] = rows;
  if (!meta || meta.meta !== true) throw new Error("secret resolution returned no principal row");
  const { meta: _marker, ...facts } = meta;
  return {
    meta: facts as unknown as SecretResolutionMeta,
    candidates: candidates as unknown as SecretReferenceCandidate[],
  };
}

export async function recordVaultSecretUse(
  db: Database,
  context: VaultDbContext,
  input: {
    use: {
      surface: string;
      toolName: string;
      operationId?: string;
      sourceCallId?: string;
      destination?: string;
      /** The approvals (0952) this use relied on. */
      approvalIds?: string[];
      /** Who and what caused a non-person use (audit only). */
      onBehalfOf?: { subjectId?: string; sessionId?: string; turnId?: string };
    };
    items: Array<{
      itemId: string;
      vaultId: string;
      fieldId: string | null;
      fieldName: string | null;
      reference: string;
    }>;
  },
): Promise<void> {
  const principalJson = context.kind === "principal" ? JSON.stringify(context.principal) : null;
  await inVaultContext(db, context, async (scoped) => {
    await scoped.execute(
      sql`select record_vault_secret_use(${principalJson}::jsonb, ${JSON.stringify(input.use)}::jsonb,
        ${JSON.stringify(input.items)}::jsonb)`,
    );
  });
}

/**
 * A reference stored for later (a credential profile, a schedule) counts as a
 * use outside any one chat: every item it may name is no longer erasable by
 * the chat that created it (2060). `references` carry an item id or the
 * reference's names; matching by name may forget more than the reference
 * resolves to, which only ever turns an erase back into an archive.
 */
export async function forgetVaultItemChatOriginsForSavedReferences(
  db: Database,
  context: VaultDbContext,
  input: { references: Array<{ itemId?: string; names: string[] }> },
): Promise<void> {
  if (input.references.length === 0) return;
  const principalJson = context.kind === "principal" ? JSON.stringify(context.principal) : null;
  await inVaultContext(db, context, async (scoped) => {
    await scoped.execute(
      sql`select record_vault_secret_use(${principalJson}::jsonb,
        ${JSON.stringify({ surface: "reference_saved" })}::jsonb,
        ${JSON.stringify(input.references)}::jsonb)`,
    );
  });
}

/**
 * The secret references, each once, in what this workspace stored for later
 * since `since`: schedules (app syncs included) and their event triggers, and
 * credential profiles (the workspace's and every chat's). For secret_delete's
 * erase, which notes them again just before it erases, because a release
 * before 2060 (or one rolled back to) saves them without noting them. Reads
 * the workspace as the system does, private chats included: the references
 * are never shown to the caller, and noting them only ever turns an erase
 * back into an archive. Each is the reference text as stored in a JSON
 * string (an escaped one too, which is noted as well); callers parse them.
 * Bounded by `timeoutMs` (it then throws, and the erase archives instead):
 * the scan reads every row saved since `since`.
 */
export async function listSavedSecretReferencesSince(
  db: Database,
  input: { accountId: string; workspaceId: string; since: Date; timeoutMs?: number },
): Promise<string[]> {
  const since = input.since.toISOString();
  const timeoutMs = Math.max(1, Math.floor(input.timeoutMs ?? 5_000));
  return await withoutSessionRlsActor(
    async () =>
      await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (scoped) => {
          await scoped.execute(
            sql`select set_config('statement_timeout', ${`${timeoutMs}ms`}, true)`,
          );
          const rows = await rawRows<{ reference: string }>(
            scoped,
            sql`select distinct found.match[1] as reference from (
                select to_jsonb(task) as value from scheduled_tasks task
                where task.workspace_id = ${input.workspaceId}::uuid
                  and task.deleted_at is null and task.updated_at >= ${since}::timestamptz
                union all
                select pg_catalog.jsonb_build_array(event_trigger.arguments, event_trigger.conditions)
                from event_triggers event_trigger
                join scheduled_tasks task on task.id = event_trigger.task_id
                  and task.workspace_id = event_trigger.workspace_id and task.deleted_at is null
                where event_trigger.workspace_id = ${input.workspaceId}::uuid
                  and event_trigger.updated_at >= ${since}::timestamptz
                union all
                -- Two branches, so each of the table's partial indexes applies.
                select profile.entries from credential_profiles profile
                where profile.workspace_id = ${input.workspaceId}::uuid
                  and profile.session_id is null and profile.updated_at >= ${since}::timestamptz
                union all
                select profile.entries from credential_profiles profile
                where profile.workspace_id = ${input.workspaceId}::uuid
                  and profile.session_id is not null and profile.updated_at >= ${since}::timestamptz
              ) holder,
              lateral pg_catalog.jsonb_path_query(holder.value, 'strict $.**') node,
              lateral pg_catalog.regexp_matches(node #>> '{}',
                '(\\{\\{secret(?:file)?:[^{}]*\\}\\})', 'g') found(match)
              where pg_catalog.strpos(holder.value::text, '{{secret') > 0
                and pg_catalog.jsonb_typeof(node) = 'string'`,
          );
          return rows.map((row) => row.reference);
        },
      ),
  );
}

/** Each name's key as the vault compares names (vault_name_key: NFC, trimmed, lower case). */
export async function vaultNameKeys(
  db: Database,
  input: { accountId: string; workspaceId: string; names: string[] },
): Promise<Map<string, string>> {
  const names = [...new Set(input.names)];
  if (names.length === 0) return new Map();
  return await withoutSessionRlsActor(
    async () =>
      await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (scoped) => {
          const rows = await rawRows<{ name: string; key: string }>(
            scoped,
            sql`select name, vault_name_key(name) as key
              from pg_catalog.jsonb_array_elements_text(${JSON.stringify(names)}::jsonb) name`,
          );
          return new Map(rows.map((row) => [row.name, row.key]));
        },
      ),
  );
}

// ---------------------------------------------------------------------------
// Session policy
// ---------------------------------------------------------------------------

export async function setSessionVaultPolicy(
  db: Database,
  context: VaultDbContext,
  input: { sessionId: string; policy: VaultPolicy },
): Promise<SessionSecretsViewRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<SessionSecretsViewRow>(
      scoped,
      sql`select set_session_vault_policy(${input.sessionId}::uuid, ${JSON.stringify(input.policy)}::jsonb,
        ${principal}::jsonb) as value`,
    ),
  );
}

export async function getSessionSecretsView(
  db: Database,
  context: VaultDbContext,
  input: { sessionId: string },
): Promise<SessionSecretsViewRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<SessionSecretsViewRow>(
      scoped,
      sql`select session_secrets_view(${input.sessionId}::uuid, ${principal}::jsonb) as value`,
    ),
  );
}

// ---------------------------------------------------------------------------
// Passkeys
// ---------------------------------------------------------------------------

export async function updatePasskeySignCount(
  db: Database,
  context: VaultDbContext,
  input: { itemId: string; count: number },
): Promise<void> {
  await inVaultContext(db, context, async (scoped, principal) => {
    await scoped.execute(
      sql`select update_passkey_sign_count(${input.itemId}::uuid, ${input.count}::bigint, ${principal}::jsonb)`,
    );
  });
}

export async function leaseVaultPasskeys(
  db: Database,
  context: VaultDbContext,
  input: { holder: string; ttlSeconds: number },
): Promise<string[]> {
  const principalJson = context.kind === "principal" ? JSON.stringify(context.principal) : null;
  return await inVaultContext(db, context, (scoped) =>
    many<string>(
      scoped,
      sql`select value::text as value from lease_vault_passkeys(${principalJson}::jsonb, ${input.holder},
        ${input.ttlSeconds}::integer) value`,
    ),
  );
}

const LOAD_VAULT_PASSKEYS =
  "opengeni_private.load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer)";
const WITHHELD_RECHECK_MS = 60_000;
const passkeyLoadGrants = new WeakMap<Database, { granted: boolean; at: number }>();

/** False while the routine's runtime EXECUTE is withheld
 * (DEFERRED_RUNTIME_PRIVATE_ROUTINES) or it does not exist yet. A withheld
 * grant is asked about again after a minute, a given one once a call fails. */
async function vaultPasskeyLoadAvailable(db: Database): Promise<boolean> {
  const known = passkeyLoadGrants.get(db);
  if (known && (known.granted || Date.now() - known.at < WITHHELD_RECHECK_MS)) return known.granted;
  const [row] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(${LOAD_VAULT_PASSKEYS})::oid, 'EXECUTE') as granted`,
  );
  const granted = row?.granted === true;
  passkeyLoadGrants.set(db, { granted, at: Date.now() });
  return granted;
}

/** What a browser already holds: the load's fingerprint, and when it was read. */
export type VaultPasskeyLoadMark = { fingerprint: string; readAtMs: number };

export type VaultPasskeyLoad = VaultPasskeyLoadMark & {
  /** The person the attempt acts for. */
  subjectId: string | null;
  /** Whether secrets are on in the attempt's chat. */
  secretsEnabled: boolean;
  itemIds: string[];
  /** Null when the browser's set is still right. */
  items: Array<{
    item: VaultItemRow;
    /** Fields a person must approve each use of; "" is the whole item. */
    approvalFieldKeys: string[];
    providerItemRef: string | null;
    providerConnectionId: string | null;
    providerVaultRef: string | null;
    providerCacheEpoch: string;
  }> | null;
};

/**
 * Lease every passkey the principal may use and read what loading them takes,
 * in one statement, so the fingerprint always stands for the rows it came
 * with. The items are left out when the fingerprint is the one `held` names,
 * except when some live in a connected password manager and were read
 * `connectedMaxAgeMs` ago or longer. Null while the database does not offer it
 * to this role yet.
 */
export async function loadVaultPasskeys(
  db: Database,
  context: VaultDbContext,
  input: {
    holder: string;
    ttlSeconds: number;
    held: VaultPasskeyLoadMark | null;
    connectedMaxAgeMs: number;
  },
): Promise<VaultPasskeyLoad | null> {
  if (!(await vaultPasskeyLoadAvailable(db))) return null;
  try {
    return await inVaultContext(db, context, (scoped, principal) =>
      one<VaultPasskeyLoad>(
        scoped,
        sql`select opengeni_private.load_vault_passkeys_v1(${principal}::jsonb, ${input.holder},
        ${input.ttlSeconds}::integer, ${input.held?.fingerprint ?? null},
        ${input.held?.readAtMs ?? null}::bigint, ${input.connectedMaxAgeMs}::integer) as value`,
      ),
    );
  } catch (error) {
    // The vault's own refusals (also 42501) stand. Otherwise the grant may have
    // been withdrawn, or the routine dropped, since it was last seen.
    if (error instanceof VaultError) throw error;
    if (!["42501", "42883"].includes(nestedPostgresSqlState(error) ?? "")) throw error;
    passkeyLoadGrants.delete(db);
    if (await vaultPasskeyLoadAvailable(db)) throw error;
    return null;
  }
}

export async function releaseVaultPasskeyLeases(
  db: Database,
  context: VaultDbContext,
  input: { holder: string },
): Promise<void> {
  await inVaultContext(db, context, async (scoped, principal) => {
    await scoped.execute(
      sql`select release_vault_passkey_leases(${input.holder}, ${principal}::jsonb)`,
    );
  });
}

// ---------------------------------------------------------------------------
// Provider mirror
// ---------------------------------------------------------------------------

export type ProviderVaultItemMirror = {
  providerItemRef: string;
  usernameHintEncrypted?: string | null;
  providerVersion?: string | null;
  type: Exclude<VaultItemType, "passkey">;
  /** Provider-specific kind of item (0956); null or absent for the plain type. */
  category?: string | null;
  name: string;
  websites?: string[];
  primaryFieldRef?: string | null;
  /** Archived upstream by the connected account (0956); null or absent when active. */
  archivedAt?: string | null;
  /**
   * The item's passkeys without key material (0986). Absent keeps the mirrored
   * list (a provider that does not report passkeys); empty clears it.
   */
  passkeys?: Array<{ credentialId: string; rpId: string; userName?: string | null }>;
  fields: Array<{ providerFieldRef: string; name: string; kind: VaultFieldKind }>;
};

/**
 * Record a connected vault's sync state. `operations` and `freshness` are
 * optional (0789): absent keeps the stored value, null clears it. The optional
 * mirror and status settle atomically, comparing `expectedCacheEpoch` under
 * the vault lock; a mismatch raises provider_conflict with superseded=true.
 * Every applied settlement advances the epoch, even unchanged or failed checks.
 */
export async function setVaultSyncStatus(
  db: Database,
  context: VaultDbContext,
  input: {
    vaultId: string;
    status: VaultSyncStatus;
    errorCode?: string | null;
    errorMessage?: string | null;
    rateLimitedUntil?: string | null;
    /** The provider's effective operations for this vault. */
    operations?: VaultProviderOperations | null;
    /** The provider's own upstream freshness observation (never Opengeni's check time). */
    freshness?: StoredProviderFreshness | null;
    /** Reject a late refresh when another settlement advanced this epoch. */
    expectedCacheEpoch?: string;
    /** Complete inventory committed atomically with this successful status. */
    mirror?: { contentVersion: string | null; items: ProviderVaultItemMirror[] };
  },
): Promise<void> {
  const { vaultId, ...status } = input;
  await inVaultContext(db, context, async (scoped, principal) => {
    await scoped.execute(
      sql`select set_vault_sync_status(${vaultId}::uuid, ${JSON.stringify(status)}::jsonb, ${principal}::jsonb)`,
    );
  });
}

/**
 * After a write to a connected vault: advance the cache epoch of every vault on
 * its connection, whoever can see them, because one item may be in several. A
 * refresh that began before the write is superseded. Nothing else changes (2237).
 */
export async function advanceConnectionCacheEpochs(
  db: Database,
  context: VaultDbContext,
  vaultId: string,
): Promise<void> {
  await inVaultContext(db, context, async (scoped, principal) => {
    await scoped.execute(
      sql`select set_vault_sync_status(${vaultId}::uuid, ${JSON.stringify({ connectionChanged: true })}::jsonb, ${principal}::jsonb)`,
    );
  });
}

/**
 * Link a connected vault (W5, 0789). Every source but `host` needs an active
 * `api_key` connection in the caller's workspace whose provider identity
 * matches (`1password.com` with the 1Password service-account role, or
 * `vault:<source>` with the `external_vault_provider` role and
 * `metadata.vaultProvider.provider = source`, version 1, not pending
 * verification) and whose ownership matches `ownerKind`: a personal
 * connection backs only its owner's Only-me vaults. The mirror is filled by
 * the first sync.
 */
export async function linkProviderVault(
  db: Database,
  context: VaultDbContext,
  input: {
    ownerKind: "user" | "workspace" | "organization";
    name: string;
    description?: string | null;
    source: Exclude<VaultSource, "opengeni">;
    providerConnectionId?: string | null;
    providerVaultRef: string;
    mode: VaultMode;
    availability?: { allowedWorkspaceIds: string[] | null; allowPersonalWorkspaces: boolean };
    /** The caller administers the organization (the owner or an admin). */
    allowOrganization?: boolean;
  },
): Promise<VaultRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<VaultRow>(
      scoped,
      sql`select link_provider_vault(${json(input)}::jsonb, ${principal}::jsonb) as value`,
    ),
  );
}

/**
 * Exercise the exact link policy before an irreversible provider create. The
 * temporary link, personal authority and audit rows are all rolled back. This
 * is a preflight, not a reservation: a race after it must return the confirmed
 * upstream identity so the caller can link that vault instead of creating again.
 * No database transaction is held open across provider I/O.
 */
export async function preflightProviderVaultLink(
  db: Database,
  context: VaultDbContext,
  input: Omit<Parameters<typeof linkProviderVault>[2], "providerVaultRef">,
): Promise<void> {
  const passed = new Error("vault link preflight passed");
  try {
    await db.transaction(async (tx) => {
      await linkProviderVault(tx as unknown as Database, context, {
        ...input,
        providerVaultRef: `preflight:${crypto.randomUUID()}`,
      });
      throw passed;
    });
  } catch (error) {
    if (error !== passed) throw error;
  }
}

export type ProviderVaultSyncTargetRow = {
  vaultId: string;
  workspaceId: string;
  source: Exclude<VaultSource, "opengeni">;
  mode: VaultMode;
  providerConnectionId: string | null;
  providerVaultRef: string;
  providerContentVersion: string | null;
  rateLimitedUntil: string | null;
  /** The vault's value-cache epoch (0789). */
  providerCacheEpoch?: string;
};

/** The provider refs and mirror version of one reachable connected vault. */
export async function getProviderVaultSyncTarget(
  db: Database,
  context: VaultDbContext,
  vaultId: string,
): Promise<ProviderVaultSyncTargetRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<ProviderVaultSyncTargetRow>(
      scoped,
      sql`select provider_vault_sync_target(${vaultId}::uuid, ${principal}::jsonb) as value`,
    ),
  );
}

export type ProviderVaultItemRefRow = {
  itemId: string;
  providerItemRef: string;
  providerVersion: string | null;
  generation: number;
};

/** A mirrored item's provider refs, looked up by item id or by provider item ref. */
export async function getProviderVaultItemRef(
  db: Database,
  context: VaultDbContext,
  input: { vaultId: string; itemId?: string; providerItemRef?: string },
): Promise<ProviderVaultItemRefRow> {
  return await inVaultContext(db, context, (scoped, principal) =>
    one<ProviderVaultItemRefRow>(
      scoped,
      sql`select provider_vault_item_ref(${input.vaultId}::uuid, ${input.itemId ?? null}::uuid,
        ${input.providerItemRef ?? null}, ${principal}::jsonb) as value`,
    ),
  );
}

/** `getProviderVaultItemRef` for several mirrored items, in the order given and in
 * one transaction. An item whose vault refuses it fails the whole read. */
export async function getProviderVaultItemRefs(
  db: Database,
  context: VaultDbContext,
  input: { items: ReadonlyArray<{ vaultId: string; itemId: string }> },
): Promise<ProviderVaultItemRefRow[]> {
  if (input.items.length === 0) return [];
  const items = input.items.map(({ vaultId, itemId }) => ({ vaultId, itemId }));
  return await inVaultContext(db, context, (scoped, principal) =>
    many<ProviderVaultItemRefRow>(
      scoped,
      sql`select provider_vault_item_ref((item.value ->> 'vaultId')::uuid,
          (item.value ->> 'itemId')::uuid, null, ${principal}::jsonb) as value
        from jsonb_array_elements(${JSON.stringify(items)}::jsonb)
          with ordinality as item(value, position)
        order by item.position`,
    ),
  );
}

// ---------------------------------------------------------------------------
// Ask-card answers
// ---------------------------------------------------------------------------

export type SecretAnswerWrite = {
  questionId: string;
  saveTo?: "user" | "task" | "workspace";
  vaultId?: string;
  item: VaultItemWrite & { name: string };
};

/**
 * The connected vault a person chose for new secrets, for an answer to one
 * turn's secret question. `reachable`: that turn may read it.
 * `privateVaultId`: their Private vault, when the turn may read it.
 */
export type AnswerNewSecretsVault = {
  id: string;
  name: string;
  mode: VaultRow["mode"];
  syncStatus: VaultRow["syncStatus"];
  availableHere: boolean;
  reachable: boolean;
  privateVaultId: string | null;
};

/** Where this person's answer could be read by the turn that asked for it. */
export async function getHumanInputSecretDestinations(
  db: Database,
  context: Extract<VaultDbContext, { kind: "subject" }>,
  input: { sessionId: string; turnId: string },
): Promise<{ saveTargets: SecretSaveTo[]; newSecretsVault: AnswerNewSecretsVault | null }> {
  const principal = JSON.stringify({
    kind: "human",
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    humanInputTurnId: input.turnId,
  });
  const result = await inVaultContext(db, context, (scoped) =>
    one<{ secretSaveTargets?: SecretSaveTo[]; newSecretsVault?: AnswerNewSecretsVault | null }>(
      scoped,
      sql`select session_secrets_view(${input.sessionId}::uuid, ${principal}::jsonb) as value`,
    ),
  );
  return {
    saveTargets: result.secretSaveTargets ?? ["task"],
    newSecretsVault: result.newSecretsVault ?? null,
  };
}

export async function listHumanInputSecretSaveTargets(
  ...args: Parameters<typeof getHumanInputSecretDestinations>
): Promise<SecretSaveTo[]> {
  return (await getHumanInputSecretDestinations(...args)).saveTargets;
}

/**
 * Write secret ask-card answers inside the caller's transaction (the
 * human-input accept transaction). `tx` may already be a transaction; the
 * vault scope is applied in a savepoint and the parent scope restored.
 */
export async function applySecretAnswersInTransaction(
  tx: Database,
  context: VaultDbContext,
  input: { sessionId: string; turnId: string; answers: SecretAnswerWrite[] },
): Promise<Array<{ questionId: string; created: boolean; item: VaultItemRow }>> {
  return await inVaultContext(tx, context, (scoped, principal) =>
    one<Array<{ questionId: string; created: boolean; item: VaultItemRow }>>(
      scoped,
      sql`select apply_secret_answers(${input.sessionId}::uuid, ${input.turnId}::uuid,
        ${JSON.stringify(input.answers)}::jsonb, ${principal}::jsonb) as value`,
    ),
  );
}
