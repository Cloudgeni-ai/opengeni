/**
 * The vault-backed `InteractionSecretsPort` (design §10B.4, Q-32, D20): the
 * real secret resolver for agent Browser and Computer actions, and passkey
 * items for the session's virtual authenticators: hosted passkey items, and
 * logins in connected password managers that hold a passkey (read live from
 * the provider, never stored here).
 */
import {
  createProviderCallBudget,
  cutText,
  type ProviderPasskey,
  type VaultProviderRegistry,
} from "@opengeni/vaults";
import {
  type BrowserPasskeyCredential,
  type BrowserPasskeyCredentialMaterial,
  PASSKEY_FIELD_NAMES,
  PASSKEY_WHY_HERE_FIELD,
  type SecretPrincipal,
  type SecretResolver,
  secretNameKey,
} from "@opengeni/contracts";
import {
  createSecretResolver,
  createVaultService,
  toVaultItem,
  type VaultService,
} from "@opengeni/core";
import {
  archiveVaultItem,
  type Database,
  decryptEnvironmentValue,
  ensureDefaultVault,
  getProviderVaultItemRef,
  getProviderVaultItemRefs,
  getProviderVaultSyncTarget,
  getSession,
  getVaultItem,
  getVaultItems,
  isVaultError,
  leaseVaultPasskeys,
  loadVaultPasskeys,
  listSecretApprovalRules,
  listVaultItems,
  readVaultFieldCiphertexts,
  releaseVaultPasskeyLeases,
  resolveSecretReferenceCandidates,
  updatePasskeySignCount,
  type ProviderVaultItemRefRow,
  type ProviderVaultSyncTargetRow,
  type VaultItemRow,
  type VaultPasskeyLoadMark,
} from "@opengeni/db";
import type {
  AttemptSecretPrincipal,
  InteractionPasskeyStore,
  InteractionSecretsPort,
  PasskeyLease,
} from "./interaction-secrets";
import { errorMessage } from "@opengeni/contracts/values";

const CAPABILITY_CACHE_MS = 30_000;
const CAPABILITY_CACHE_LIMIT = 512;
const HOLDER_PRINCIPALS_LIMIT = 1_024;
/** Provider reads one lease may make: one per connected login with a passkey. */
const PROVIDER_PASSKEY_READS_PER_LEASE = 32;
/** A browser keeps passkeys from a connected password manager at most this long
 * after they were read there: nothing here tells when they change there. */
export const CONNECTED_PASSKEY_MAX_AGE_MS = 60_000;
/** Raise it when what is loaded from the same rows changes, so that no browser
 * keeps a set an earlier release loaded. */
const PASSKEY_TAG_VERSION = "1";

type PasskeyFieldName = (typeof PASSKEY_FIELD_NAMES)[number];

const PASSKEY_FIELD_KEYS: ReadonlySet<string> = new Set(PASSKEY_FIELD_NAMES.map(secretNameKey));

/** Why a leased item's passkey was not loaded into the browser. */
export type PasskeyLeaseSkipReason =
  /** A person must approve each use of the whole item (or of the passkey's own fields). */
  | "approval_required"
  /** Secrets are turned off for this chat. */
  | "secrets_disabled"
  /** Withdrawn, archived or put under approval while a password manager was read. */
  | "no_longer_allowed"
  /** No connected password manager is reachable from here. */
  | "provider_unavailable"
  /** The item's password manager cannot read passkeys. */
  | "provider_cannot_read_passkeys"
  /** Reading the passkey from the password manager failed. */
  | "provider_read_failed"
  /** The password manager no longer returns a passkey for the item. */
  | "provider_returned_no_passkeys"
  /** A hosted passkey item lacks its rpId, credentialId or privateKey. */
  | "incomplete_passkey";

/**
 * Whether approval rules keep an item's passkey out of the browser. A rule on
 * the whole item does. A rule on one field does only when the passkey uses
 * that field: a hosted passkey item is made of its passkey fields, while a
 * connected login's passkey is read from its password manager and uses none
 * of the login's fields, so asking before its password is used leaves the
 * passkey usable.
 */
function passkeyNeedsApproval(ruleFieldKeys: readonly string[], connected: boolean): boolean {
  return ruleFieldKeys.some((key) => key === "" || (!connected && PASSKEY_FIELD_KEYS.has(key)));
}

function fieldKey(name: string): string {
  return name.toLowerCase();
}

