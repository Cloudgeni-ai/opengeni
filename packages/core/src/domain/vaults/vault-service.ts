/**
 * Vault service for people and API keys (routes) and for agents (secret
 * tools). Routes check the permission each operation needs; the database
 * routines decide reach (who sees which vault) and integrity. This layer
 * encrypts values before writes, decrypts display values after reads, and
 * maps rows to the contract shapes.
 */
import { createHash } from "node:crypto";
import {
  generatePassword,
  isValidTotpInput,
  PASSKEY_FIELD_NAMES,
  formatSecretReference,
  parseSecretReference,
  parseTotpInput,
  secretDeleteAlreadyArchived,
  secretDeleteArchived,
  secretDeleteErased,
  secretDeleteNotErased,
  secretDeleteUnconfirmed,
  secretNameKey,
  SecretReferenceError,
  totpCodeSync,
  totpRemainingMs,
  systemSecretClock,
  VAULT_LIMITS,
  type AccessGrant,
  type CreateVaultItemRequest,
  type CreateVaultRequest,
  type ListVaultItemsQuery,
  type MoveVaultItemRequest,
  type RevealVaultFieldRequest,
  type RevealVaultFieldResponse,
  type SecretDeleteInput,
  type SecretDeleteOutput,
  type SecretGetInput,
  type SecretMoveInput,
  type SecretMoveOutput,
  type SecretPrincipal,
  type SecretSaveInput,
  type SecretSaveOutput,
  type SecretSearchInput,
  type SecretSearchOutput,
  type SessionSecretsView,
  type UpdateVaultItemRequest,
  type UpdateVaultRequest,
  type VaultFieldInput,
  type VaultFieldKind,
  type VaultFieldVersionMeta,
  type VaultItem,
  type VaultItemSummary,
  type VaultItemType,
  type VaultPolicy,
  type VaultSummary,
  type VaultVersionCreatedByKind,
} from "@opengeni/contracts";
import {
  archiveVaultItem,
  createVault,
  decryptEnvironmentValue,
  deleteVault,
  deleteVaultItemPermanently,
  encryptEnvironmentValue,
  ensureDefaultVault,
  ensureTaskVault,
  getSession,
  getSessionSecretsView,
  getProviderVaultItemRef,
  getVault,
  getVaultItem,
  isVaultError,
  listVaultFieldVersions,
  listVaultItems,
  listSecretApprovalRules,
  listVaultItemsUseOnly,
  listVaultsForSubject,
  listOrganizationVaults,
  vaultItemCursor,
  moveVaultItem,
  readVaultFieldCiphertext,
  resolveSecretReferenceCandidates,
  restoreVaultItem,
  setSessionVaultPolicy,
  updateVault,
  upsertVaultItem,
  VaultError,
  type DefaultVaultRow,
  type SessionSecretsViewRow,
  type VaultDbContext,
  type VaultFieldCiphertext,
  type VaultFieldWrite,
  type VaultFieldRow,
  type VaultItemRow,
  type VaultItemWrite,
  type VaultRow,
} from "@opengeni/db";
import { CHOSEN_VAULT_UNUSABLE, vaultItemNamed } from "./new-secrets-vault";
import {
  createProviderCallBudget,
  EMPTY_VAULT_PROVIDER_REGISTRY,
  isVaultProviderError,
  type ProviderPasskey,
} from "@opengeni/vaults";
import { hasLiteralPermission, hasPermission } from "../../access/index";
import {
  isOwnVault,
  toVaultItem,
  toVaultItemSummary,
  toVaultSummary,
  vaultItemReferences,
  vaultWriteAuthority,
  type VaultCallerAuthority,
} from "./mapping";
import { matchFieldChanges } from "./field-changes";
import { vaultErrorCodeForProvider } from "./provider-registry";
import { noteSecretReferencesSavedSinceItemCreated } from "./saved-references";
import {
  LINKED_VAULT_OPEN_WAIT_MS,
  LINKED_VAULT_SEARCH_MAX_AGE_MS,
  providerVaultFreshness,
  refreshLinkedVaults,
  refreshStaleLinkedVaults,
} from "./provider-sync";
import {
  archiveProviderVaultItem,
  assertProviderVaultAccepts,
  assertProviderVaultReleases,
  assertProviderVaultWritable,
  observeProviderItemVersion,
  refuseHostedOnlyChanges,
  refuseProviderOperation,
  savedNotListedError,
  writeProviderVaultItem,
  writeProviderVaultItemOutcome,
  type ProviderWriteDeps,
  type ProviderWriteOutcome,
} from "./provider-writes";
import {
  assertPasskeyStored,
  confirmProviderPasskey,
  passkeysToMove,
  passkeyVaultProvider,
  raiseProviderSignCount,
  saveProviderPasskey,
  type RegisteredPasskey,
} from "./passkey-writes";
import {
  chooseSecretCandidate,
  createSecretResolver,
  withMainSecretFieldFallback,
} from "./secret-resolver";
import { prepareTypedFields, standardFieldKind } from "./typed-fields";
import { valueHiddenError, vaultItemRevealable, type RevealViewer } from "./reveal-policy";
import type { VaultRequestActor, VaultServiceDeps } from "./types";

