import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  generatePassword,
  isValidTotpInput,
  secretNameKey,
  VAULT_LIMITS,
  type VaultFieldInput,
  type VaultFieldKind,
  type VaultItemType,
  type VaultProviderOperations,
} from "@opengeni/contracts";
import {
  getProviderVaultItemRef,
  getVault,
  setVaultSyncStatus,
  VaultError,
  type Database,
  type VaultDbContext,
  type VaultFieldRow,
  type VaultItemRow,
  type VaultRow,
} from "@opengeni/db";
import {
  isVaultProviderError,
  providerOperations,
  readProviderItemInventory,
  type ProviderCallBudget,
  type ProviderWriteField,
  type VaultProvider,
  type VaultProviderContext,
  type VaultProviderRegistry,
} from "@opengeni/vaults";
import { matchFieldChanges } from "./field-changes";
import {
  intersectProviderOperations,
  providerOperationsForMode,
  storedProviderOperations,
  withoutProviderWrites,
} from "./mapping";
import { vaultErrorCodeForProvider } from "./provider-registry";
import {
  mirroredPrimaryFieldId,
  storableProviderRef,
  storableVersion,
  syncLinkedProviderVault,
  type ProviderVaultSyncResult,
} from "./provider-sync";
import { prepareTypedFields, standardFieldKind } from "./typed-fields";

/**
 * Edits of items in a read-write connected vault (OP-3, external vaults §10):
 * the change is written to the provider (with the mirrored version as the
 * expected version), then the metadata mirror is refreshed. Values never
 * touch Opengeni storage.
 *
 * Every write is checked against the vault's effective operations first (the
 * provider's current capabilities, narrowed by what it last reported for the
 * vault and by the link mode), before any reference is resolved or value
 * generated. A provider mutation is never retried: when its outcome is
 * unknown the caller is told to check the vault, and a write that succeeded
 * but could not be listed yet is reported as saved, never as a failure that
 * invites saving it again.
 */

/** One field change; the REST `VaultFieldInput` and the agent `secret_save` field both fit. */
export interface ProviderFieldChange {
  fieldId?: string | undefined;
  name: string;
  kind?: VaultFieldKind | undefined;
  value?: string | undefined;
  generate?: VaultFieldInput["generate"] | undefined;
  generateKey?: VaultFieldInput["generateKey"] | undefined;
  fromReference?: string | undefined;
  fileBase64?: string | undefined;
  fileName?: string | undefined;
  restoreVersion?: number | undefined;
  remove?: true | undefined;
}

export interface ProviderItemChange {
  name?: string | undefined;
  type?: VaultItemType | undefined;
  /** A category token; null clears it, undefined keeps the item's own. */
  category?: string | null | undefined;
  websites?: string[] | undefined;
  fields?: readonly ProviderFieldChange[] | undefined;
}

export interface ProviderWriteDeps {
  db: Database;
  encryptionKey?: Uint8Array | null;
  context: VaultDbContext;
  providers: VaultProviderRegistry;
  /** Resolves `fromReference` field inputs (audited as a use by the caller). */
  resolveReference: (raw: string) => Promise<string>;
  budget?: ProviderCallBudget;
}

/**
 * An operation a connected vault may not allow, reported in the refusal's
 * `details.operation`: `vault_operation_unsupported` when the vault takes
 * other writes, `vault_read_only` when it takes none.
 */
export type ProviderWriteOperation =
  | "createItem"
  | "updateItem"
  | "removeField"
  | "createTotp"
  | "updateTotp"
  | "archiveItem"
  | "deleteItem"
  | "restoreItem"
  | "writeFiles"
  | "restoreFieldHistory";

/** The result of a provider write once the mirror was refreshed. */
export type ProviderWriteOutcome =
  | { status: "listed"; itemId: string }
  | {
      /**
       * The provider confirmed the write, but the refreshed mirror does not
       * show it yet (for example the refresh was rate limited). It must not be
       * saved again; it appears after the next successful sync.
       */
      status: "saved_not_listed";
      vaultId: string;
      sync: ProviderVaultSyncResult["status"] | "error";
    };