function isConnectedPasskeyItem(row: VaultItemRow): boolean {
  return row.vaultSource !== "opengeni" && (row.providerPasskeys?.length ?? 0) > 0;
}

function usablePasskeyRows(
  rows: readonly VaultItemRow[],
  ruleFieldKeys: ReadonlyMap<string, readonly string[]>,
): VaultItemRow[] {
  return rows.filter(
    (row) => !passkeyNeedsApproval(ruleFieldKeys.get(row.id) ?? [], isConnectedPasskeyItem(row)),
  );
}

/** Where a connected vault's passkeys are read. */
type PasskeyVaultTarget = Pick<
  ProviderVaultSyncTargetRow,
  "source" | "mode" | "providerConnectionId" | "providerVaultRef" | "providerCacheEpoch"
>;

/** What one load is made of. */
type PasskeySource = {
  rows: VaultItemRow[];
  ruleFieldKeys: ReadonlyMap<string, readonly string[]>;
  /** Marks the set these rows make; null when nothing vouches for it. */
  tag: string | null;
  secretsEnabled(): Promise<boolean>;
  /** The items the principal may still use, worked out afresh, and whether
   * anything this load is made of changed meanwhile. */
  usableNow(): Promise<{ itemIds: ReadonlySet<string>; changed: boolean }>;
  registry(): Promise<VaultProviderRegistry | null>;
  /** The vault a connected item is read from; undefined to look it up. */
  vaultTarget(row: VaultItemRow): PasskeyVaultTarget | undefined;
  itemRef(row: VaultItemRow): Promise<Pick<ProviderVaultItemRefRow, "providerItemRef">>;
};

/** The fields of a hosted passkey item that make up its passkey. */
function passkeyFields(row: VaultItemRow) {
  return PASSKEY_FIELD_NAMES.flatMap((name) => {
    const field = row.fields.find((candidate) => fieldKey(candidate.name) === fieldKey(name));
    return field ? [{ name, field }] : [];
  });
}