export interface VaultService {
  list(actor: VaultRequestActor, workspaceId: string): Promise<VaultSummary[]>;
  /**
   * Every organization vault, wherever it works, for organization owners and
   * admins. `complete` is always true; servers before migration 1272 could
   * list only the ones that work in this workspace and sent false.
   */
  listOrganization(
    actor: VaultRequestActor,
    workspaceId: string,
  ): Promise<{ vaults: VaultSummary[]; complete: true }>;
  get(actor: VaultRequestActor, workspaceId: string, vaultId: string): Promise<VaultSummary>;
  create(
    actor: VaultRequestActor,
    workspaceId: string,
    req: CreateVaultRequest,
  ): Promise<VaultSummary>;
  update(
    actor: VaultRequestActor,
    workspaceId: string,
    vaultId: string,
    req: UpdateVaultRequest,
  ): Promise<VaultSummary>;
  remove(
    actor: VaultRequestActor,
    workspaceId: string,
    vaultId: string,
    confirmName: string,
  ): Promise<void>;
  listItems(
    actor: VaultRequestActor,
    workspaceId: string,
    vaultId: string,
    q: ListVaultItemsQuery,
  ): Promise<{ items: VaultItemSummary[]; nextCursor: string | null }>;
  getItem(actor: VaultRequestActor, workspaceId: string, itemId: string): Promise<VaultItem>;
  createItem(
    actor: VaultRequestActor,
    workspaceId: string,
    vaultId: string,
    req: CreateVaultItemRequest,
  ): Promise<VaultItem>;
  updateItem(
    actor: VaultRequestActor,
    workspaceId: string,
    itemId: string,
    req: UpdateVaultItemRequest,
  ): Promise<VaultItem>;
  archiveItem(actor: VaultRequestActor, workspaceId: string, itemId: string): Promise<void>;
  restoreItem(actor: VaultRequestActor, workspaceId: string, itemId: string): Promise<VaultItem>;
  deleteItemPermanently(
    actor: VaultRequestActor,
    workspaceId: string,
    itemId: string,
  ): Promise<void>;
  moveItem(
    actor: VaultRequestActor,
    workspaceId: string,
    itemId: string,
    req: MoveVaultItemRequest,
  ): Promise<VaultItem>;
  revealField(
    actor: VaultRequestActor,
    workspaceId: string,
    fieldId: string,
    req: RevealVaultFieldRequest & { itemId?: string },
  ): Promise<RevealVaultFieldResponse>;
  listFieldVersions(
    actor: VaultRequestActor,
    workspaceId: string,
    fieldId: string,
  ): Promise<VaultFieldVersionMeta[]>;
  restoreFieldVersion(
    actor: VaultRequestActor,
    workspaceId: string,
    itemId: string,
    fieldId: string,
    version: number,
  ): Promise<VaultItem>;
  sessionSecrets(
    actor: VaultRequestActor,
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionSecretsView>;
  setSessionPolicy(
    actor: VaultRequestActor,
    workspaceId: string,
    sessionId: string,
    policy: VaultPolicy,
  ): Promise<SessionSecretsView>;
  // Agent paths (the secret_* tools).
  searchForAgent(principal: SecretPrincipal, input: SecretSearchInput): Promise<SecretSearchOutput>;
  // `grant` is what the call may do now: with `secrets:personal` alone, only
  // the acting person's own private logins change. Left out, the caller has
  // already checked the change itself.
  saveForAgent(
    principal: SecretPrincipal,
    input: SecretSaveInput,
    grant?: AgentVaultGrant,
  ): Promise<SecretSaveOutput>;
  /**
   * Keeps a passkey an agent's browser registered in the connected vault the
   * person chose for new secrets. The site already knows the passkey, so a
   * vault that can't take it is an answer here, never an error. The caller has
   * it in an Opengeni vault first, and lets go of that copy only on `saved`.
   */
  savePasskeyInChosenVault(
    principal: SecretPrincipal,
    input: {
      passkey: RegisteredPasskey;
      name: string;
      websites: string[];
      /** Why this chat's browser couldn't load it from a connected vault. */
      unusableHere(): Promise<string | null>;
    },
  ): Promise<ChosenVaultPasskeyResult>;
  /**
   * Makes sure the connected login `itemId` holds this very passkey, with a
   * count at least as high, so that the caller may let go of a second copy.
   * Throws when it doesn't, or when that can't be told.
   */
  confirmConnectedPasskey(
    principal: SecretPrincipal,
    input: { itemId: string; passkey: RegisteredPasskey },
  ): Promise<void>;
  moveForAgent(
    principal: SecretPrincipal,
    input: SecretMoveInput,
    grant?: AgentVaultGrant,
  ): Promise<SecretMoveOutput>;
  /**
   * secret_delete: archive the item. With `erase`, erase for good instead an
   * item this chat created (secret question or secret_save) that nothing
   * else since moved, copied, edited or used.
   */
  deleteForAgent(
    principal: SecretPrincipal,
    input: SecretDeleteInput,
    grant?: AgentVaultGrant,
  ): Promise<SecretDeleteOutput>;
  readForAgent(
    principal: SecretPrincipal,
    input: SecretGetInput,
    permissions: readonly string[],
  ): Promise<RevealVaultFieldResponse>;
}

/** What the calling agent may do now, limited to the person its turn works for. */
export type AgentVaultGrant = Pick<AccessGrant, "permissions" | "permissionMode">;

export type ChosenVaultPasskeyResult =
  /** No vault is chosen, or the chosen one can't store passkeys at all. */
  | { status: "not_chosen" }
  /** `itemId` is null while the vault's new item is not listed here yet. */
  | { status: "saved"; itemId: string | null }
  | { status: "refused"; vaultName: string; reason: string };

/** Why the chosen vault can't be reached from this chat. */
function chosenVaultOutOfReach(choice: { availableHere: boolean }): string {
  return choice.availableHere
    ? "this chat's own list of vaults leaves it out. The person can add it there, or choose another vault for new secrets"
    : "it isn't available in this workspace. The person can add this workspace under Available in… on the vault's page, from a workspace that has it, or choose another vault for new secrets";
}

/** The save is refused, never sent to another vault: the person chose where new secrets go. */
function chosenVaultUnusable(name: string, reason: string, cause?: VaultError): VaultError {
  return new VaultError(
    cause?.code ?? "secret_save_forbidden",
    `New secrets are saved in ${name}, which this person chose, and it can't be used now: ${reason.replace(/\.$/u, "")}. Nothing was saved. If everyone in this workspace may use it, save it with \`saveTo: "workspace"\`. Otherwise try again later, or ask the person before saving somewhere else with \`vault\`.`,
    cause?.details,
  );
}

/** The refusal of an agent's change outside the person's own private logins. */
function ownLoginsOnly(): VaultError {
  return new VaultError(
    "vault_permission_denied",
    "In this turn you can only save, change, move and delete the private logins of the person it works for (Only me), so nothing was done. Changing anything else needs permission to change secrets in this workspace.",
  );
}

function mayChangeEveryReachableVault(grant: AgentVaultGrant | undefined): boolean {
  return grant === undefined || vaultWriteAuthority(grant).write;
}

function subjectContext(actor: VaultRequestActor, workspaceId: string): VaultDbContext {
  return {
    kind: "subject",
    accountId: actor.grant.accountId,
    workspaceId,
    subjectId: actor.grant.subjectId,
  };
}

function principalContext(principal: SecretPrincipal): VaultDbContext {
  return { kind: "principal", principal };
}

function authorityOf(actor: VaultRequestActor): VaultCallerAuthority {
  return { ...vaultWriteAuthority(actor.grant), accountAdmin: actor.accountAdmin };
}

/** API keys and configured keys are not people. */
export function vaultActorIsApiKey(actor: VaultRequestActor): boolean {
  return actor.grant.principalKind === "api_key" || actor.grant.principalKind === "configured_key";
}

function createdByKind(actor: VaultRequestActor): VaultVersionCreatedByKind {
  return vaultActorIsApiKey(actor) ? "api_key" : "human";
}

/**
 * Who a person or API key is when asking to see a value. An API key sees
 * values only through its literal `secrets:read`; a person through having
 * created the item or administering where it lives.
 */
function viewerOf(actor: VaultRequestActor): RevealViewer {
  const apiKey = vaultActorIsApiKey(actor);
  return {
    subjectId: apiKey ? null : actor.grant.subjectId,
    workspaceAdmin:
      !apiKey &&
      hasPermission(actor.grant.permissions, "workspace:admin", actor.grant.permissionMode),
    accountAdmin: !apiKey && actor.accountAdmin,
    apiKeyRead: apiKey && hasLiteralPermission(actor.grant.permissions, "secrets:read"),
  };
}

/** Nobody: sees only what no rule hides, which is nothing shared. */
const NO_VIEWER: RevealViewer = {
  subjectId: null,
  workspaceAdmin: false,
  accountAdmin: false,
  apiKeyRead: false,
};

/** Item input without the use-only switch, which is stored apart from the item. */
function withoutUseOnly<T extends { useOnly?: true | undefined }>(input: T): Omit<T, "useOnly"> {
  const { useOnly: _useOnly, ...rest } = input;
  return rest;
}

/**
 * Values in a connected password manager stay readable there, so Opengeni
 * cannot promise nobody sees them again.
 */
function refuseUseOnlyInProvider(vault: VaultRow): never {
  throw new VaultError(
    "vault_operation_unsupported",
    `${vault.name} is a connected password manager, where its values stay readable, so they can't be made use-only. Save the secret in an Opengeni vault instead.`,
    { operation: "useOnly", vaultId: vault.id },
  );
}

function utf8Size(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function requireKey(deps: VaultServiceDeps): Uint8Array {
  if (deps.encryptionKey === null) {
    throw new VaultError(
      "encryption_key_missing",
      "vaults require OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
    );
  }
  return deps.encryptionKey;
}

function defaultFieldKind(type: VaultItemType, name: string): VaultFieldKind {
  return (
    standardFieldKind(type, name) ??
    (["username", "user", "email", "login", "account", "rpid"].includes(secretNameKey(name))
      ? "text"
      : "concealed")
  );
}

type FieldSource = {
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
};

type ItemSource = {
  type?: CreateVaultItemRequest["type"] | undefined;
  category?: string | null | undefined;
  name?: string | undefined;
  websites?: string[] | undefined;
  expiresAt?: string | null | undefined;
  primaryFieldName?: string | undefined;
  fields?: FieldSource[] | undefined;
};

export function createVaultService(deps: VaultServiceDeps): VaultService {
  const clock = deps.clock ?? systemSecretClock;

  /** Encrypt one field input into the routine's write shape. */
  async function fieldWrite(
    input: FieldSource,
    current: VaultFieldRow | undefined,
    type: VaultItemType,
    resolveReference: (raw: string) => Promise<string>,
    generated: string[],
  ): Promise<VaultFieldWrite> {
    // With an id, the routine renames the field when the name differs.
    const write: VaultFieldWrite = { name: input.name };
    if (current) write.fieldId = current.id;
    if (input.remove) return { ...write, remove: true };
    if (input.restoreVersion !== undefined)
      return { ...write, restoreVersion: input.restoreVersion };
    let kind: VaultFieldKind = input.kind ?? current?.kind ?? defaultFieldKind(type, input.name);
    let plaintext: string;
    let size: number;
    if (input.fileBase64 !== undefined) {
      kind = "file";
      const bytes = Buffer.from(input.fileBase64, "base64");
      plaintext = bytes.toString("base64");
      size = bytes.byteLength;
      if (input.fileName !== undefined) write.fileName = input.fileName;
    } else if (input.generate !== undefined) {
      plaintext = generatePassword(input.generate);
      size = utf8Size(plaintext);
      generated.push(input.name);
    } else if (input.fromReference !== undefined) {
      plaintext = await resolveReference(input.fromReference);
      size = utf8Size(plaintext);
    } else {
      plaintext = input.value ?? "";
      size = utf8Size(plaintext);
    }
    if (kind === "totp") {
      if (!isValidTotpInput(plaintext)) {
        throw new VaultError(
          "invalid_secret_name",
          `${input.name} is not a valid two-factor setup key or otpauth:// link`,
          { field: input.name },
        );
      }
      plaintext = plaintext.trim();
    }
    const limit = kind === "file" ? VAULT_LIMITS.fileValueMaxBytes : VAULT_LIMITS.textValueMaxBytes;
    if (size > limit) {
      throw new VaultError(
        "secret_value_too_large",
        `${input.name} is larger than ${limit} bytes`,
        {
          field: input.name,
          limit,
        },
      );
    }
    return {
      ...write,
      kind,
      valueEncrypted: encryptEnvironmentValue(requireKey(deps), plaintext),
      valueSize: size,
    };
  }

  /** `fromReference` for people: resolve with their reach, audited as a use. */
  function humanReferenceResolver(actor: VaultRequestActor, workspaceId: string) {
    return async (raw: string): Promise<string> =>
      await resolveTextReference(
        {
          kind: "human",
          accountId: actor.grant.accountId,
          workspaceId,
          subjectId: actor.grant.subjectId,
          verifiedHuman: !vaultActorIsApiKey(actor),
          viaApiKey: vaultActorIsApiKey(actor),
        },
        raw,
        "vault_item_copy",
        viewerOf(actor),
      );
  }

  /**
   * A copied value (`fromReference`, `secret_save`, a provider write) lands
   * in an item its writer can see, so it needs the right to see the source:
   * checked before the value is read.
   */
  async function resolveTextReference(
    principal: SecretPrincipal,
    raw: string,
    toolName: string,
    viewer?: RevealViewer,
  ): Promise<string> {
    let reference;
    try {
      reference = parseSecretReference(raw);
    } catch (error) {
      throw new VaultError(
        "invalid_secret_name",
        `fromReference is not a valid reference: ${raw}`,
        {
          reason: error instanceof Error ? error.message : "invalid",
        },
      );
    }
    const source = await agentItemByReference(principal, raw);
    const context = principalContext(principal);
    await assertRevealable(
      context,
      await getVaultItem(deps.db, context, { itemId: source.itemId }),
      viewer ?? (await principalViewer(principal, source.actingSubjectId)),
    );
    const resolver = createSecretResolver(deps, principal, { capabilityEnabled: true });
    const values = await resolver.resolve([reference], {
      surface: principal.kind === "attempt" ? "mcp" : "human_reveal",
      toolName,
    });
    const value = [...values.values()][0]!;
    if (value.itemId !== source.itemId) {
      // The reference now names another item (renamed meanwhile): its
      // visibility was not checked, so nothing is copied.
      throw new VaultError(
        "vault_generation_conflict",
        `${raw} changed while it was being copied; try again`,
      );
    }
    if (value.material.type === "text") return value.material.value;
    if (value.material.type === "bytes") return Buffer.from(value.material.value).toString("utf8");
    return totpCodeSync(value.material.params, clock.now());
  }

  async function itemWrite(
    req: ItemSource,
    existing: VaultItemRow | null,
    resolveReference: (raw: string) => Promise<string>,
    createdBy: VaultVersionCreatedByKind,
    generated: string[] = [],
  ): Promise<VaultItemWrite> {
    const write: VaultItemWrite = { createdByKind: createdBy };
    if (req.name !== undefined) write.name = req.name;
    if (req.type !== undefined) write.type = req.type;
    if (req.category !== undefined) write.category = req.category;
    if (req.websites !== undefined) write.websites = req.websites;
    if (req.expiresAt !== undefined) write.expiresAt = req.expiresAt;
    if (req.primaryFieldName !== undefined) write.primaryFieldName = req.primaryFieldName;
    if (req.fields !== undefined) {
      const type = req.type ?? existing?.type ?? "login";
      const fields = await prepareTypedFields(type, req.fields, resolveReference, generated);
      write.fields = [];
      for (const { input, current } of matchFieldChanges(fields, existing?.fields ?? [])) {
        write.fields.push(await fieldWrite(input, current, type, resolveReference, generated));
      }
    }
    return write;
  }

  function providerWriteDeps(actor: VaultRequestActor, workspaceId: string): ProviderWriteDeps {
    return {
      db: deps.db,
      context: subjectContext(actor, workspaceId),
      providers: deps.providers ?? EMPTY_VAULT_PROVIDER_REGISTRY,
      encryptionKey: deps.encryptionKey,
      resolveReference: humanReferenceResolver(actor, workspaceId),
    };
  }

  function key(): Uint8Array | null {
    return deps.encryptionKey;
  }

  /** Whether the viewer may see this item's values (reveal-policy.ts). */
  async function itemRevealable(
    context: VaultDbContext,
    item: VaultItemRow,
    viewer: RevealViewer,
  ): Promise<{ revealable: boolean; useOnly: boolean }> {
    const useOnly = (await listVaultItemsUseOnly(deps.db, context, [item.id])).has(item.id);
    return {
      useOnly,
      revealable: vaultItemRevealable(
        {
          vaultOwnerKind: item.vaultOwnerKind,
          createdBySubjectId: item.createdBySubjectId,
          useOnly,
        },
        viewer,
      ),
    };
  }

  /** Refuses, before any value is read, a viewer who may only use the item. */
  async function assertRevealable(
    context: VaultDbContext,
    item: VaultItemRow,
    viewer: RevealViewer,
  ): Promise<void> {
    const { revealable, useOnly } = await itemRevealable(context, item, viewer);
    if (!revealable) throw valueHiddenError({ id: item.id, name: item.name, useOnly });
  }

  /**
   * What a move or copy does about who can see values. `hidden`: the mover
   * may only use the source, so a password manager (where values stay
   * readable) can't take it. `useOnly`: a copy would show the mover a value
   * they can't see now (it records them as its saver), so it is marked
   * use-only. A move keeps the item, so one that would show it to the mover
   * (into their Only me vault) is refused: marking the item would lock out
   * the person who saved it and the admins for good.
   */
  async function moveVisibility(
    context: VaultDbContext,
    itemId: string,
    targetVaultId: string,
    mode: "move" | "copy",
    viewer: RevealViewer,
  ): Promise<{ hidden: boolean; useOnly: boolean }> {
    const source = await getVaultItem(deps.db, context, { itemId });
    const { revealable, useOnly: alreadyUseOnly } = await itemRevealable(context, source, viewer);
    if (revealable) return { hidden: false, useOnly: false };
    // Already use-only: a move keeps the mark and a copy inherits it, so
    // nobody gains sight of anything (a password manager still can't take it).
    if (alreadyUseOnly) return { hidden: true, useOnly: false };
    const target = await getVault(deps.db, context, { vaultId: targetVaultId });
    const widened = vaultItemRevealable(
      {
        vaultOwnerKind: target.ownerKind,
        createdBySubjectId: mode === "copy" ? viewer.subjectId : source.createdBySubjectId,
        useOnly: false,
      },
      viewer,
    );
    if (widened && mode === "move") {
      throw new VaultError(
        "vault_permission_denied",
        `${source.name} can be used by reference; only the person who saved it or an admin can see its values, so it can't be moved where you would. Copy it instead.`,
        { itemId: source.id, reason: "use_without_reveal" },
      );
    }
    return { hidden: true, useOnly: widened };
  }

  /** An item for a person or API key, with whether they may see its values. */
  async function present(
    actor: VaultRequestActor,
    workspaceId: string,
    row: VaultItemRow,
  ): Promise<VaultItem> {
    const { revealable, useOnly } = await itemRevealable(
      subjectContext(actor, workspaceId),
      row,
      viewerOf(actor),
    );
    return { ...toVaultItem(row, key()), useOnly, canReveal: revealable };
  }

  /**
   * The person an agent run acts for, as a viewer. An agent sees what that
   * person saved or owns, never what they see only as an admin: its session's
   * permissions don't prove the person administers now.
   */
  async function principalViewer(
    principal: SecretPrincipal,
    actingSubjectId?: string | null,
  ): Promise<RevealViewer> {
    if (principal.kind === "human") {
      return { ...NO_VIEWER, subjectId: principal.subjectId };
    }
    if (principal.kind !== "attempt") return NO_VIEWER;
    const subjectId =
      actingSubjectId !== undefined
        ? actingSubjectId
        : (
            await resolveSecretReferenceCandidates(deps.db, principalContext(principal), {
              refs: [],
            })
          ).meta.subjectId;
    return { ...NO_VIEWER, subjectId };
  }

  /**
   * Restore and permanent deletion are Opengeni-hosted operations. Connected
   * items are archived recoverably in their provider and restored there, so
   * these refuse with the reason instead of reaching any provider.
   */
  async function refuseForConnectedItem(
    context: VaultDbContext,
    itemId: string,
    operation: "restoreItem" | "deleteItem",
  ): Promise<void> {
    const item = await getVaultItem(deps.db, context, { itemId });
    if (item.vaultSource === "opengeni") return;
    refuseProviderOperation(await getVault(deps.db, context, { vaultId: item.vaultId }), operation);
  }

  /**
   * Move or copy an item when either side is a connected (provider) vault.
   * Values never live in both stores' databases at once: each field is read
   * from the source (service-side, unaudited like other internal copies),
   * written to the target through its own path, and a move then archives the
   * source so the old item stays recoverable. Opengeni-to-Opengeni moves keep
   * the single-statement database move, which preserves the item id.
   *
   * Everything the target must accept (item type, one-time password, files)
   * and, for a move, a recoverable archive of the original is checked before
   * any value is read or written. The original is archived only after the
   * target confirmed the write; an unknown or failed target write leaves it
   * untouched, and a confirmed copy whose original could not be archived is
   * reported as saved, so the move is not repeated.
   *
   * A passkey moves only from an Opengeni vault into a connected one that can
   * keep passkeys, and is read back from there before the original is archived.
   *
   * A move out of a connected vault records the provider's version of the
   * original from a fresh listing before anything is copied. A version that
   * differs from the mirrored one (whose field list the copy follows) is
   * refused with `provider_conflict` before anything is saved: the vault must
   * be synced first. The original is listed again just before archiving; if
   * the provider then reports another version, no longer lists it, or cannot
   * be asked, the original is kept and the copy is reported as saved with
   * `sourceArchived: false`. These are separate checks, not an atomic read:
   * values are read live between them, and providers offer no conditional
   * archive, so a change landing after the last check is still archived
   * (recoverably). A provider that does not version items gets no drift check.
   */
  async function moveAcrossProviders(input: {
    context: VaultDbContext;
    providerWrites: ProviderWriteDeps;
    itemId: string;
    targetVaultId: string;
    mode: "move" | "copy";
    newName?: string | undefined;
    createdBy: VaultVersionCreatedByKind;
    /**
     * The caller may only use the item: a copy in a password manager would be
     * readable there, so that is refused, and an Opengeni copy is use-only.
     */
    hidden: boolean;
  }): Promise<VaultItemRow | null> {
    const source = await getVaultItem(deps.db, input.context, { itemId: input.itemId });
    const target = await getVault(deps.db, input.context, { vaultId: input.targetVaultId });
    if (source.vaultSource === "opengeni" && target.source === "opengeni") return null;
    if (input.hidden && target.source !== "opengeni") {
      const useOnly = (await listVaultItemsUseOnly(deps.db, input.context, [source.id])).has(
        source.id,
      );
      throw valueHiddenError({ id: source.id, name: source.name, useOnly });
    }
    if (source.archivedAt !== null) {
      throw new VaultError("vault_item_not_found", "item is archived; restore it first", {
        itemId: source.id,
        archived: true,
      });
    }
    const sourceVault = await getVault(deps.db, input.context, { vaultId: source.vaultId });
    if (input.mode === "move" && sourceVault.mode === "read_only") {
      throw new VaultError("vault_read_only", `${sourceVault.name} is read-only; copy instead`, {
        vaultId: sourceVault.id,
      });
    }
    const isPasskey = source.type === "passkey";
    if (isPasskey && input.mode === "copy") {
      // Two copies would count their sign-ins apart, which sites may refuse.
      throw new VaultError(
        "vault_operation_unsupported",
        "a passkey can't be copied to a connected vault; move it instead",
        { itemId: source.id },
      );
    }
    // A login in a password manager can hold passkeys. A copy leaves them on
    // the original; a move takes them along, or archiving would lose them.
    const holdsPasskeys = input.mode === "move" && (source.providerPasskeys?.length ?? 0) > 0;
    // Looked up once, so what allowed the write also checks it afterwards.
    const passkeyProvider =
      isPasskey || (holdsPasskeys && source.type === "login" && target.source !== "opengeni")
        ? await passkeyVaultProvider(input.providerWrites, target)
        : null;
    if (isPasskey && !passkeyProvider) {
      throw new VaultError(
        "vault_operation_unsupported",
        `Opengeni can't save passkeys in ${target.name}, so this one stays in ${sourceVault.name}`,
        { itemId: source.id, vaultId: target.id },
      );
    }
    if (holdsPasskeys && !passkeyProvider) {
      throw new VaultError(
        "vault_operation_unsupported",
        `${source.name} holds a passkey, which Opengeni can't save with it in ${target.name}, so nothing was moved. A copy leaves the passkey on the original.`,
        { itemId: source.id, vaultId: target.id },
      );
    }
    if (target.source !== "opengeni" && !isPasskey) {
      await assertProviderVaultAccepts(input.providerWrites, target, source);
    }
    if (input.mode === "move" && source.vaultSource !== "opengeni") {
      await assertProviderVaultReleases(input.providerWrites, sourceVault);
    }
    // The provider's version before anything is copied. It must equal the
    // mirrored version the field list below comes from; an edit after this
    // observation makes the pre-archive check differ and keeps the original.
    // Values are read live afterwards, so this is not an atomic snapshot.
    let pinned: { providerItemRef: string; version: string } | null = null;
    if (input.mode === "move" && source.vaultSource !== "opengeni") {
      const mirrored = await getProviderVaultItemRef(deps.db, input.context, {
        vaultId: sourceVault.id,
        itemId: source.id,
      });
      const { providerItemRef } = mirrored;
      const observed = await observeProviderItemVersion(input.providerWrites, {
        vault: sourceVault,
        providerItemRef,
      });
      if (!observed.listed) {
        throw new VaultError(
          "vault_item_not_found",
          `${source.name} is not listed in ${sourceVault.name} right now; sync the vault and try again`,
          { itemId: source.id, vaultId: sourceVault.id },
        );
      }
      if (observed.version !== null) {
        if (
          mirrored.providerVersion !== observed.version ||
          mirrored.generation !== source.generation
        ) {
          throw new VaultError(
            "provider_conflict",
            `${source.name} changed in ${sourceVault.name} since it was last synced, so its fields here may be out of date. Nothing was moved: sync ${sourceVault.name}, then move it again.`,
            {
              itemId: source.id,
              vaultId: sourceVault.id,
              mirroredVersion: mirrored.providerVersion,
              providerVersion: observed.version,
            },
          );
        }
        pinned = { providerItemRef, version: observed.version };
      }
    }
    const name = input.newName ?? source.name;
    const fields: FieldSource[] = [];
    for (const field of source.fields) {
      if (field.currentVersion === null && source.vaultSource === "opengeni") continue;
      const read = await readVaultFieldCiphertext(deps.db, input.context, {
        fieldId: field.id,
        purpose: "internal",
        metadata: { reason: "vault_item_move" },
      });
      const revealed = await revealFromCiphertext(read);
      fields.push(
        revealed.encoding === "base64"
          ? {
              name: field.name,
              kind: field.kind,
              fileBase64: revealed.value,
              ...(field.fileName ? { fileName: field.fileName } : {}),
            }
          : { name: field.name, kind: field.kind, value: revealed.value },
      );
    }
    const change = {
      type: source.type,
      category: source.category ?? null,
      name,
      websites: source.websites,
      ...(source.expiresAt ? { expiresAt: source.expiresAt } : {}),
      fields,
    };
    let created: VaultItemRow | null = null;
    let notListed: Extract<ProviderWriteOutcome, { status: "saved_not_listed" }> | null = null;
    const passkey = isPasskey ? hostedPasskey(source, fields) : null;
    let loginPasskeys: ProviderPasskey[] = [];
    if (holdsPasskeys) {
      const { providerItemRef } = await getProviderVaultItemRef(deps.db, input.context, {
        vaultId: sourceVault.id,
        itemId: source.id,
      });
      loginPasskeys = await passkeysToMove(
        input.providerWrites,
        sourceVault,
        source,
        providerItemRef,
      );
    }
    let savedItemRef: string | null = null;
    if (target.source !== "opengeni") {
      // A failed or unknown target write throws here, before the original is touched.
      const outcome = passkey
        ? await saveProviderPasskey(input.providerWrites, {
            vault: target,
            passkey,
            name,
            websites: source.websites,
          })
        : await writeProviderVaultItemOutcome(input.providerWrites, {
            vault: target,
            existing: null,
            change,
            passkeys: loginPasskeys,
          });
      savedItemRef = outcome.providerItemRef;
      if (outcome.status === "listed") {
        created = await getVaultItem(deps.db, input.context, { itemId: outcome.itemId });
      } else {
        notListed = outcome;
      }
    } else {
      const write = await itemWrite(
        change,
        null,
        input.providerWrites.resolveReference,
        input.createdBy,
      );
      created = await upsertVaultItem(deps.db, input.context, {
        ...write,
        vaultId: target.id,
        mode: "create",
        ...(input.hidden ? { useOnly: true as const } : {}),
      });
    }
    if (input.mode === "move") {
      const movedPasskeys = passkey ? [passkey] : loginPasskeys;
      let unconfirmed = false;
      try {
        if (passkeyProvider && savedItemRef) {
          const itemRef = savedItemRef;
          unconfirmed = loginPasskeys.length > 0;
          for (const each of loginPasskeys) {
            await assertPasskeyStored(input.providerWrites, {
              vault: target,
              provider: passkeyProvider,
              itemRef,
              passkey: each,
            });
          }
          unconfirmed = false;
          // A browser may have signed in with the original meanwhile.
          const now = await getVaultItem(deps.db, input.context, { itemId: source.id });
          const signCount = Number(now.passkeySignCount ?? 0);
          for (const each of movedPasskeys) {
            if (signCount <= each.signCount) continue;
            await raiseProviderSignCount(input.providerWrites, {
              vault: target,
              provider: passkeyProvider,
              itemRef,
              passkey: { ...each, signCount },
            });
          }
        }
        if (source.vaultSource !== "opengeni") {
          if (pinned) await assertSourceUnchanged(input.providerWrites, sourceVault, pinned);
          await archiveProviderVaultItem(input.providerWrites, {
            vault: sourceVault,
            itemId: source.id,
          });
        } else {
          await archiveVaultItem(deps.db, input.context, { itemId: source.id });
        }
      } catch (error) {
        const changed = isVaultError(error) && error.details?.sourceChanged === true;
        throw new VaultError(
          isVaultError(error) ? error.code : "provider_outcome_unknown",
          unconfirmed
            ? `Saved ${name} in ${target.name}, but could not confirm its passkey there${isVaultError(error) ? ` (${error.message})` : ""}, so the original in ${sourceVault.name} was kept. Before moving it again, archive the copy in ${target.name}.`
            : changed
              ? `Saved ${name} in ${target.name} with the values that were read, but the original in ${sourceVault.name} ${error.message}, so it was kept. Do not move it again: compare the two, then update the copy or archive the original in ${sourceVault.name}.`
              : `Saved ${name} in ${target.name}, but archiving the original in ${sourceVault.name} did not complete${isVaultError(error) ? ` (${error.message})` : ""}. Do not move it again: check ${sourceVault.name} and archive the original there if it is still listed.`,
          {
            saved: true,
            sourceArchived: false,
            ...(changed ? { sourceChanged: true } : {}),
            vaultId: target.id,
            ...(created ? { itemId: created.id } : {}),
            sourceItemId: source.id,
            sourceVaultId: sourceVault.id,
          },
        );
      }
    }
    if (notListed) {
      const error = savedNotListedError(target, name, notListed);
      throw new VaultError(error.code, error.message, {
        ...error.details,
        ...(input.mode === "move" ? { sourceArchived: true } : {}),
      });
    }
    return created!;
  }

  /**
   * Refuses (before archiving) an original the provider no longer reports at
   * the version its values were copied from. A failed listing throws its own
   * provider error, so the original is kept either way.
   */
  async function assertSourceUnchanged(
    providerWrites: ProviderWriteDeps,
    vault: VaultRow,
    pinned: { providerItemRef: string; version: string },
  ): Promise<void> {
    const now = await observeProviderItemVersion(providerWrites, {
      vault,
      providerItemRef: pinned.providerItemRef,
    });
    if (now.listed && now.version === pinned.version) return;
    throw new VaultError(
      now.listed ? "vault_generation_conflict" : "vault_item_not_found",
      now.listed
        ? "changed after its values were read"
        : "is no longer listed at the version that was read",
      { sourceChanged: true, vaultId: vault.id },
    );
  }

  async function revealFromCiphertext(
    read: VaultFieldCiphertext,
  ): Promise<RevealVaultFieldResponse> {
    let plaintext: string;
    let encoding: "utf8" | "base64" = read.kind === "file" ? "base64" : "utf8";
    if (read.source === "opengeni") {
      if (read.valueEncrypted === null) {
        throw new VaultError("vault_field_not_found", "the field has no value at that version");
      }
      plaintext = decryptEnvironmentValue(requireKey(deps), read.valueEncrypted);
    } else {
      try {
        const provider = await (deps.providers ?? EMPTY_VAULT_PROVIDER_REGISTRY).forVault({
          source: read.source,
          providerConnectionId: read.providerConnectionId,
        });
        // Providers charge the budget per call themselves.
        const budget = createProviderCallBudget(VAULT_LIMITS.providerReadsPerAttempt);
        const [value] = await provider.readFields(
          // The durable epoch invalidates provider value caches after a refresh anywhere.
          {
            connectionId: read.providerConnectionId,
            budget,
            cacheEpoch: read.providerCacheEpoch ?? null,
          },
          read.providerVaultRef ?? "",
          read.providerItemRef ?? "",
          [read.providerFieldRef ?? ""],
        );
        if (!value)
          throw new VaultError("vault_field_not_found", "the connected vault has no value");
        if (value.material.type === "bytes") {
          plaintext = Buffer.from(value.material.value).toString("base64");
          encoding = "base64";
        } else if (value.material.type === "text") {
          plaintext = value.material.value;
        } else {
          plaintext = value.material.params.secretBase32;
        }
      } catch (error) {
        if (isVaultProviderError(error)) {
          throw new VaultError(vaultErrorCodeForProvider(error.code, "read"), error.message);
        }
        throw error;
      }
    }
    let totp: RevealVaultFieldResponse["totp"] = null;
    if (read.kind === "totp" && isValidTotpInput(plaintext)) {
      const params = parseTotpInput(plaintext);
      const now = clock.now();
      totp = {
        code: totpCodeSync(params, now),
        periodSeconds: params.periodSeconds,
        expiresAt: new Date(now + totpRemainingMs(params, now)).toISOString(),
      };
    }
    return { value: plaintext, encoding, version: read.version, totp };
  }

  function toSessionView(
    row: SessionSecretsViewRow,
    actor: VaultCallerAuthority,
    capabilityEnabled: boolean,
  ): SessionSecretsView {
    return {
      capabilityEnabled,
      policy: row.policy,
      effectiveVaultIds: row.effectiveVaultIds,
      narrowedBySessionId: row.narrowedBySessionId,
      taskVault: row.taskVault ? toVaultSummary(row.taskVault, actor) : null,
      taskItems: row.taskItems.map((item) => toVaultItemSummary(item, key())),
      reachableVaults: row.reachableVaults.map((vault) => ({
        ...toVaultSummary(vault, actor),
        selected: vault.selected,
        selectable: vault.selectable,
      })),
    };
  }

  async function sessionCapabilityEnabled(
    workspaceId: string,
    sessionId: string,
  ): Promise<boolean> {
    const session = await getSession(deps.db, workspaceId, sessionId);
    return session?.agent?.capabilities.secrets ?? true;
  }

  /** A reachable vault by ID or name for an agent (names: current names first). */
  async function agentVault(principal: SecretPrincipal, nameOrId: string): Promise<VaultRow> {
    const vaults = await listVaultsForSubject(deps.db, principalContext(principal), {
      workspaceId: principal.workspaceId,
    });
    return agentVaultFrom(vaults, nameOrId);
  }

  function agentVaultFrom(vaults: readonly VaultRow[], nameOrId: string): VaultRow {
    const byId = vaults.find((vault) => vault.id === nameOrId.toLowerCase());
    if (byId) return byId;
    const matches = vaults.filter((vault) => secretNameKey(vault.name) === secretNameKey(nameOrId));
    if (matches.length === 0) {
      throw new VaultError("vault_not_found", `no reachable vault is named ${nameOrId}`);
    }
    const lowest = Math.min(...matches.map((vault) => vault.tier));
    const best = matches.filter((vault) => vault.tier === lowest);
    if (best.length > 1) {
      throw new VaultError(
        "vault_name_conflict",
        `${best.length} vaults are named ${nameOrId}; use the vault ID`,
        {
          vaultIds: best.map((vault) => vault.id),
        },
      );
    }
    return best[0]!;
  }

  /** Every candidate a reference may name, archived ones included. */
  async function agentReferenceCandidates(principal: SecretPrincipal, raw: string) {
    let reference;
    try {
      reference = parseSecretReference(raw.startsWith("{{") ? raw : `{{secret:${raw}}}`);
    } catch {
      throw new SecretReferenceError(
        [{ raw, code: "invalid_reference", message: "not a valid secret reference" }],
        null,
      );
    }
    const found = await resolveSecretReferenceCandidates(deps.db, principalContext(principal), {
      refs: [
        reference.target.form === "id"
          ? {
              index: 0,
              form: "id",
              itemId: reference.target.itemId,
              field: reference.target.field,
              otp: reference.otp,
              previous: reference.previous,
            }
          : {
              index: 0,
              form: "path",
              segments: [...reference.target.segments],
              otp: reference.otp,
              previous: reference.previous,
            },
      ],
    });
    const candidates = await withMainSecretFieldFallback(
      deps.db,
      principalContext(principal),
      [reference],
      found.meta,
      found.candidates,
    );
    return { reference, candidates, meta: found.meta };
  }

  /** The one item a reference names, for agent tools that act on items. */
  async function agentItemByReference(
    principal: SecretPrincipal,
    raw: string,
    options: { wholeItem?: boolean } = {},
  ): Promise<{
    itemId: string;
    fieldId: string | null;
    fieldName: string | null;
    version: number | null;
    /** The person the principal acts for, as the vault routines see it. */
    actingSubjectId: string | null;
  }> {
    const { reference, candidates, meta } = await agentReferenceCandidates(principal, raw);
    const outcome = chooseSecretCandidate(reference, candidates, meta, options);
    if ("failure" in outcome) throw new SecretReferenceError([outcome.failure], null);
    return {
      itemId: outcome.candidate.itemId,
      fieldId: outcome.candidate.fieldId,
      fieldName: outcome.candidate.fieldName,
      version: outcome.candidate.version,
      actingSubjectId: meta.subjectId,
    };
  }

  /**
   * Refuse an agent's change of an existing item its grant doesn't cover.
   * `secrets:write` covers every item it reaches; `secrets:personal` covers
   * the acting person's own vaults and what they saved in the task vault.
   */
  async function requireAgentItemChange(
    principal: SecretPrincipal,
    grant: AgentVaultGrant | undefined,
    itemId: string,
  ): Promise<void> {
    if (mayChangeEveryReachableVault(grant)) return;
    const context = principalContext(principal);
    const item = await getVaultItem(deps.db, context, { itemId });
    const vault = await getVault(deps.db, context, { vaultId: item.vaultId });
    if (isOwnVault(vault)) return;
    if (vault.ownerKind === "task" && item.createdBySubjectId !== null) {
      const reference = formatSecretReference({ itemId });
      const { actingSubjectId } = await agentItemByReference(principal, reference, {
        wholeItem: true,
      });
      if (item.createdBySubjectId === actingSubjectId) return;
    }
    throw ownLoginsOnly();
  }

  async function agentSaveVault(
    principal: SecretPrincipal,
    input: SecretSaveInput,
    canChangeShared: boolean,
  ): Promise<DefaultVaultRow> {
    const context = principalContext(principal);
    if (input.vault !== undefined) return await agentVault(principal, input.vault);
    const saveTo = input.saveTo ?? "user";
    if (saveTo === "task") {
      if (principal.kind !== "attempt") {
        throw new VaultError("secret_save_forbidden", "only agent runs have a task vault");
      }
      return await ensureTaskVault(deps.db, context, {
        workspaceId: principal.workspaceId,
        sessionId: principal.sessionId,
      });
    }
    try {
      return await ensureDefaultVault(deps.db, context, {
        workspaceId: principal.workspaceId,
        ownerKind: saveTo,
      });
    } catch (error) {
      // No acting person: "Only me" falls back to the workspace vault.
      if (input.saveTo === undefined && canChangeShared && error instanceof VaultError) {
        return await ensureDefaultVault(deps.db, context, {
          workspaceId: principal.workspaceId,
          ownerKind: "workspace",
        });
      }
      throw error;
    }
  }

  /**
   * Where a save without a named vault goes: the connected vault the person
   * chose for new secrets, else the default vault. An item the default vault
   * already has stays there, so one name never means two items. A passkey is
   * saved here first, and put in the chosen vault by `savePasskeyInChosenVault`.
   */
  async function saveTarget(
    context: VaultDbContext,
    fallback: DefaultVaultRow,
    input: SecretSaveInput,
  ): Promise<{ vault: VaultRow; existing: VaultItemRow | null; chosen: boolean }> {
    const choice = input.type === "passkey" ? null : fallback.newSecretsVault;
    const existing = await vaultItemNamed(deps.db, context, fallback.id, input.item).catch(
      (error: unknown) => {
        // This chat's own list may leave the default vault out; the choice still counts.
        if (choice && isVaultError(error) && error.code === "vault_not_found") return null;
        throw error;
      },
    );
    if (existing || !choice) return { vault: fallback, existing, chosen: false };
    if (!choice.reachable) throw chosenVaultUnusable(choice.name, chosenVaultOutOfReach(choice));
    const vault = await getVault(deps.db, context, { vaultId: choice.id });
    if (vault.mode !== "read_write") throw chosenVaultUnusable(vault.name, "it is read-only");
    return {
      vault,
      existing: await vaultItemNamed(deps.db, context, vault.id, input.item),
      chosen: true,
    };
  }

  return {
    async list(actor, workspaceId) {
      const rows = await listVaultsForSubject(deps.db, subjectContext(actor, workspaceId), {
        workspaceId,
      });
      const authority = authorityOf(actor);
      return rows.map((row) => toVaultSummary(row, authority));
    },

    async listOrganization(actor, workspaceId) {
      if (!actor.accountAdmin) {
        throw new VaultError("vault_permission_denied", "organization vaults need account:admin");
      }
      const context = subjectContext(actor, workspaceId);
      const authority = authorityOf(actor);
      const everywhere = await listOrganizationVaults(deps.db, context, { workspaceId });
      return { vaults: everywhere.map((row) => toVaultSummary(row, authority)), complete: true };
    },

    async get(actor, workspaceId, vaultId) {
      const rows = await listVaultsForSubject(deps.db, subjectContext(actor, workspaceId), {
        workspaceId,
      });
      const row = rows.find((candidate) => candidate.id === vaultId);
      if (!row) throw new VaultError("vault_not_found", "vault not found", { vaultId });
      return toVaultSummary(row, authorityOf(actor));
    },

    async create(actor, workspaceId, req) {
      if (req.ownerKind === "organization" && !actor.accountAdmin) {
        throw new VaultError("vault_permission_denied", "organization vaults need account:admin");
      }
      const row = await createVault(deps.db, subjectContext(actor, workspaceId), {
        name: req.name,
        description: req.description ?? null,
        ownerKind: req.ownerKind,
        ...(req.availability ? { availability: req.availability } : {}),
        allowOrganization: actor.accountAdmin,
      });
      return toVaultSummary(row, authorityOf(actor));
    },

    async update(actor, workspaceId, vaultId, req) {
      const row = await updateVault(deps.db, subjectContext(actor, workspaceId), {
        vaultId,
        expectedGeneration: req.expectedGeneration,
        ...(req.name !== undefined ? { name: req.name } : {}),
        ...(req.description !== undefined ? { description: req.description } : {}),
        ...(req.availability !== undefined ? { availability: req.availability } : {}),
        ...(req.takesNewSecrets !== undefined ? { takesNewSecrets: req.takesNewSecrets } : {}),
        allowOrganization: actor.accountAdmin,
      });
      return toVaultSummary(row, authorityOf(actor));
    },

    async remove(actor, workspaceId, vaultId, confirmName) {
      await deleteVault(deps.db, subjectContext(actor, workspaceId), {
        vaultId,
        confirmName,
        allowOrganization: actor.accountAdmin,
      });
    },

    async listItems(actor, workspaceId, vaultId, q) {
      const context = subjectContext(actor, workspaceId);
      // Opening a linked vault shows items added straight in the provider
      // (1Password) without anyone pressing Sync: the first page refreshes a
      // stale mirror, on the same budget as agent search.
      if (deps.providers && q.cursor === undefined) {
        const vault = await getVault(deps.db, context, { vaultId });
        await refreshStaleLinkedVaults({
          db: deps.db,
          encryptionKey: deps.encryptionKey,
          context,
          vaults: [vault],
          providers: deps.providers,
          maxAgeMs: LINKED_VAULT_SEARCH_MAX_AGE_MS,
          waitMs: LINKED_VAULT_OPEN_WAIT_MS,
        });
      }
      const result = await listVaultItems(deps.db, context, {
        vaultId,
        ...(q.q !== undefined ? { q: q.q } : {}),
        ...(q.type !== undefined ? { type: q.type } : {}),
        ...(q.includeArchived !== undefined ? { includeArchived: q.includeArchived } : {}),
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
        ...(q.limit !== undefined ? { limit: q.limit } : {}),
      });
      return {
        items: result.items.map((item) => toVaultItemSummary(item, key())),
        nextCursor: result.nextCursor,
      };
    },

    async getItem(actor, workspaceId, itemId) {
      return await present(
        actor,
        workspaceId,
        await getVaultItem(deps.db, subjectContext(actor, workspaceId), { itemId }),
      );
    },

    async createItem(actor, workspaceId, vaultId, req) {
      const context = subjectContext(actor, workspaceId);
      const vault = await getVault(deps.db, context, { vaultId });
      if (vault.source !== "opengeni") {
        if (req.useOnly) refuseUseOnlyInProvider(vault);
        assertProviderVaultWritable(vault);
        refuseHostedOnlyChanges(vault, req, null);
        // W5: connected read-write vaults change through their provider.
        const itemId = await writeProviderVaultItem(providerWriteDeps(actor, workspaceId), {
          vault,
          existing: null,
          change: withoutUseOnly(req),
        });
        return await present(actor, workspaceId, await getVaultItem(deps.db, context, { itemId }));
      }
      const write = await itemWrite(
        withoutUseOnly(req),
        null,
        humanReferenceResolver(actor, workspaceId),
        createdByKind(actor),
      );
      return await present(
        actor,
        workspaceId,
        await upsertVaultItem(deps.db, subjectContext(actor, workspaceId), {
          ...write,
          vaultId,
          mode: "create",
          ...(req.useOnly ? { useOnly: true as const } : {}),
        }),
      );
    },

    async updateItem(actor, workspaceId, itemId, req) {
      const context = subjectContext(actor, workspaceId);
      const existing = await getVaultItem(deps.db, context, { itemId });
      const { expectedGeneration, useOnly, ...changes } = req;
      // Only someone who can see the values may hide them from everyone:
      // otherwise anyone who may edit could lock out the saver and admins.
      if (useOnly) {
        const seen = await itemRevealable(context, existing, viewerOf(actor));
        if (!seen.revealable && !seen.useOnly) {
          throw valueHiddenError({ id: existing.id, name: existing.name, useOnly: false });
        }
      }
      if (existing.vaultSource !== "opengeni") {
        const vault = await getVault(deps.db, context, { vaultId: existing.vaultId });
        if (useOnly) refuseUseOnlyInProvider(vault);
        assertProviderVaultWritable(vault);
        refuseHostedOnlyChanges(vault, changes, existing);
        const updatedId = await writeProviderVaultItem(providerWriteDeps(actor, workspaceId), {
          vault,
          existing: {
            itemId,
            name: existing.name,
            type: existing.type,
            category: existing.category,
            websites: existing.websites,
            fields: existing.fields,
            expectedGeneration,
          },
          change: changes,
        });
        return await present(
          actor,
          workspaceId,
          await getVaultItem(deps.db, context, { itemId: updatedId }),
        );
      }
      const write = await itemWrite(
        changes,
        existing,
        humanReferenceResolver(actor, workspaceId),
        createdByKind(actor),
      );
      return await present(
        actor,
        workspaceId,
        await upsertVaultItem(deps.db, context, {
          ...write,
          itemId,
          expectedGeneration,
          ...(useOnly ? { useOnly: true as const } : {}),
        }),
      );
    },

    async archiveItem(actor, workspaceId, itemId) {
      const context = subjectContext(actor, workspaceId);
      const existing = await getVaultItem(deps.db, context, { itemId });
      if (existing.vaultSource !== "opengeni") {
        const vault = await getVault(deps.db, context, { vaultId: existing.vaultId });
        await archiveProviderVaultItem(providerWriteDeps(actor, workspaceId), { vault, itemId });
        return;
      }
      await archiveVaultItem(deps.db, context, { itemId });
    },

    async restoreItem(actor, workspaceId, itemId) {
      const context = subjectContext(actor, workspaceId);
      await refuseForConnectedItem(context, itemId, "restoreItem");
      return await present(
        actor,
        workspaceId,
        await restoreVaultItem(deps.db, context, { itemId }),
      );
    },

    async deleteItemPermanently(actor, workspaceId, itemId) {
      const context = subjectContext(actor, workspaceId);
      // Never a permanent provider deletion: Archive is the only way an item leaves.
      await refuseForConnectedItem(context, itemId, "deleteItem");
      await deleteVaultItemPermanently(deps.db, context, { itemId });
    },

    async moveItem(actor, workspaceId, itemId, req) {
      const context = subjectContext(actor, workspaceId);
      // Moving or copying never widens who can see a value.
      const visibility = await moveVisibility(
        context,
        itemId,
        req.targetVaultId,
        req.mode,
        viewerOf(actor),
      );
      const crossed = await moveAcrossProviders({
        context,
        providerWrites: providerWriteDeps(actor, workspaceId),
        itemId,
        targetVaultId: req.targetVaultId,
        mode: req.mode,
        newName: req.newName,
        createdBy: createdByKind(actor),
        hidden: visibility.hidden,
      });
      if (crossed) return await present(actor, workspaceId, crossed);
      return await present(
        actor,
        workspaceId,
        await moveVaultItem(deps.db, context, {
          itemId,
          targetVaultId: req.targetVaultId,
          mode: req.mode,
          ...(req.newName !== undefined ? { newName: req.newName } : {}),
          ...(visibility.useOnly ? { useOnly: true as const } : {}),
        }),
      );
    },

    async revealField(actor, workspaceId, fieldId, req) {
      const context = subjectContext(actor, workspaceId);
      // Checked before the audited read: a refused reveal reads nothing.
      if (req.itemId === undefined) {
        throw new VaultError("vault_field_not_found", "field not found", { fieldId });
      }
      const item = await getVaultItem(deps.db, context, { itemId: req.itemId });
      if (!item.fields.some((field) => field.id === fieldId)) {
        throw new VaultError("vault_field_not_found", "field not found", { fieldId });
      }
      await assertRevealable(context, item, viewerOf(actor));
      const read = await readVaultFieldCiphertext(deps.db, context, {
        fieldId,
        ...(req.version !== undefined ? { version: req.version } : {}),
        purpose: "reveal",
        metadata: { viaApiKey: vaultActorIsApiKey(actor) },
      });
      if (read.itemId !== req.itemId) {
        throw new VaultError("vault_field_not_found", "field not found", { fieldId });
      }
      return await revealFromCiphertext(read);
    },

    async listFieldVersions(actor, workspaceId, fieldId) {
      return await listVaultFieldVersions(deps.db, subjectContext(actor, workspaceId), { fieldId });
    },

    async restoreFieldVersion(actor, workspaceId, itemId, fieldId, version) {
      const context = subjectContext(actor, workspaceId);
      const existing = await getVaultItem(deps.db, context, { itemId });
      if (existing.vaultSource !== "opengeni") {
        refuseProviderOperation(
          await getVault(deps.db, context, { vaultId: existing.vaultId }),
          "restoreFieldHistory",
        );
      }
      const field = existing.fields.find((candidate) => candidate.id === fieldId);
      if (!field) throw new VaultError("vault_field_not_found", "field not found", { fieldId });
      return await present(
        actor,
        workspaceId,
        await upsertVaultItem(deps.db, context, {
          itemId,
          createdByKind: createdByKind(actor),
          fields: [{ fieldId, name: field.name, restoreVersion: version }],
        }),
      );
    },

    async sessionSecrets(actor, workspaceId, sessionId) {
      const row = await getSessionSecretsView(deps.db, subjectContext(actor, workspaceId), {
        sessionId,
      });
      return toSessionView(
        row,
        authorityOf(actor),
        await sessionCapabilityEnabled(workspaceId, sessionId),
      );
    },

    async setSessionPolicy(actor, workspaceId, sessionId, policy) {
      const row = await setSessionVaultPolicy(deps.db, subjectContext(actor, workspaceId), {
        sessionId,
        policy,
      });
      return toSessionView(
        row,
        authorityOf(actor),
        await sessionCapabilityEnabled(workspaceId, sessionId),
      );
    },

    async searchForAgent(principal, input) {
      const context = principalContext(principal);
      let reachable = await listVaultsForSubject(deps.db, context, {
        workspaceId: principal.workspaceId,
      });
      let scoped: VaultRow[] =
        input.vault !== undefined ? [agentVaultFrom(reachable, input.vault)] : reachable;
      // Items added straight in a connected provider (1Password) appear here
      // without anyone pressing Sync: stale mirrors in the search's scope
      // refresh before the scan. `refresh` (first page only) re-lists them and
      // bypasses provider caches for later reads, never an active rate limit.
      let refreshing = new Set<string>();
      const connected = scoped.filter((vault) => vault.source !== "opengeni");
      if (deps.providers && connected.length > 0) {
        const report = await refreshLinkedVaults({
          db: deps.db,
          encryptionKey: deps.encryptionKey,
          context,
          vaults: connected,
          providers: deps.providers,
          maxAgeMs: LINKED_VAULT_SEARCH_MAX_AGE_MS,
          ...(input.refresh && input.cursor === undefined ? { force: true } : {}),
        });
        refreshing = new Set(report.pending);
        if (
          report.outcomes.some((outcome) => outcome.state === "done" || outcome.state === "failed")
        ) {
          reachable = await listVaultsForSubject(deps.db, context, {
            workspaceId: principal.workspaceId,
          });
          scoped = scoped.map((vault) => reachable.find((row) => row.id === vault.id) ?? vault);
        }
      }
      // Every page says which connected sources were checked, so an empty or
      // short result is never mistaken for proof that a secret does not exist.
      const checkedAt = new Date();
      const freshnessOf = (vault: VaultRow) =>
        providerVaultFreshness(vault, checkedAt, { refreshing: refreshing.has(vault.id) });
      const sources = scoped.flatMap((vault) => {
        const freshness = freshnessOf(vault);
        return freshness ? [{ vaultId: vault.id, freshness }] : [];
      });
      const complete = sources.every((source) => source.freshness.state === "current");
      const byTier = (vaults: VaultRow[]) =>
        [...vaults].sort(
          (left, right) => left.tier - right.tier || left.name.localeCompare(right.name),
        );
      const vaults = byTier(scoped);
      const limit = input.limit ?? 20;
      const filters = agentSearchFilterKey(input);
      // Resume exactly after the last item the previous page examined.
      let startIndex = 0;
      let startAfter: string | null = null;
      if (input.cursor !== undefined) {
        const cursor = decodeAgentSearchCursor(input.cursor);
        const index =
          cursor && cursor.f === filters ? vaults.findIndex((vault) => vault.id === cursor.v) : -1;
        if (!cursor || index < 0) {
          throw new VaultError(
            "secret_search_cursor_invalid",
            "the cursor belongs to a different search or a vault you can no longer reach; search again without it",
          );
        }
        startIndex = index;
        startAfter = cursor.c;
      }
      const website = input.website?.trim().toLowerCase();
      const hostOf = (value: string) => {
        try {
          return new URL(value.includes("://") ? value : `https://${value}`).hostname.replace(
            /^www\./,
            "",
          );
        } catch {
          return value.toLowerCase();
        }
      };
      const wantedHost = website ? hostOf(website) : null;
      const matchesWebsite = (row: VaultItemRow) =>
        wantedHost === null ||
        row.websites.some((site) => {
          const host = hostOf(site);
          return (
            host === wantedHost ||
            wantedHost.endsWith(`.${host}`) ||
            host.endsWith(`.${wantedHost}`)
          );
        });
      const items: SecretSearchOutput["items"] = [];
      let scanned = 0;
      let next: AgentSearchCursor | null = null;
      search: for (let index = startIndex; index < vaults.length; index++) {
        const vault = vaults[index]!;
        let after = index === startIndex ? startAfter : null;
        for (;;) {
          const page = await listVaultItems(deps.db, context, {
            vaultId: vault.id,
            ...(input.query !== undefined ? { q: input.query } : {}),
            ...(input.type !== undefined ? { type: input.type } : {}),
            ...(after !== null ? { cursor: after } : {}),
            limit: Math.min(200, VAULT_LIMITS.searchScanMax - scanned),
          });
          for (const [position, row] of page.items.entries()) {
            scanned++;
            after = vaultItemCursor(row);
            if (matchesWebsite(row)) items.push(agentSearchResult(vault, row));
            if (items.length < limit && scanned < VAULT_LIMITS.searchScanMax) continue;
            const pageHasMore = position < page.items.length - 1 || page.nextCursor !== null;
            if (pageHasMore) next = { f: filters, v: vault.id, c: after };
            else if (index < vaults.length - 1)
              next = { f: filters, v: vaults[index + 1]!.id, c: null };
            break search;
          }
          if (page.nextCursor === null) break;
        }
      }
      return {
        items,
        truncated: next !== null,
        nextCursor: next === null ? null : encodeAgentSearchCursor(next),
        ...(input.cursor === undefined
          ? {
              vaults: byTier(reachable).map((vault) => {
                const freshness = freshnessOf(vault);
                return {
                  id: vault.id,
                  name: vault.name,
                  ownerKind: vault.ownerKind,
                  source: vault.source,
                  mode: vault.mode,
                  itemCount: vault.itemCount,
                  ...(freshness ? { freshness } : {}),
                };
              }),
            }
          : {}),
        complete,
        sources,
      };

      function agentSearchResult(vault: VaultRow, row: VaultItemRow) {
        const summary = toVaultItemSummary(row, key());
        return {
          vault: {
            id: vault.id,
            name: vault.name,
            ownerKind: vault.ownerKind,
            source: vault.source,
            mode: vault.mode,
          },
          item: {
            id: row.id,
            name: row.name,
            type: row.type,
            category: row.category ?? null,
            websites: row.websites,
            username: summary.username,
            hasTotp: summary.hasTotp,
            hasPasskey: summary.hasPasskey,
            expiresAt: row.expiresAt,
          },
          fields: row.fields.map((field) => ({ name: field.name, kind: field.kind })),
          references: summary.references,
        };
      }
    },

    async saveForAgent(principal, input, grant) {
      const context = principalContext(principal);
      const canChangeShared = mayChangeEveryReachableVault(grant);
      if (!canChangeShared && input.vault === undefined && input.saveTo === "workspace")
        throw ownLoginsOnly();
      const { vault, existing, chosen } = await saveTarget(
        context,
        await agentSaveVault(principal, input, canChangeShared),
        input,
      );
      if (!canChangeShared && vault.ownerKind !== "task" && !isOwnVault(vault))
        throw ownLoginsOnly();
      if (input.mode === "create" && existing) {
        throw new VaultError(
          "vault_item_name_conflict",
          `${vault.name} already has an item named ${input.item}`,
        );
      }
      if (input.mode === "update" && !existing) {
        throw new VaultError(
          "vault_item_not_found",
          `${vault.name} has no item named ${input.item}`,
        );
      }
      if (existing) await requireAgentItemChange(principal, grant, existing.id);
      const fullExisting = existing
        ? await getVaultItem(deps.db, context, { itemId: existing.id })
        : null;
      const fields: FieldSource[] = [...(input.fields ?? [])];
      if (input.username !== undefined) {
        fields.unshift({ name: "username", kind: "text", value: input.username });
      }
      const generated: string[] = [];
      if (vault.source !== "opengeni") {
        // W5: secret_save into a read-write connected vault writes through its provider.
        const itemId = await writeProviderVaultItem(
          {
            db: deps.db,
            context,
            providers: deps.providers ?? EMPTY_VAULT_PROVIDER_REGISTRY,
            encryptionKey: deps.encryptionKey,
            resolveReference: (raw) => resolveTextReference(principal, raw, "secret_save"),
          },
          {
            vault,
            existing: fullExisting
              ? {
                  itemId: fullExisting.id,
                  name: fullExisting.name,
                  type: fullExisting.type,
                  category: fullExisting.category,
                  websites: fullExisting.websites,
                  fields: fullExisting.fields,
                }
              : null,
            change: {
              ...(existing ? {} : { type: input.type, name: input.item }),
              ...(input.category !== undefined ? { category: input.category } : {}),
              ...(input.websites !== undefined ? { websites: input.websites } : {}),
              fields,
            },
            generated,
          },
        ).catch((error: unknown) => {
          if (!chosen || !isVaultError(error) || !CHOSEN_VAULT_UNUSABLE.has(error.code))
            throw error;
          throw chosenVaultUnusable(vault.name, error.message, error);
        });
        const saved = await getVaultItem(deps.db, context, { itemId });
        return {
          item: toVaultItemSummary(saved, key()),
          references: vaultItemReferences(saved),
          generatedFields: generated,
        };
      }
      const write = await itemWrite(
        {
          ...(existing ? {} : { type: input.type, name: input.item }),
          ...(input.category !== undefined ? { category: input.category } : {}),
          ...(input.websites !== undefined ? { websites: input.websites } : {}),
          fields,
        },
        fullExisting,
        (raw) => resolveTextReference(principal, raw, "secret_save"),
        "agent",
        generated,
      );
      const row = await upsertVaultItem(
        deps.db,
        context,
        fullExisting
          ? { ...write, chatOrigin: "secret_save", itemId: fullExisting.id }
          : { ...write, chatOrigin: "secret_save", vaultId: vault.id, mode: "create" },
      );
      const summary = toVaultItemSummary(row, key());
      return { item: summary, references: vaultItemReferences(row), generatedFields: generated };
    },

    async savePasskeyInChosenVault(principal, input) {
      const context = principalContext(principal);
      let choice: DefaultVaultRow["newSecretsVault"];
      try {
        const own = await ensureDefaultVault(deps.db, context, {
          workspaceId: principal.workspaceId,
          ownerKind: "user",
        });
        choice = own.newSecretsVault;
      } catch (error) {
        // No acting person has chosen anything.
        if (isVaultError(error)) return { status: "not_chosen" };
        throw error;
      }
      if (!choice) return { status: "not_chosen" };
      const refused = (reason: string) => ({
        status: "refused" as const,
        vaultName: choice.name,
        reason: reason.replace(/\.$/u, ""),
      });
      if (!choice.reachable) return refused(chosenVaultOutOfReach(choice));
      try {
        const vault = await getVault(deps.db, context, { vaultId: choice.id });
        const providerWrites: ProviderWriteDeps = {
          db: deps.db,
          context,
          providers: deps.providers ?? EMPTY_VAULT_PROVIDER_REGISTRY,
          encryptionKey: deps.encryptionKey,
          resolveReference: (raw) => resolveTextReference(principal, raw, "browser_passkey"),
        };
        if (!(await passkeyVaultProvider(providerWrites, vault))) return { status: "not_chosen" };
        const reason = await input.unusableHere();
        if (reason) return refused(reason);
        const saved = await saveProviderPasskey(providerWrites, {
          vault,
          passkey: input.passkey,
          name: input.name,
          websites: input.websites,
        });
        return { status: "saved", itemId: saved.status === "listed" ? saved.itemId : null };
      } catch (error) {
        return refused(isVaultError(error) ? error.message : "saving the passkey there failed");
      }
    },

    async confirmConnectedPasskey(principal, { itemId, passkey }) {
      const context = principalContext(principal);
      const { vaultId } = await getVaultItem(deps.db, context, { itemId });
      const vault = await getVault(deps.db, context, { vaultId });
      const { providerItemRef } = await getProviderVaultItemRef(deps.db, context, {
        vaultId,
        itemId,
      });
      await confirmProviderPasskey(
        {
          db: deps.db,
          context,
          providers: deps.providers ?? EMPTY_VAULT_PROVIDER_REGISTRY,
          encryptionKey: deps.encryptionKey,
          resolveReference: (raw) => resolveTextReference(principal, raw, "browser_passkey"),
        },
        { vault, itemRef: providerItemRef, passkey },
      );
    },

    async moveForAgent(principal, input, grant) {
      const context = principalContext(principal);
      const target = await agentItemByReference(principal, input.reference, { wholeItem: true });
      const vault = await agentVault(principal, input.toVault);
      if (!mayChangeEveryReachableVault(grant) && !isOwnVault(vault)) throw ownLoginsOnly();
      await requireAgentItemChange(principal, grant, target.itemId);
      const visibility = await moveVisibility(
        context,
        target.itemId,
        vault.id,
        input.mode ?? "move",
        await principalViewer(principal, target.actingSubjectId),
      );
      const crossed = await moveAcrossProviders({
        context,
        providerWrites: {
          db: deps.db,
          context,
          providers: deps.providers ?? EMPTY_VAULT_PROVIDER_REGISTRY,
          resolveReference: (raw) => resolveTextReference(principal, raw, "secret_move"),
        },
        itemId: target.itemId,
        targetVaultId: vault.id,
        mode: input.mode ?? "move",
        newName: input.newName,
        createdBy: "agent",
        hidden: visibility.hidden,
      });
      if (crossed) {
        return {
          item: toVaultItemSummary(crossed, key()),
          references: vaultItemReferences(crossed),
        };
      }
      const row = await moveVaultItem(deps.db, context, {
        itemId: target.itemId,
        targetVaultId: vault.id,
        mode: input.mode ?? "move",
        ...(input.newName !== undefined ? { newName: input.newName } : {}),
        ...(visibility.useOnly ? { useOnly: true as const } : {}),
      });
      return { item: toVaultItemSummary(row, key()), references: vaultItemReferences(row) };
    },

    async deleteForAgent(principal, input, grant) {
      const context = principalContext(principal);
      const { reference, candidates, meta } = await agentReferenceCandidates(
        principal,
        input.reference,
      );
      const outcome = chooseSecretCandidate(reference, candidates, meta, { wholeItem: true });
      if ("failure" in outcome) {
        // Erase asked for an item this chat created and archived already: say
        // so, instead of not found. Archiving an archived item changes
        // nothing; it only reports whether this chat created it.
        if (input.erase && principal.kind === "attempt" && outcome.failure.code === "not_found") {
          const archived = new Set(
            candidates
              .filter((candidate) => candidate.archived && candidate.source === "opengeni")
              .map((candidate) => candidate.itemId),
          );
          for (const itemId of archived) {
            const row = await archiveVaultItem(deps.db, context, { itemId }).catch(() => null);
            if (row?.createdInThisChat && row.archivedAt !== null) {
              return secretDeleteAlreadyArchived(row.name);
            }
          }
        }
        throw new SecretReferenceError([outcome.failure], null);
      }
      const target = outcome.candidate;
      await requireAgentItemChange(principal, grant, target.itemId);
      const current = await getVaultItem(deps.db, context, { itemId: target.itemId });
      if (current.vaultSource !== "opengeni") {
        const vault = await getVault(deps.db, context, { vaultId: current.vaultId });
        const { archiveKind } = await archiveProviderVaultItem(
          {
            db: deps.db,
            context,
            providers: deps.providers ?? EMPTY_VAULT_PROVIDER_REGISTRY,
            resolveReference: (raw) => resolveTextReference(principal, raw, "secret_delete"),
          },
          { vault, itemId: target.itemId },
        );
        const place = `the ${archiveKind === "trash" ? "trash" : "archive"} in ${vault.name}'s provider; it reappears here after the next sync`;
        // Connected vaults never get chat origins, so they are never erased.
        return input.erase
          ? secretDeleteNotErased(current.name, place)
          : secretDeleteArchived(current.name, place);
      }
      // Only when asked, and the database decides: only this chat's own,
      // untouched item is erased. Any refusal (also an older routine that
      // refuses every agent) archives instead.
      if (input.erase && principal.kind === "attempt") {
        // References an earlier release stored for later were never noted;
        // note them now, so such an item is archived instead. If that fails,
        // archive too: never erase what may still be needed.
        const noted = await noteSecretReferencesSavedSinceItemCreated(deps.db, context, {
          accountId: principal.accountId,
          workspaceId: principal.workspaceId,
          item: current,
        }).then(
          () => true,
          () => false,
        );
        if (noted) {
          try {
            await deleteVaultItemPermanently(deps.db, context, { itemId: target.itemId });
            return secretDeleteErased(current.name);
          } catch (error) {
            if (!isVaultError(error) || error.code !== "vault_permission_denied") throw error;
          }
        } else {
          const row = await archiveVaultItem(deps.db, context, { itemId: target.itemId });
          return secretDeleteUnconfirmed(row.name);
        }
      }
      const row = await archiveVaultItem(deps.db, context, {
        itemId: target.itemId,
      });
      return input.erase
        ? secretDeleteNotErased(row.name)
        : secretDeleteArchived(row.name, "the vault's archived items");
    },

    async readForAgent(principal, input, permissions) {
      if (!permissions.includes("secrets:read")) {
        throw new VaultError(
          "vault_permission_denied",
          "reading plaintext needs the secrets:read permission; use references instead",
        );
      }
      const target = await agentItemByReference(principal, input.reference);
      if (target.fieldId === null) {
        throw new VaultError("vault_field_not_found", "the reference names no field");
      }
      // Never more than the person the agent acts for could see themselves.
      await assertRevealable(
        principalContext(principal),
        await getVaultItem(deps.db, principalContext(principal), { itemId: target.itemId }),
        await principalViewer(principal, target.actingSubjectId),
      );
      // A value that needs the person's approval for each use never reaches
      // an agent's context, approved or not.
      if (principal.kind !== "human") {
        const fieldKey = secretNameKey(target.fieldName ?? "");
        const rules = await listSecretApprovalRules(
          deps.db,
          { accountId: principal.accountId, workspaceId: principal.workspaceId },
          [target.itemId],
        );
        if (rules.some((rule) => rule.fieldKey === "" || rule.fieldKey === fieldKey)) {
          throw new VaultError(
            "vault_permission_denied",
            "this secret needs the person's approval for each use, so its value is never shown to an agent; use its reference where the value is needed",
          );
        }
      }
      const read = await readVaultFieldCiphertext(deps.db, principalContext(principal), {
        fieldId: target.fieldId,
        ...(input.version !== undefined
          ? { version: input.version }
          : target.version !== null
            ? { version: target.version }
            : {}),
        purpose: "agent_read",
        metadata: { reference: input.reference },
      });
      return await revealFromCiphertext(read);
    },
  };
}

/** A hosted passkey item as a password manager takes it. */
function hostedPasskey(item: VaultItemRow, fields: readonly FieldSource[]): RegisteredPasskey {
  const value = (name: (typeof PASSKEY_FIELD_NAMES)[number]) =>
    fields.find((field) => secretNameKey(field.name) === secretNameKey(name))?.value || null;
  const rpId = value("rpId");
  const credentialId = value("credentialId");
  const privateKey = value("privateKey");
  if (!rpId || !credentialId || !privateKey) {
    throw new VaultError("vault_field_not_found", `${item.name} lacks a part of its passkey`, {
      itemId: item.id,
    });
  }
  const userName = value("userName");
  return {
    rpId,
    credentialId,
    privateKey,
    userHandle: value("userHandle"),
    userName,
    userDisplayName: userName,
    signCount: Number(item.passkeySignCount ?? 0),
    backupEligibility: value("backupEligibility") === "true",
    backupState: value("backupState") === "true",
  };
}

/** Position of an agent search: the vault it stopped in, the item it examined
 * last there (exclusive), and the filters it was made for. */
type AgentSearchCursor = { f: string; v: string; c: string | null };

function agentSearchFilterKey(input: SecretSearchInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.query ?? null,
        input.website ?? null,
        input.type ?? null,
        input.vault ?? null,
      ]),
    )
    .digest("base64url")
    .slice(0, 16);
}

function encodeAgentSearchCursor(cursor: AgentSearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeAgentSearchCursor(raw: string): AgentSearchCursor | null {
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (
      typeof value === "object" &&
      value !== null &&
      typeof (value as AgentSearchCursor).f === "string" &&
      typeof (value as AgentSearchCursor).v === "string" &&
      ((value as AgentSearchCursor).c === null ||
        typeof (value as AgentSearchCursor).c === "string")
    ) {
      return value as AgentSearchCursor;
    }
  } catch {
    // Not a cursor this service issued.
  }
  return null;
}