const TEXT_FIELD_NAMES = ["username", "user", "email", "login", "account"];

function defaultKind(type: VaultItemType, name: string): VaultFieldKind {
  return (
    standardFieldKind(type, name) ??
    (TEXT_FIELD_NAMES.includes(secretNameKey(name)) ? "text" : "concealed")
  );
}

/** A connected vault the caller may change items in. */
export function assertProviderVaultWritable(vault: VaultRow): void {
  if (vault.source === "opengeni") {
    throw new VaultError("vault_permission_denied", "not a connected vault");
  }
  if (vault.mode !== "read_write") {
    throw new VaultError("vault_read_only", "vault is read-only", { vaultId: vault.id });
  }
  if (vault.ownerKind === "user" && !vault.ownedByCaller) {
    throw new VaultError("vault_not_found", "vault not found", { vaultId: vault.id });
  }
}

const NO_PROVIDER_OPERATIONS: VaultProviderOperations = withoutProviderWrites({
  createItemTypes: [],
  updateItem: false,
  removeField: false,
  archiveItem: false,
  archiveKind: "none",
  deleteItem: false,
  restoreItem: false,
  readFiles: false,
  writeFiles: false,
  createTotp: false,
  updateTotp: false,
  createVault: false,
  restoreFieldHistory: false,
});

/**
 * What a connected vault allows now: the provider's current capabilities,
 * narrowed by the operations it last reported for this vault (a read-only
 * share, for example) and by the link mode. Permanent deletion is never
 * allowed.
 */
export function effectiveProviderOperations(
  vault: VaultRow,
  provider: Pick<VaultProvider, "capabilities"> | null,
): VaultProviderOperations {
  if (vault.source === "opengeni") return NO_PROVIDER_OPERATIONS;
  const stored = storedProviderOperations(vault);
  const live = provider ? providerOperations(provider.capabilities()) : null;
  const operations = live && stored ? intersectProviderOperations(live, stored) : (stored ?? live);
  return operations ? providerOperationsForMode(operations, vault.mode) : NO_PROVIDER_OPERATIONS;
}

/** True when the vault takes at least one kind of write. */
function allowsAnyWrite(operations: VaultProviderOperations): boolean {
  return (
    operations.createItemTypes.length > 0 ||
    operations.updateItem ||
    operations.removeField ||
    operations.archiveItem
  );
}

/**
 * Refuses one operation. A vault that takes no writes at all is read-only;
 * a writable vault that cannot do this one thing reports
 * `vault_operation_unsupported`, so callers do not mistake it for read-only.
 */
function refuse(
  vault: VaultRow,
  operations: VaultProviderOperations | null,
  operation: ProviderWriteOperation,
  message: string,
  details: Record<string, unknown> = {},
): never {
  const code =
    operations === null || allowsAnyWrite(operations)
      ? "vault_operation_unsupported"
      : "vault_read_only";
  throw new VaultError(code, message, { vaultId: vault.id, operation, ...details });
}

/**
 * Refuses the parts of an item only an Opengeni vault stores, before anything
 * is written: an expiry date, and a primary field other than the one the
 * mirror picks. Values the item already has pass, so sending them back works.
 */