/** `/`, `{`, `}`, `#` and `\` are not allowed in vault names. */
function safeName(value: string): string {
  return value.replace(/[/{}#\\\p{Cc}]/gu, "-").trim();
}

export function passkeyItemName(credential: BrowserPasskeyCredentialMaterial): string {
  const user = credential.userName?.trim() || credential.userDisplayName?.trim() || null;
  return safeName(
    user ? `${credential.rpId} passkey for ${user}` : `${credential.rpId} passkey`,
  ).slice(0, 180);
}

/** What the acting agent is told, once, about a passkey kept outside the chosen vault. */
export function passkeyKeptHereNotice(input: {
  rpId: string;
  item: string;
  vault: string;
  whyHere: string;
}): string {
  return `The passkey just registered for ${input.rpId} is saved as "${input.item}" in ${input.vault}. ${input.whyHere} It works in this browser as it is. Tell the person where it is; secret_move moves it once that vault can take it.`;
}

const WHY_HERE_MAX_CHARS = 400;

function passkeyWebsites(credential: { rpId: string }, origin: string | null): string[] {
  return [origin ?? `https://${credential.rpId}`];
}

function whyHereText(vaultName: string, reason: string): string {
  return cutText(
    `New secrets go to ${vaultName}, but it didn't take this passkey: ${reason}.`,
    WHY_HERE_MAX_CHARS,
  );
}

/** base64url without padding, whichever base64 spelling came in. */
function base64url(value: string): string {
  return value.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/** A loaded set's tag: what it was loaded from and when, no part of a passkey. */
function passkeySetTag({ fingerprint, readAtMs }: VaultPasskeyLoadMark): string {
  return `${PASSKEY_TAG_VERSION}.${readAtMs}.${fingerprint}`;
}

function parsePasskeySetTag(tag: string | null): VaultPasskeyLoadMark | null {
  const [version, readAt, fingerprint, ...rest] = (tag ?? "").split(".");
  if (version !== PASSKEY_TAG_VERSION || !readAt || !fingerprint || rest.length > 0) return null;
  const readAtMs = Number(readAt);
  return Number.isSafeInteger(readAtMs) ? { fingerprint, readAtMs } : null;
}

function clampSignCount(value: number): number {
  return Math.max(0, Math.min(0xffff_ffff, Math.trunc(Number.isFinite(value) ? value : 0)));
}

export function createVaultInteractionSecretsPort(deps: {
  db: Database;
  /** The variable-set envelope key; null fails value reads like the vault API. */
  encryptionKey: Uint8Array | null;
  /** Defaults to a service over the same database and key. */
  vaultService?: VaultService;
  /** Connected vaults (1Password, host) for a workspace's acting subject. */
  providersFor?: (
    workspaceId: string,
    subjectId: string | null,
    principal?: AttemptSecretPrincipal,
  ) => VaultProviderRegistry;
  /** Diagnostics: each lease's outcome (passkeys loaded, items skipped and
   * why) and connected passkeys that could not be read or updated. */
  log?: (event: string, fields: Record<string, unknown>) => void;
}): InteractionSecretsPort {
  const encryptionKey = deps.encryptionKey;
  let service = deps.vaultService ?? null;
  const vaults = (): VaultService =>
    (service ??= createVaultService({ db: deps.db, encryptionKey }));
  const capabilities = new Map<string, { enabled: boolean; at: number }>();
  /** Lease holders to the principal that leased, so a release can be scoped. */
  const holders = new Map<string, AttemptSecretPrincipal>();

  async function secretsEnabled(principal: AttemptSecretPrincipal): Promise<boolean> {
    const cached = capabilities.get(principal.sessionId);
    if (cached && Date.now() - cached.at < CAPABILITY_CACHE_MS) return cached.enabled;
    const session = await getSession(deps.db, principal.workspaceId, principal.sessionId);
    const enabled = session?.agent?.capabilities.secrets ?? true;
    capabilities.delete(principal.sessionId);
    capabilities.set(principal.sessionId, { enabled, at: Date.now() });
    while (capabilities.size > CAPABILITY_CACHE_LIMIT) {
      capabilities.delete(capabilities.keys().next().value!);
    }
    return enabled;
  }

  function context(principal: SecretPrincipal) {
    return { kind: "principal" as const, principal };
  }

  function requireKey(): Uint8Array {
    if (!encryptionKey) throw new Error("vault encryption key is not configured");
    return encryptionKey;
  }

  /** The stored values that hosted passkeys' items do not carry themselves, by
   * field, read together, and whether they are all the versions the rows name. */
  async function storedPasskeyFields(
    principal: AttemptSecretPrincipal,
    rows: readonly VaultItemRow[],
  ): Promise<{ values: Map<string, string | null>; asListed: boolean }> {
    const fields = rows.flatMap((row) =>
      passkeyFields(row)
        .filter(({ field }) => (field.valueEncrypted ?? null) === null)
        .map(({ field }) => field),
    );
    const fieldIds = fields.map(({ id }) => id);
    const read = await readVaultFieldCiphertexts(deps.db, context(principal), {
      fieldIds,
      purpose: "internal",
      metadata: { surface: "browser", use: "passkey_load" },
    });
    return {
      values: new Map(fieldIds.map((fieldId, index) => [fieldId, read[index]!.valueEncrypted])),
      asListed: fields.every(
        ({ currentVersion }, index) => read[index]!.version === currentVersion,
      ),
    };
  }

  function credentialFromItem(
    row: VaultItemRow,
    storedFields: ReadonlyMap<string, string | null>,
  ): BrowserPasskeyCredential | null {
    const values = new Map<PasskeyFieldName, string>();
    for (const { name, field } of passkeyFields(row)) {
      const stored = field.valueEncrypted ?? storedFields.get(field.id) ?? null;
      if (stored !== null) values.set(name, decryptEnvironmentValue(requireKey(), stored));
    }
    const rpId = values.get("rpId");
    const credentialId = values.get("credentialId");
    const privateKey = values.get("privateKey");
    if (!rpId || !credentialId || !privateKey) return null;
    return {
      itemId: row.id,
      rpId,
      credentialId,
      userHandle: values.get("userHandle") || null,
      userName: values.get("userName") || null,
      userDisplayName: null,
      privateKey,
      signCount: clampSignCount(Number(row.passkeySignCount ?? 0)),
      ...(values.has("backupEligibility")
        ? { backupEligibility: values.get("backupEligibility") === "true" }
        : {}),
      ...(values.has("backupState") ? { backupState: values.get("backupState") === "true" } : {}),
    };
  }

  /**
   * The provider registry for the person this attempt acts for: a personal
   * password manager connection belongs to them.
   */
  async function providerRegistry(
    principal: AttemptSecretPrincipal,
    known?: { subjectId: string | null },
  ): Promise<VaultProviderRegistry | null> {
    if (!deps.providersFor) return null;
    const { subjectId } =
      known ??
      (await resolveSecretReferenceCandidates(deps.db, context(principal), { refs: [] })).meta;
    return deps.providersFor(principal.workspaceId, subjectId, principal);
  }

  /** A connected vault and its provider. */
  async function providerVault(
    principal: AttemptSecretPrincipal,
    vaultId: string,
    registry: VaultProviderRegistry,
    known?: PasskeyVaultTarget,
  ) {
    const target =
      known ?? (await getProviderVaultSyncTarget(deps.db, context(principal), vaultId));
    const provider = await registry.forVault({
      source: target.source,
      providerConnectionId: target.providerConnectionId,
    });
    return { target, provider };
  }

  async function providerItemRef(principal: AttemptSecretPrincipal, row: VaultItemRow) {
    return await getProviderVaultItemRef(deps.db, context(principal), {
      vaultId: row.vaultId,
      itemId: row.id,
    });
  }

  /**
   * Where the password manager keeps each connected item, read together. One
   * refused item fails that read, so then each item reads its own and only the
   * refused one goes without its passkey.
   */
  function providerItemRefs(principal: AttemptSecretPrincipal, rows: readonly VaultItemRow[]) {
    let together: Promise<Map<string, ProviderVaultItemRefRow> | null> | undefined;
    return async (row: VaultItemRow): Promise<ProviderVaultItemRefRow> => {
      together ??= getProviderVaultItemRefs(deps.db, context(principal), {
        items: rows.map(({ vaultId, id }) => ({ vaultId, itemId: id })),
      }).then(
        (refs) => new Map(refs.map((ref) => [ref.itemId, ref])),
        () => null,
      );
      return (await together)?.get(row.id) ?? (await providerItemRef(principal, row));
    };
  }

  /**
   * A connected login's passkeys, read live from its password manager. The
   * sign count is the higher of the provider's and the one recorded here, so
   * it keeps rising when the provider cannot store it.
   */
  async function providerCredentials(
    itemRef: PasskeySource["itemRef"],
    row: VaultItemRow,
    { target, provider }: Awaited<ReturnType<typeof providerVault>>,
    budget: ReturnType<typeof createProviderCallBudget>,
  ): Promise<BrowserPasskeyCredential[] | "provider_cannot_read_passkeys"> {
    if (!provider.readPasskeys) return "provider_cannot_read_passkeys";
    const ref = await itemRef(row);
    const passkeys: ProviderPasskey[] = await provider.readPasskeys(
      {
        connectionId: target.providerConnectionId,
        budget,
        cacheEpoch: target.providerCacheEpoch ?? null,
      },
      target.providerVaultRef,
      ref.providerItemRef,
    );
    const recorded = Number(row.passkeySignCount ?? 0);
    return passkeys.map((passkey) => ({
      itemId: row.id,
      rpId: passkey.rpId,
      credentialId: passkey.credentialId,
      userHandle: passkey.userHandle,
      userName: passkey.userName,
      userDisplayName: passkey.userDisplayName,
      privateKey: passkey.privateKey,
      signCount: clampSignCount(Math.max(passkey.signCount, recorded)),
      ...(passkey.backupEligibility !== undefined
        ? { backupEligibility: passkey.backupEligibility }
        : {}),
      ...(passkey.backupState !== undefined ? { backupState: passkey.backupState } : {}),
    }));
  }

  /** The last lease outcome logged per holder, so an unchanged one logs once. */
  const loggedLeases = new Map<string, string>();

  function logLease(
    holder: string,
    credentials: readonly BrowserPasskeyCredential[],
    skipped: ReadonlyArray<{ itemId: string; reason: PasskeyLeaseSkipReason }>,
  ): void {
    if (!deps.log) return;
    const fields = {
      holder,
      loaded: credentials.map(({ itemId, rpId }) => ({ itemId, rpId })),
      skipped,
    };
    const outcome = JSON.stringify(fields);
    if (loggedLeases.get(holder) === outcome) return;
    loggedLeases.delete(holder);
    loggedLeases.set(holder, outcome);
    while (loggedLeases.size > HOLDER_PRINCIPALS_LIMIT) {
      loggedLeases.delete(loggedLeases.keys().next().value!);
    }
    deps.log("browser.passkey.leased", fields);
  }

  /** Leases the passkeys the principal may use, with their approval rules. */
  async function leasePasskeyItems(
    principal: AttemptSecretPrincipal,
    holder: string,
    ttlSeconds: number,
  ): Promise<{ itemIds: string[]; ruleFieldKeys: Map<string, string[]> }> {
    const itemIds = await leaseVaultPasskeys(deps.db, context(principal), { holder, ttlSeconds });
    const ruleFieldKeys = new Map<string, string[]>();
    for (const rule of await listSecretApprovalRules(
      deps.db,
      { accountId: principal.accountId, workspaceId: principal.workspaceId },
      itemIds,
    )) {
      const group = ruleFieldKeys.get(rule.itemId);
      if (group) group.push(rule.fieldKey);
      else ruleFieldKeys.set(rule.itemId, [rule.fieldKey]);
    }
    return { itemIds, ruleFieldKeys };
  }

  /** The items a load reads one by one, as before the database offers them in
   * one call with their fingerprint. */
  async function separatePasskeySource(
    principal: AttemptSecretPrincipal,
    holder: string,
    ttlSeconds: number,
  ): Promise<PasskeySource> {
    const { itemIds, ruleFieldKeys } = await leasePasskeyItems(principal, holder, ttlSeconds);
    const rows = await getVaultItems(deps.db, context(principal), { itemIds });
    const usable = usablePasskeyRows(rows, ruleFieldKeys);
    return {
      rows,
      ruleFieldKeys,
      tag: null,
      secretsEnabled: () => secretsEnabled(principal),
      usableNow: async () => {
        const now = await leasePasskeyItems(principal, holder, ttlSeconds);
        const allowed = rows.filter(({ id }) => now.itemIds.includes(id));
        const usableIds = usablePasskeyRows(allowed, now.ruleFieldKeys).map(({ id }) => id);
        return { itemIds: new Set(usableIds), changed: true };
      },
      registry: () => providerRegistry(principal),
      vaultTarget: () => undefined,
      itemRef: providerItemRefs(principal, usable.filter(isConnectedPasskeyItem)),
    };
  }

  /** What a load reads, or null when the set marked `held` is still right. */
  async function passkeySource(
    principal: AttemptSecretPrincipal,
    holder: string,
    ttlSeconds: number,
    held: string | null,
  ): Promise<PasskeySource | null> {
    const loadUnless = (mark: VaultPasskeyLoadMark | null) =>
      loadVaultPasskeys(deps.db, context(principal), {
        holder,
        ttlSeconds,
        held: mark,
        connectedMaxAgeMs: CONNECTED_PASSKEY_MAX_AGE_MS,
      });
    const loaded = await loadUnless(parsePasskeySetTag(held));
    if (loaded === null) return await separatePasskeySource(principal, holder, ttlSeconds);
    const { items } = loaded;
    if (items === null) return null;
    const byItem = new Map(items.map((entry) => [entry.item.id, entry]));
    const rulesOf = (entries: typeof items) =>
      new Map(entries.map(({ item, approvalFieldKeys }) => [item.id, approvalFieldKeys]));
    return {
      rows: items.map(({ item }) => item),
      ruleFieldKeys: rulesOf(items),
      tag: passkeySetTag(loaded),
      // Everything below comes from the statement the fingerprint stands for.
      secretsEnabled: async () => loaded.secretsEnabled,
      // Except this: the same statement again, later.
      usableNow: async () => {
        const now = await loadUnless(loaded);
        if (now === null) {
          return await (await separatePasskeySource(principal, holder, ttlSeconds)).usableNow();
        }
        if (now.items === null) return { itemIds: new Set(now.itemIds), changed: false };
        const itemIds = usablePasskeyRows(
          now.items.map(({ item }) => item),
          rulesOf(now.items),
        )
          .filter((row) => now.secretsEnabled || !isConnectedPasskeyItem(row))
          .map(({ id }) => id);
        return { itemIds: new Set(itemIds), changed: true };
      },
      registry: () => providerRegistry(principal, loaded),
      vaultTarget: (row) => {
        const entry = byItem.get(row.id)!;
        return {
          source: row.vaultSource as PasskeyVaultTarget["source"],
          mode: row.vaultMode,
          providerConnectionId: entry.providerConnectionId,
          // A connected vault always has one.
          providerVaultRef: entry.providerVaultRef!,
          providerCacheEpoch: entry.providerCacheEpoch,
        };
      },
      itemRef: async (row) => {
        const ref = byItem.get(row.id)?.providerItemRef;
        if (!ref) throw new Error("the item has no place in its password manager");
        return { providerItemRef: ref };
      },
    };
  }

  async function leaseUnlessHeld(
    principal: AttemptSecretPrincipal,
    holder: string,
    ttlSeconds: number,
    held: string | null,
  ): Promise<PasskeyLease> {
    holders.delete(holder);
    holders.set(holder, principal);
    while (holders.size > HOLDER_PRINCIPALS_LIMIT) holders.delete(holders.keys().next().value!);
    const source = await passkeySource(principal, holder, ttlSeconds, held);
    if (source === null) return { credentials: null, tag: held };
    const { rows } = source;
    // A passkey that needs a person's approval for each use is never read, nor
    // loaded into a browser, without one.
    const usable = usablePasskeyRows(rows, source.ruleFieldKeys);
    const stored = await storedPasskeyFields(
      principal,
      usable.filter((row) => !isConnectedPasskeyItem(row)),
    );
    let credentials: BrowserPasskeyCredential[] = [];
    const skipped: Array<{ itemId: string; reason: PasskeyLeaseSkipReason }> = [];
    // A set that is short of a passkey because something failed, or that holds
    // a newer value than its tag stands for, is loaded again next time.
    let complete = stored.asListed;
    const skip = (itemId: string, reason: PasskeyLeaseSkipReason) => {
      skipped.push({ itemId, reason });
      if (reason === "provider_unavailable" || reason === "provider_read_failed") complete = false;
    };
    let registry: VaultProviderRegistry | null | undefined;
    // One provider per vault for this lease: its connection is loaded and
    // its account opened once, however many of its items hold a passkey.
    const providerVaults = new Map<string, ReturnType<typeof providerVault>>();
    const budget = createProviderCallBudget(PROVIDER_PASSKEY_READS_PER_LEASE);
    for (const row of rows) {
      const itemId = row.id;
      const connected = isConnectedPasskeyItem(row);
      if (!usable.includes(row)) {
        skip(itemId, "approval_required");
        continue;
      }
      if (connected) {
        if (!(await source.secretsEnabled())) {
          skip(itemId, "secrets_disabled");
          continue;
        }
        try {
          registry ??= await source.registry();
          if (!registry) {
            skip(itemId, "provider_unavailable");
            continue;
          }
          let vault = providerVaults.get(row.vaultId);
          if (!vault) {
            vault = providerVault(principal, row.vaultId, registry, source.vaultTarget(row));
            providerVaults.set(row.vaultId, vault);
            // A failure is this item's alone: the next one opens it again.
            vault.catch(() => providerVaults.delete(row.vaultId));
          }
          const read = await providerCredentials(source.itemRef, row, await vault, budget);
          if (typeof read === "string") skip(itemId, read);
          else if (read.length === 0) skip(itemId, "provider_returned_no_passkeys");
          else credentials.push(...read);
        } catch (error) {
          // One unreachable password manager never blocks the other passkeys.
          deps.log?.("browser.passkey.provider_read_failed", {
            itemId,
            message: errorMessage(error),
          });
          skip(itemId, "provider_read_failed");
        }
        continue;
      }
      const credential = credentialFromItem(row, stored.values);
      if (credential) credentials.push(credential);
      else skip(itemId, "incomplete_passkey");
    }
    // Password managers can be slow. What was withdrawn while they were read
    // is not loaded, and a set that changed meanwhile is loaded again next time.
    if (registry) {
      const now = await source.usableNow();
      if (now.changed) complete = false;
      const withdrawn = new Set(
        credentials.map(({ itemId }) => itemId).filter((itemId) => !now.itemIds.has(itemId)),
      );
      for (const itemId of withdrawn) skip(itemId, "no_longer_allowed");
      credentials = credentials.filter(({ itemId }) => !withdrawn.has(itemId));
    }
    logLease(holder, credentials, skipped);
    return { credentials, tag: complete ? source.tag : null };
  }

  /**
   * Put a passkey that is safe in Private in the vault the person chose, and
   * let go of the Private copy only once the other has been read back. Whatever
   * stops it halfway, a turn that ends included, leaves the Private copy: two
   * copies can be tidied, a lost passkey can't. Answers with the item it is on;
   * null while the chosen vault's new item is not listed yet.
   */
  async function moveToChosenVault(
    principal: AttemptSecretPrincipal,
    input: {
      credential: BrowserPasskeyCredentialMaterial;
      origin: string | null;
      itemId: string;
      name: string;
    },
  ): Promise<string | null> {
    const { credential, itemId } = input;
    let copied = false;
    try {
      const registry = await providerRegistry(principal);
      if (!registry) return itemId;
      const chosen = await createVaultService({
        db: deps.db,
        encryptionKey,
        providers: registry,
      }).savePasskeyInChosenVault(principal, {
        passkey: credential,
        name: passkeyItemName(credential),
        websites: passkeyWebsites(credential, input.origin),
        // The browser is about to be given its passkeys anew, and would
        // lose this one while the site may still ask for it.
        unusableHere: async () =>
          (await secretsEnabled(principal))
            ? null
            : "this chat may not use secrets from password managers",
      });
      if (chosen.status === "not_chosen") return itemId;
      if (chosen.status === "saved") {
        copied = true;
        await archiveVaultItem(deps.db, context(principal), { itemId });
        return chosen.itemId;
      }
      const whyHere = whyHereText(chosen.vaultName, chosen.reason);
      deps.log?.("browser.passkey.kept_here", { rpId: credential.rpId, whyHere });
      await vaults().saveForAgent(principal, {
        item: input.name,
        type: "passkey",
        fields: [{ name: PASSKEY_WHY_HERE_FIELD, kind: "text", value: whyHere }],
        mode: "update",
      });
    } catch (error) {
      deps.log?.("browser.passkey.move_unfinished", {
        itemId,
        copied,
        message: errorMessage(error),
      });
    }
    return itemId;
  }

  /** The person's own passkey items in Private that are this very passkey. */
  async function privateCopies(
    principal: AttemptSecretPrincipal,
    credential: BrowserPasskeyCredentialMaterial,
  ): Promise<BrowserPasskeyCredential[]> {
    const { id: vaultId } = await ensureDefaultVault(deps.db, context(principal), {
      workspaceId: principal.workspaceId,
      ownerKind: "user",
    });
    const rows: VaultItemRow[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof listVaultItems>> = await listVaultItems(
        deps.db,
        context(principal),
        { vaultId, type: "passkey", limit: 200, ...(cursor === null ? {} : { cursor }) },
      );
      rows.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    const id = base64url(credential.credentialId);
    const sameId = rows.filter((row) =>
      passkeyFields(row).some(
        ({ name, field }) =>
          name === "credentialId" &&
          field.valueEncrypted &&
          base64url(decryptEnvironmentValue(requireKey(), field.valueEncrypted)) === id,
      ),
    );
    if (sameId.length === 0) return [];
    const stored = await storedPasskeyFields(principal, sameId);
    return sameId
      .map((row) => credentialFromItem(row, stored.values))
      .filter(
        (copy): copy is BrowserPasskeyCredential =>
          copy?.rpId === credential.rpId &&
          base64url(copy.privateKey) === base64url(credential.privateKey),
      );
  }

  /**
   * Archive the Private copy of a passkey that the browser loaded from a
   * password manager: the two would count their sign-ins apart, and a site may
   * refuse the lower count. The password manager's copy first gets the higher
   * count and is read back. Whatever stops it leaves both.
   */
  async function archivePrivateCopies(
    principal: AttemptSecretPrincipal,
    credential: BrowserPasskeyCredentialMaterial,
    itemId: string,
  ): Promise<void> {
    try {
      const copies = await privateCopies(principal, credential);
      if (copies.length === 0) return;
      const registry = await providerRegistry(principal);
      if (!registry) return;
      const signCount = Math.max(credential.signCount, ...copies.map((copy) => copy.signCount));
      await createVaultService({
        db: deps.db,
        encryptionKey,
        providers: registry,
      }).confirmConnectedPasskey(principal, { itemId, passkey: { ...credential, signCount } });
      for (const copy of copies) {
        await archiveVaultItem(deps.db, context(principal), { itemId: copy.itemId });
      }
    } catch (error) {
      deps.log?.("browser.passkey.second_copy_kept", { itemId, message: errorMessage(error) });
    }
  }

  const passkeys: InteractionPasskeyStore = {
    async lease(principal, holder, ttlSeconds) {
      const { credentials } = await leaseUnlessHeld(principal, holder, ttlSeconds, null);
      return credentials ?? [];
    },
    leaseUnlessHeld,
    async saveRegistered(principal, { credential, origin }) {
      // First where nothing but our own database is needed: the site already
      // counts on this passkey, and the turn may end while a vault is slow.
      const fields = [
        { name: "rpId", kind: "text" as const, value: credential.rpId },
        { name: "credentialId", kind: "text" as const, value: credential.credentialId },
        ...(credential.userHandle
          ? [{ name: "userHandle", kind: "text" as const, value: credential.userHandle }]
          : []),
        ...(credential.userName
          ? [{ name: "userName", kind: "text" as const, value: credential.userName }]
          : []),
        { name: "privateKey", kind: "concealed" as const, value: credential.privateKey },
        ...(["backupEligibility", "backupState"] as const).flatMap((name) =>
          credential[name] === undefined
            ? []
            : [{ name, kind: "text" as const, value: String(credential[name]) }],
        ),
      ];
      const base = passkeyItemName(credential);
      let saved: Awaited<ReturnType<VaultService["saveForAgent"]>> | null = null;
      for (const item of [base, `${base} ${credential.credentialId.slice(-6)}`]) {
        try {
          saved = await vaults().saveForAgent(principal, {
            item: safeName(item),
            type: "passkey",
            websites: passkeyWebsites(credential, origin),
            fields,
            mode: "create",
          });
          break;
        } catch (error) {
          if (isVaultError(error) && error.code === "vault_item_name_conflict") continue;
          throw error;
        }
      }
      if (!saved) throw new Error("could not name the new passkey item");
      if (credential.signCount > 0) {
        await updatePasskeySignCount(deps.db, context(principal), {
          itemId: saved.item.id,
          count: credential.signCount,
        });
      }
      const { id: itemId, name } = saved.item;
      return { itemId: await moveToChosenVault(principal, { credential, origin, itemId, name }) };
    },
    async finishRegistered(principal, { credential, origin, itemId }) {
      const row = await getVaultItem(deps.db, context(principal), { itemId });
      if (row.vaultSource !== "opengeni") {
        await archivePrivateCopies(principal, credential, itemId);
        return { itemId };
      }
      if (row.type !== "passkey" || toVaultItem(row, encryptionKey).passkey?.whyHere) {
        return { itemId };
      }
      const signCount = Math.max(credential.signCount, row.passkeySignCount ?? 0);
      return {
        itemId: await moveToChosenVault(principal, {
          credential: { ...credential, signCount },
          origin,
          itemId,
          name: row.name,
        }),
      };
    },
    async keptHereNotice(principal, itemId) {
      const row = await getVaultItem(deps.db, context(principal), { itemId });
      const { passkey } = toVaultItem(row, encryptionKey);
      return passkey?.whyHere
        ? passkeyKeptHereNotice({
            rpId: passkey.rpId,
            item: row.name,
            vault: row.vaultName,
            whyHere: passkey.whyHere,
          })
        : null;
    },
    async updateSignCount(principal, itemId, signCount, credentialId) {
      await updatePasskeySignCount(deps.db, context(principal), { itemId, count: signCount });
      if (credentialId === undefined || !deps.providersFor) return;
      // A connected login's passkey also counts on in its password manager,
      // where the person's own devices use it, unless the vault is linked
      // read-only. Best effort: the count recorded here keeps the next sign-in
      // valid when the provider cannot or may not store it.
      try {
        const row = await getVaultItem(deps.db, context(principal), { itemId });
        if (!isConnectedPasskeyItem(row)) return;
        const registry = await providerRegistry(principal);
        if (!registry) return;
        const { target, provider } = await providerVault(principal, row.vaultId, registry);
        if (target.mode !== "read_write" || !provider.updatePasskeySignCount) return;
        const ref = await providerItemRef(principal, row);
        await provider.updatePasskeySignCount(
          {
            connectionId: target.providerConnectionId,
            budget: createProviderCallBudget(1),
            cacheEpoch: target.providerCacheEpoch ?? null,
          },
          target.providerVaultRef,
          ref.providerItemRef,
          { credentialId: base64url(credentialId), signCount: clampSignCount(signCount) },
        );
      } catch (error) {
        deps.log?.("browser.passkey.provider_sign_count_failed", {
          itemId,
          message: errorMessage(error),
        });
      }
    },
    async release(holder) {
      loggedLeases.delete(holder);
      const principal = holders.get(holder);
      // Without the leasing principal (another API replica or a restart) the
      // lease simply expires after its TTL.
      if (!principal) return;
      holders.delete(holder);
      await releaseVaultPasskeyLeases(deps.db, context(principal), { holder });
    },
  };

  return {
    async resolverFor(principal): Promise<SecretResolver | null> {
      const providersFor = deps.providersFor;
      return createSecretResolver({ db: deps.db, encryptionKey }, principal, {
        capabilityEnabled: await secretsEnabled(principal),
        ...(providersFor
          ? {
              providersForSubject: (subjectId: string | null) =>
                providersFor(principal.workspaceId, subjectId, principal),
            }
          : {}),
      });
    },
    passkeys,
  };
}