export function refuseHostedOnlyChanges(
  vault: VaultRow,
  change: Pick<ProviderItemChange, "type" | "fields"> & {
    expiresAt?: string | null | undefined;
    primaryFieldName?: string | undefined;
  },
  existing: {
    type: VaultItemType;
    expiresAt: string | null;
    fields: readonly VaultFieldRow[];
    primaryFieldId: string | null;
  } | null,
): void {
  if (
    change.expiresAt &&
    (!existing?.expiresAt || Date.parse(change.expiresAt) !== Date.parse(existing.expiresAt))
  ) {
    throw new VaultError(
      "vault_operation_unsupported",
      `${vault.name} is a connected password manager, which has no place for an expiry date. Nothing was saved: leave the date out, or save the secret in an Opengeni vault instead.`,
      { operation: "expiresAt", vaultId: vault.id },
    );
  }
  if (change.primaryFieldName === undefined) return;
  const type = change.type ?? existing?.type ?? "login";
  const fields = new Map(
    (existing?.fields ?? []).map(({ id, name, kind }) => [id, { name, kind }]),
  );
  matchFieldChanges(change.fields ?? [], existing?.fields ?? []).forEach(
    ({ input, current }, index) => {
      const key = current?.id ?? `new:${index}`;
      if (input.remove) fields.delete(key);
      else {
        const kind = input.kind ?? fields.get(key)?.kind ?? defaultKind(type, input.name);
        fields.set(key, { name: input.name, kind });
      }
    },
  );
  const item = {
    type,
    fields: [...fields].map(([externalFieldId, field]) => ({ externalFieldId, ...field })),
  };
  const previous = existing?.primaryFieldId ?? null;
  const primary = mirroredPrimaryFieldId(item, previous);
  const name = primary === null ? undefined : fields.get(primary)?.name;
  const names = [name];
  // Some providers list a renamed field as a new one, which then isn't the primary's successor.
  const before = existing?.fields.find(({ id }) => id === previous)?.name;
  if (previous !== null && before !== undefined && fields.get(previous)?.name !== before) {
    const renewed = mirroredPrimaryFieldId(item, null);
    if (renewed !== null) names.push(fields.get(renewed)?.name);
  }
  const asked = secretNameKey(change.primaryFieldName);
  if (!names.some((possible) => possible !== undefined && secretNameKey(possible) === asked)) {
    throw new VaultError(
      "vault_operation_unsupported",
      `${vault.name} is a connected password manager, so the item's primary field can't be chosen${name === undefined ? "" : `: it is ${name}`}. Nothing was saved: leave the primary field out, and name the field in the reference instead.`,
      { operation: "primaryFieldName", vaultId: vault.id },
    );
  }
}

/**
 * Says so when a saved item ended up with another primary field than the one
 * asked for, which only the provider's own listing can settle in some saves.
 */
export function assertPrimaryFieldKept(
  vault: VaultRow,
  item: Pick<VaultItemRow, "id" | "name" | "primaryFieldId" | "fields">,
  primaryFieldName: string | undefined,
): void {
  if (primaryFieldName === undefined) return;
  const asked = item.fields.find(
    ({ name }) => secretNameKey(name) === secretNameKey(primaryFieldName),
  );
  // A field the provider lists under a name of its own can't be compared.
  if (!asked || asked.id === item.primaryFieldId) return;
  const primary = item.fields.find(({ id }) => id === item.primaryFieldId);
  throw new VaultError(
    "provider_outcome_unknown",
    `Saved ${item.name} in ${vault.name}, but its primary field is ${primary?.name ?? "not set"}, not ${asked.name}: a connected password manager has no place for that choice. Do not save it again; name the field in the reference instead.`,
    { saved: true, operation: "primaryFieldName", vaultId: vault.id, itemId: item.id },
  );
}

/** Refuses a provider operation Opengeni never performs, with the reason. */
export function refuseProviderOperation(
  vault: VaultRow,
  operation: Extract<ProviderWriteOperation, "deleteItem" | "restoreItem" | "restoreFieldHistory">,
): never {
  const messages = {
    deleteItem: `Items in ${vault.name} are never permanently deleted from here. Archive the item, or delete it in the provider itself.`,
    restoreItem: `Items archived in ${vault.name} are restored in the provider itself; the restored item appears after the next sync.`,
    restoreFieldHistory: `${vault.name} keeps field history in the provider; restore an earlier value there.`,
  } as const;
  return refuse(vault, null, operation, messages[operation]);
}

type PlannedField = {
  input: ProviderFieldChange;
  base: ProviderWriteField;
  kind: VaultFieldKind;
  current: VaultFieldRow | undefined;
};

/** Checks every field change against the vault's operations, before any value exists. */
function planFieldWrites(
  vault: VaultRow,
  operations: VaultProviderOperations,
  creating: boolean,
  type: VaultItemType,
  fields: readonly ProviderFieldChange[],
  existing: readonly VaultFieldRow[],
): PlannedField[] {
  const matches = matchFieldChanges(fields, existing);
  const removed = new Set(matches.map(({ input, current }) => (input.remove ? current?.id : null)));
  const planned = matches.map(({ input, current: matched }): PlannedField => {
    const named = existing.find((field) => secretNameKey(field.name) === secretNameKey(input.name));
    const byId = !creating && input.fieldId !== undefined;
    const current = byId && matched?.id !== input.fieldId ? undefined : matched;
    // An id names the field to change; its name never picks another one.
    if (byId && !current) {
      throw new VaultError(
        "vault_field_not_found",
        `${input.name} is no longer a field of this item; reload and retry`,
        { field: input.name, fieldId: input.fieldId, vaultId: vault.id },
      );
    }
    if (byId && named && named !== current) {
      throw new VaultError(
        "vault_name_conflict",
        `Another field of this item is named ${named.name}; reload and retry, or use another name`,
        { field: input.name, fieldId: input.fieldId, vaultId: vault.id },
      );
    }
    // The mirror keeps a field's name through a rename that changes only its
    // number, or that a provider does not make, so the old name could go on
    // reading the renamed field.
    if (!creating && !matched && named && !removed.has(named.id)) {
      throw new VaultError(
        "vault_name_conflict",
        `${named.name} is renamed in the same save; save the rename first, then add the new field`,
        { field: input.name, vaultId: vault.id },
      );
    }
    // A new field under a name this save frees keeps the kind that name had.
    const freedKind = !creating && named && named.kind !== "file" ? named.kind : undefined;
    const kind: VaultFieldKind =
      input.kind ?? current?.kind ?? freedKind ?? defaultKind(type, input.name);
    const base: ProviderWriteField = {
      ...(current?.providerFieldRef ? { externalFieldId: current.providerFieldRef } : {}),
      // A removal names the field as the mirror does, whatever the caller sent.
      name: input.remove && current ? current.name : input.name,
      ...(byId && current && !input.remove && input.name.trim() !== current.name
        ? { renamed: true as const }
        : {}),
      kind,
    };
    if (input.restoreVersion !== undefined) {
      return refuseProviderOperation(vault, "restoreFieldHistory");
    }
    if (input.fileBase64 !== undefined || kind === "file" || current?.kind === "file") {
      if (!operations.writeFiles) {
        refuse(vault, operations, "writeFiles", `${vault.name} cannot store files here`, {
          field: input.name,
        });
      }
      if (input.remove) {
        if (!operations.removeField) {
          refuse(
            vault,
            operations,
            "removeField",
            `${vault.name} does not allow removing fields here`,
            {
              field: input.name,
            },
          );
        }
        return { input, base: { ...base, kind: "file" }, kind: "file", current };
      }
      if (input.fileBase64 === undefined || (input.kind !== undefined && input.kind !== "file")) {
        throw new VaultError(
          "invalid_secret_name",
          `${input.name} is a file field in ${vault.name}; send its content as fileBase64 to change it`,
          { field: input.name, vaultId: vault.id },
        );
      }
      return { input, base: { ...base, kind: "file" }, kind: "file", current };
    }
    const totp = kind === "totp" || current?.kind === "totp";
    if (input.remove) {
      if (!operations.removeField) {
        refuse(
          vault,
          operations,
          "removeField",
          `${vault.name} does not allow removing fields here`,
          {
            field: input.name,
          },
        );
      }
      if (totp && !operations.updateTotp) {
        refuse(
          vault,
          operations,
          "updateTotp",
          `${vault.name} does not allow changing one-time passwords`,
          { field: input.name },
        );
      }
      return { input, base, kind, current };
    }
    if (totp) {
      const allowed = creating ? operations.createTotp : operations.updateTotp;
      if (!allowed) {
        refuse(
          vault,
          operations,
          creating ? "createTotp" : "updateTotp",
          `${vault.name} does not allow ${creating ? "saving" : "changing"} one-time passwords`,
          { field: input.name },
        );
      }
    }
    return { input, base, kind, current };
  });
  return lastChanges(planned);
}

/**
 * One change per existing field: the last one, as an Opengeni vault keeps it.
 * A kind given by an earlier change of the field still holds.
 */
function lastChanges(planned: readonly PlannedField[]): PlannedField[] {
  return planned.flatMap((change, index) => {
    const id = change.current?.id;
    if (id === undefined) return [change];
    if (planned.slice(index + 1).some((later) => later.current?.id === id)) return [];
    if (change.input.remove || change.input.kind !== undefined || change.kind === "file") {
      return [change];
    }
    const kind = planned
      .slice(0, index)
      .filter(
        ({ current, input }) =>
          current?.id === id && !input.remove && input.kind !== undefined && input.kind !== "file",
      )
      .at(-1)?.input.kind;
    return [kind === undefined ? change : { ...change, kind, base: { ...change.base, kind } }];
  });
}

/** Decodes a file field's content, within the file size limit. */
function fileContent(input: ProviderFieldChange, current: VaultFieldRow | undefined) {
  const bytes = new Uint8Array(Buffer.from(input.fileBase64 ?? "", "base64"));
  const limit = VAULT_LIMITS.fileValueMaxBytes;
  if (bytes.byteLength > limit) {
    throw new VaultError("secret_value_too_large", `${input.name} is larger than ${limit} bytes`, {
      field: input.name,
      limit,
    });
  }
  const name = input.fileName ?? current?.fileName ?? input.name;
  return { name, bytes };
}

async function providerFieldValues(
  planned: readonly PlannedField[],
  resolveReference: (raw: string) => Promise<string>,
  generated: string[],
): Promise<ProviderWriteField[]> {
  const writes: ProviderWriteField[] = [];
  for (const { input, base, kind, current } of planned) {
    if (input.remove) {
      writes.push({ ...base, remove: true });
      continue;
    }
    if (kind === "file") {
      writes.push({ ...base, file: fileContent(input, current) });
      continue;
    }
    let value: string;
    if (input.generate !== undefined) {
      value = generatePassword(input.generate);
      generated.push(input.name);
    } else if (input.fromReference !== undefined)
      value = await resolveReference(input.fromReference);
    else value = input.value ?? "";
    if (kind === "totp") {
      if (!isValidTotpInput(value)) {
        throw new VaultError(
          "invalid_secret_name",
          `${input.name} is not a valid two-factor setup key or otpauth:// link`,
          { field: input.name },
        );
      }
      value = value.trim();
    }
    writes.push({ ...base, value });
  }
  return writes;
}

function providerFailure(error: unknown): never {
  if (isVaultProviderError(error)) {
    throw new VaultError(vaultErrorCodeForProvider(error.code, "write"), error.message, {
      ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
    });
  }
  throw error;
}

/**
 * A provider mutation that failed. Only a provider's own definitive answer is
 * a failure; anything else (a timeout, a dropped connection, an adapter
 * defect, or a provider that says so) leaves the outcome unknown, and the
 * mutation is not retried. It may have been applied, so the vault is read again
 * before the caller hears that.
 */
async function mutationFailure(
  deps: ProviderWriteDeps,
  vault: VaultRow,
  error: unknown,
  what: string,
): Promise<never> {
  if (isVaultProviderError(error) && error.code !== "provider_outcome_unknown") {
    return providerFailure(error);
  }
  await refreshAfterWrite(deps, vault);
  throw new VaultError(
    "provider_outcome_unknown",
    `${vault.name} did not confirm ${what}. It may have been applied: check the vault before trying again.`,
    { vaultId: vault.id },
  );
}

async function providerFor(deps: ProviderWriteDeps, vault: VaultRow): Promise<VaultProvider> {
  try {
    return await deps.providers.forVault({
      source: vault.source,
      providerConnectionId: vault.providerConnectionId,
    });
  } catch (error) {
    return providerFailure(error);
  }
}

function mutationContext(deps: ProviderWriteDeps, vault: VaultRow): VaultProviderContext {
  return {
    connectionId: vault.providerConnectionId,
    budget: deps.budget ?? { take() {} },
    cacheEpoch: vault.providerCacheEpoch ?? null,
    // Read-before-write must see the provider's current item, never a cached copy.
    forceRefresh: true,
    idempotencyKey: randomUUID(),
  };
}

/**
 * Refresh after a write that was or may have been applied; never turns a
 * confirmed write into a failure. Every settled refresh advances the vault's
 * cache epoch, so no process uses a value it read before the write. A vault
 * under a rate limit isn't refreshed, so its epoch is advanced on its own.
 */
async function refreshAfterWrite(
  deps: ProviderWriteDeps,
  vault: VaultRow,
): Promise<ProviderVaultSyncResult["status"] | "error"> {
  try {
    const result = await syncLinkedProviderVault({
      db: deps.db,
      encryptionKey: deps.encryptionKey ?? null,
      context: deps.context,
      vaultId: vault.id,
      providers: deps.providers,
      force: true,
      ...(deps.budget ? { budget: deps.budget } : {}),
    });
    if (result.status === "skipped_rate_limited") await advanceCacheEpoch(deps, vault);
    return result.status;
  } catch {
    return "error";
  }
}

/** Records the vault's status as it stands; if another refresh settled meanwhile, that one advanced it. */
async function advanceCacheEpoch(deps: ProviderWriteDeps, vault: VaultRow): Promise<void> {
  const current = await getVault(deps.db, deps.context, { vaultId: vault.id });
  await setVaultSyncStatus(deps.db, deps.context, {
    vaultId: vault.id,
    status: current.syncStatus,
    errorCode: current.syncErrorCode,
    errorMessage: current.syncErrorMessage,
    rateLimitedUntil: current.rateLimitedUntil,
    ...(current.providerCacheEpoch ? { expectedCacheEpoch: current.providerCacheEpoch } : {}),
  });
}

async function refreshAndFind(
  deps: ProviderWriteDeps,
  vault: VaultRow,
  providerItemRef: string,
): Promise<ProviderWriteOutcome> {
  const sync = await refreshAfterWrite(deps, vault);
  try {
    const ref = await getProviderVaultItemRef(deps.db, deps.context, {
      vaultId: vault.id,
      providerItemRef,
    });
    return { status: "listed", itemId: ref.itemId };
  } catch (error) {
    if (error instanceof VaultError && error.code === "vault_item_not_found") {
      return { status: "saved_not_listed", vaultId: vault.id, sync };
    }
    throw error;
  }
}

/**
 * Create (existing = null) or update an item in a connected read-write vault
 * and report whether the refreshed mirror lists it.
 */
export async function writeProviderVaultItemOutcome(
  deps: ProviderWriteDeps,
  input: {
    vault: VaultRow;
    existing: {
      itemId: string;
      name: string;
      type: VaultItemType;
      category?: string | null | undefined;
      websites: string[];
      fields: VaultFieldRow[];
      expectedGeneration?: number | undefined;
    } | null;
    change: ProviderItemChange;
    /** Receives the names of fields whose values were generated. */
    generated?: string[];
  },
): Promise<ProviderWriteOutcome> {
  const { vault, existing, change } = input;
  assertProviderVaultWritable(vault);
  const type = change.type ?? existing?.type ?? "login";
  if (type === "passkey") {
    throw new VaultError("vault_permission_denied", "passkeys live only in workspace vaults");
  }
  const provider = await providerFor(deps, vault);
  const operations = effectiveProviderOperations(vault, provider);
  if (existing) {
    if (!operations.updateItem) {
      refuse(vault, operations, "updateItem", `${vault.name} does not allow changing items here`);
    }
  } else if (!operations.createItemTypes.includes(type)) {
    refuse(
      vault,
      operations,
      "createItem",
      operations.createItemTypes.length === 0
        ? `${vault.name} does not allow creating items here`
        : `${vault.name} cannot hold ${type} items; it accepts ${operations.createItemTypes.join(", ")}`,
      { itemType: type, allowedItemTypes: operations.createItemTypes },
    );
  }
  let externalItemId: string | undefined;
  let expectedVersion: string | null | undefined;
  if (existing) {
    const ref = await getProviderVaultItemRef(deps.db, deps.context, {
      vaultId: vault.id,
      itemId: existing.itemId,
    });
    if (
      existing.expectedGeneration !== undefined &&
      existing.expectedGeneration !== ref.generation
    ) {
      throw new VaultError("vault_generation_conflict", "the item changed; reload and retry", {
        itemId: existing.itemId,
        generation: ref.generation,
      });
    }
    externalItemId = ref.providerItemRef;
    expectedVersion = ref.providerVersion;
  }
  const planned = planFieldWrites(
    vault,
    operations,
    existing === null,
    type,
    await prepareTypedFields(
      type,
      change.fields ?? [],
      deps.resolveReference,
      input.generated ?? [],
    ),
    existing?.fields ?? [],
  );
  const fields = await providerFieldValues(planned, deps.resolveReference, input.generated ?? []);
  const name = change.name ?? existing?.name ?? "";
  const category = change.category !== undefined ? change.category : (existing?.category ?? null);
  const websites = change.websites ?? existing?.websites ?? [];
  const unchanged = existing && {
    ...(name === existing.name ? { name: true as const } : {}),
    ...(isDeepStrictEqual(websites, existing.websites) ? { websites: true as const } : {}),
  };
  let written;
  try {
    written = await provider.writeItem(mutationContext(deps, vault), vault.providerVaultRef ?? "", {
      ...(externalItemId ? { externalItemId, expectedVersion: expectedVersion ?? null } : {}),
      name,
      type,
      ...(category ? { category } : {}),
      websites,
      ...(unchanged ? { unchanged } : {}),
      fields,
    });
  } catch (error) {
    return await mutationFailure(
      deps,
      vault,
      error,
      existing ? `the change to ${name}` : `saving ${name}`,
    );
  }
  return await refreshAndFind(deps, vault, storableProviderRef(written.externalItemId));
}

/** Thrown when a confirmed provider write is not listed yet: it must not be saved again. */
export function savedNotListedError(
  vault: VaultRow,
  itemName: string,
  outcome: Extract<ProviderWriteOutcome, { status: "saved_not_listed" }>,
): VaultError {
  return new VaultError(
    "provider_inventory_incomplete",
    `Saved ${itemName} in ${vault.name}, but it could not be listed yet. Do not save it again: it appears after the next successful sync.`,
    { saved: true, vaultId: outcome.vaultId, itemName, sync: outcome.sync },
  );
}

/**
 * Create (existing = null) or update an item in a connected read-write vault;
 * returns its item id. A confirmed write that is not listed yet throws
 * `provider_inventory_incomplete` with `details.saved = true`.
 */
export async function writeProviderVaultItem(
  deps: ProviderWriteDeps,
  input: Parameters<typeof writeProviderVaultItemOutcome>[1],
): Promise<string> {
  const outcome = await writeProviderVaultItemOutcome(deps, input);
  if (outcome.status === "listed") return outcome.itemId;
  throw savedNotListedError(
    input.vault,
    input.change.name ?? input.existing?.name ?? "the item",
    outcome,
  );
}

/** Whether an item can leave this vault recoverably (moves need it before anything is written). */
export function providerArchiveKind(
  vault: VaultRow,
  provider: Pick<VaultProvider, "capabilities"> | null,
): "archive" | "trash" | null {
  const operations = effectiveProviderOperations(vault, provider);
  if (!operations.archiveItem) return null;
  return operations.archiveKind === "archive" || operations.archiveKind === "trash"
    ? operations.archiveKind
    : null;
}

/**
 * Refuses, before any value is read or written, an item a connected vault
 * cannot receive as a new item (its type, a one-time password, or a file).
 */
export async function assertProviderVaultAccepts(
  deps: ProviderWriteDeps,
  vault: VaultRow,
  item: { type: VaultItemType; fields: ReadonlyArray<{ kind: VaultFieldKind }> },
): Promise<void> {
  assertProviderVaultWritable(vault);
  if (item.type === "passkey") {
    throw new VaultError("vault_permission_denied", "passkeys live only in workspace vaults");
  }
  const operations = effectiveProviderOperations(vault, await providerFor(deps, vault));
  if (!operations.createItemTypes.includes(item.type)) {
    refuse(
      vault,
      operations,
      "createItem",
      operations.createItemTypes.length === 0
        ? `${vault.name} does not allow creating items here`
        : `${vault.name} cannot hold ${item.type} items; it accepts ${operations.createItemTypes.join(", ")}`,
      { itemType: item.type, allowedItemTypes: operations.createItemTypes },
    );
  }
  if (item.fields.some((field) => field.kind === "file") && !operations.writeFiles) {
    refuse(
      vault,
      operations,
      "writeFiles",
      `${vault.name} cannot store files here; copy the item into a workspace vault instead`,
    );
  }
  if (item.fields.some((field) => field.kind === "totp") && !operations.createTotp) {
    refuse(
      vault,
      operations,
      "createTotp",
      `${vault.name} does not allow saving one-time passwords`,
    );
  }
}

/**
 * Refuses a move out of a connected vault that cannot archive the original
 * recoverably (copy instead); returns where the original will go.
 */
export async function assertProviderVaultReleases(
  deps: ProviderWriteDeps,
  vault: VaultRow,
): Promise<"archive" | "trash"> {
  assertProviderVaultWritable(vault);
  const provider = await providerFor(deps, vault);
  const archiveKind = providerArchiveKind(vault, provider);
  if (archiveKind === null) {
    refuse(
      vault,
      effectiveProviderOperations(vault, provider),
      "archiveItem",
      `${vault.name} cannot archive the original recoverably, so the item cannot be moved out of it; copy it instead`,
    );
  }
  return archiveKind;
}

/** What a fresh provider listing says about one mirrored item. */
export type ProviderItemObservation =
  | { listed: true; version: string | null }
  | { listed: false; consistent: boolean };

/**
 * The provider's current version of one item, from a fresh listing of its
 * vault (provider caches bypassed). `version` is null when the provider does
 * not version items. A provider failure is thrown as a `VaultError`.
 *
 * The provider contract has no conditional (compare-and-archive) operation,
 * so this only narrows the window between reading an item and archiving it;
 * it cannot close it.
 */
export async function observeProviderItemVersion(
  deps: ProviderWriteDeps,
  input: { vault: VaultRow; providerItemRef: string },
): Promise<ProviderItemObservation> {
  const { vault } = input;
  const provider = await providerFor(deps, vault);
  try {
    const inventory = await readProviderItemInventory(
      provider,
      {
        connectionId: vault.providerConnectionId,
        budget: deps.budget ?? { take() {} },
        cacheEpoch: vault.providerCacheEpoch ?? null,
        forceRefresh: true,
      },
      vault.providerVaultRef ?? "",
    );
    const item = inventory.items.find(
      (meta) => storableProviderRef(meta.externalItemId) === input.providerItemRef,
    );
    // An item the connected account archived is not one a move may copy from.
    if (!item || item.archivedAt) return { listed: false, consistent: inventory.consistent };
    return {
      listed: true,
      version:
        typeof item.version === "string" && item.version.length > 0
          ? storableVersion(item.version)
          : null,
    };
  } catch (error) {
    if (isVaultProviderError(error)) {
      throw new VaultError(vaultErrorCodeForProvider(error.code, "vault"), error.message, {
        vaultId: vault.id,
        ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
      });
    }
    throw error;
  }
}

/**
 * Archive an item in a connected read-write vault. Only a recoverable archive
 * (the provider's archive or trash) is ever used; permanent deletion is not.
 */
export async function archiveProviderVaultItem(
  deps: ProviderWriteDeps,
  input: { vault: VaultRow; itemId: string },
): Promise<{ archiveKind: "archive" | "trash" }> {
  const { vault } = input;
  assertProviderVaultWritable(vault);
  const ref = await getProviderVaultItemRef(deps.db, deps.context, {
    vaultId: vault.id,
    itemId: input.itemId,
  });
  const provider = await providerFor(deps, vault);
  const archiveKind = providerArchiveKind(vault, provider);
  if (archiveKind === null) {
    refuse(
      vault,
      effectiveProviderOperations(vault, provider),
      "archiveItem",
      `${vault.name} does not allow archiving items here`,
    );
  }
  try {
    await provider.archiveItem(
      mutationContext(deps, vault),
      vault.providerVaultRef ?? "",
      ref.providerItemRef,
    );
  } catch (error) {
    await mutationFailure(deps, vault, error, "archiving the item");
  }
  await refreshAfterWrite(deps, vault);
  return { archiveKind };
}
