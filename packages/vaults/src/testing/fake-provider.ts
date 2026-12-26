import type { SecretMaterial, VaultFieldKind, VaultItemType } from "@opengeni/contracts";
import { parseTotpInput } from "@opengeni/contracts";
import {
  VaultProviderError,
  type ProviderItemMeta,
  type ProviderPasskey,
  type ProviderVault,
  type VaultProvider,
  type VaultProviderCapabilities,
  type VaultProviderContext,
  type VaultProviderErrorCode,
} from "../provider";
import { loginForPasskey } from "../passkey-logins";

export interface FakeProviderSeedField {
  externalFieldId?: string;
  name: string;
  kind?: VaultFieldKind;
  value: string;
}
export interface FakeProviderSeedItem {
  externalItemId?: string;
  name: string;
  type?: VaultItemType;
  category?: string | null;
  websites?: string[];
  fields: FakeProviderSeedField[];
  /** Passkeys the item holds; reported only when `capabilities.passkeys` is true. */
  passkeys?: ProviderPasskey[];
}
export interface FakeProviderSeedVault {
  externalVaultId?: string;
  name: string;
  items?: FakeProviderSeedItem[];
  /** The credential can read but not write this vault (`provider_permission_denied`). */
  readOnly?: boolean;
}
export interface FakeProviderSeed {
  accountName?: string | null;
  vaults?: FakeProviderSeedVault[];
  capabilities?: Partial<VaultProviderCapabilities>;
  /** Every call fails with this code (auth, outage and rate-limit tests). */
  failWith?: VaultProviderErrorCode | null;
  /** Logins also take new passkeys (with `capabilities.passkeys`). */
  savesPasskeys?: boolean;
  /** Archived items stay listed, marked with `archivedAt`, as some providers do. */
  listArchived?: boolean;
}
export interface FakeProviderCall {
  op:
    | "validate"
    | "listVaults"
    | "listItems"
    | "readFields"
    | "writeItem"
    | "archiveItem"
    | "createVault"
    | "readPasskeys"
    | "updatePasskeySignCount"
    | "savePasskey";
  connectionId: string | null;
  externalVaultId?: string;
  externalItemId?: string;
  externalFieldIds?: readonly string[];
}

interface FakeField {
  externalFieldId: string;
  name: string;
  kind: VaultFieldKind;
  value: string;
}
interface FakeItem {
  externalItemId: string;
  name: string;
  type: VaultItemType;
  category: string | null;
  websites: string[];
  fields: FakeField[];
  passkeys: ProviderPasskey[];
  version: number;
  archived: boolean;
  archivedAt: string | null;
  updatedAt: string;
}
interface FakeVault {
  externalVaultId: string;
  name: string;
  items: FakeItem[];
  contentVersion: number;
  readOnly: boolean;
}

let fakeIdCounter = 0;
function fakeId(prefix: string): string {
  fakeIdCounter += 1;
  return `${prefix}${fakeIdCounter.toString(36).padStart(6, "0")}`;
}

function materialFor(field: FakeField): SecretMaterial {
  if (field.kind === "totp") return { type: "totp", params: parseTotpInput(field.value) };
  if (field.kind === "file") {
    return { type: "bytes", value: Uint8Array.from(atob(field.value), (c) => c.charCodeAt(0)) };
  }
  return { type: "text", value: field.value };
}

function itemMeta(item: FakeItem, passkeys: boolean): ProviderItemMeta {
  return {
    externalItemId: item.externalItemId,
    name: item.name,
    type: item.type,
    ...(item.category ? { category: item.category } : {}),
    websites: [...item.websites],
    fields: item.fields.map(({ externalFieldId, name, kind }) => ({ externalFieldId, name, kind })),
    version: String(item.version),
    updatedAt: item.updatedAt,
    ...(item.archivedAt ? { archivedAt: item.archivedAt } : {}),
    ...(passkeys
      ? {
          passkeys: item.passkeys.map(({ credentialId, rpId, userName }) => ({
            credentialId,
            rpId,
            userName,
          })),
        }
      : {}),
  };
}

function vaultMeta(vault: FakeVault): ProviderVault {
  return {
    externalVaultId: vault.externalVaultId,
    name: vault.name,
    contentVersion: String(vault.contentVersion),
    itemCount: vault.items.filter((item) => !item.archived).length,
  };
}

const nameStem = (name: string) => name.replace(/(?: \(\d+\))+$/, "").toLowerCase();

/**
 * In-memory `VaultProvider` for tests and local development. Values are
 * kept in memory only; every call is recorded in `calls` (without values) and
 * charged to the context budget like a real provider.
 */
export function createFakeVaultProvider(
  seed: FakeProviderSeed = {},
): VaultProvider & { calls: FakeProviderCall[] } {
  const calls: FakeProviderCall[] = [];
  const now = () => new Date().toISOString();
  const vaults: FakeVault[] = (seed.vaults ?? []).map((vault) => ({
    externalVaultId: vault.externalVaultId ?? fakeId("fv"),
    name: vault.name,
    contentVersion: 1,
    readOnly: vault.readOnly ?? false,
    items: (vault.items ?? []).map((item) => ({
      externalItemId: item.externalItemId ?? fakeId("fi"),
      name: item.name,
      type: item.type ?? "login",
      category: item.category ?? null,
      websites: item.websites ?? [],
      passkeys: (item.passkeys ?? []).map((passkey) => ({ ...passkey })),
      version: 1,
      archived: false,
      archivedAt: null,
      updatedAt: now(),
      fields: item.fields.map((field) => ({
        externalFieldId: field.externalFieldId ?? fakeId("ff"),
        name: field.name,
        kind: field.kind ?? (field.name === "username" ? "text" : "concealed"),
        value: field.value,
      })),
    })),
  }));
  const capabilities: VaultProviderCapabilities = {
    write: true,
    createVault: true,
    totp: true,
    files: true,
    groupGrants: false,
    passkeys: false,
    ...seed.capabilities,
  };

  function charge(
    ctx: VaultProviderContext,
    call: FakeProviderCall,
    op: "list" | "read" | "write" | "admin",
  ) {
    calls.push(call);
    if (ctx.signal?.aborted) throw new VaultProviderError("provider_unavailable", "aborted");
    ctx.budget.take(op);
    if (seed.failWith)
      throw new VaultProviderError(seed.failWith, `fake provider: ${seed.failWith}`);
  }
  function vaultById(id: string): FakeVault {
    const vault = vaults.find((candidate) => candidate.externalVaultId === id);
    if (!vault) throw new VaultProviderError("provider_not_found", "vault not found");
    return vault;
  }
  function writableVault(id: string): FakeVault {
    const vault = vaultById(id);
    if (vault.readOnly)
      throw new VaultProviderError(
        "provider_permission_denied",
        "vault is read-only for this credential",
      );
    return vault;
  }
  function itemById(vault: FakeVault, id: string): FakeItem {
    const item = vault.items.find(
      (candidate) => candidate.externalItemId === id && !candidate.archived,
    );
    if (!item) throw new VaultProviderError("provider_not_found", "item not found");
    return item;
  }

  const provider: VaultProvider & { calls: FakeProviderCall[] } = {
    id: "fake",
    calls,
    capabilities: () => ({ ...capabilities }),
    async validate(ctx) {
      charge(ctx, { op: "validate", connectionId: ctx.connectionId }, "admin");
      return { accountName: seed.accountName ?? "Fake account" };
    },
    async listVaults(ctx) {
      charge(ctx, { op: "listVaults", connectionId: ctx.connectionId }, "list");
      return vaults.map(vaultMeta);
    },
    async listItems(ctx, externalVaultId) {
      charge(ctx, { op: "listItems", connectionId: ctx.connectionId, externalVaultId }, "list");
      return vaultById(externalVaultId)
        .items.filter((item) => seed.listArchived || !item.archived)
        .map((item) => itemMeta(item, capabilities.passkeys));
    },
    async readFields(ctx, externalVaultId, externalItemId, externalFieldIds) {
      charge(
        ctx,
        {
          op: "readFields",
          connectionId: ctx.connectionId,
          externalVaultId,
          externalItemId,
          externalFieldIds,
        },
        "read",
      );
      const item = itemById(vaultById(externalVaultId), externalItemId);
      return externalFieldIds.map((externalFieldId) => {
        const field = item.fields.find(
          (candidate) => candidate.externalFieldId === externalFieldId,
        );
        if (!field) throw new VaultProviderError("provider_not_found", "field not found");
        return { externalFieldId, material: materialFor(field) };
      });
    },
    async writeItem(ctx, externalVaultId, input) {
      charge(
        ctx,
        {
          op: "writeItem",
          connectionId: ctx.connectionId,
          externalVaultId,
          ...(input.externalItemId ? { externalItemId: input.externalItemId } : {}),
        },
        "write",
      );
      if (!capabilities.write)
        throw new VaultProviderError("provider_conflict", "provider is read-only");
      const vault = writableVault(externalVaultId);
      let item: FakeItem;
      if (input.externalItemId) {
        item = itemById(vault, input.externalItemId);
        if (input.expectedVersion != null && input.expectedVersion !== String(item.version)) {
          throw new VaultProviderError("provider_conflict", "item changed since it was read");
        }
      } else {
        item = {
          externalItemId: fakeId("fi"),
          name: input.name,
          type: input.type,
          category: null,
          websites: [],
          fields: [],
          passkeys: (input.passkeys ?? []).map((passkey) => ({ ...passkey })),
          version: 0,
          archived: false,
          archivedAt: null,
          updatedAt: now(),
        };
        vault.items.push(item);
      }
      item.name = input.name;
      item.type = input.type;
      item.category = input.category ?? null;
      item.websites = [...input.websites];
      for (const change of input.fields) {
        const existing = item.fields.find((field) =>
          change.externalFieldId === undefined
            ? field.name === change.name
            : field.externalFieldId === change.externalFieldId,
        );
        if (change.externalFieldId === undefined && existing)
          throw new VaultProviderError(
            "provider_conflict",
            `the item already has a field named "${change.name}"`,
          );
        if (change.externalFieldId !== undefined && !existing)
          throw new VaultProviderError("provider_not_found", "field not found");
        if (change.remove) {
          if (existing) item.fields.splice(item.fields.indexOf(existing), 1);
          continue;
        }
        // File content is kept as base64, as seeded file values are.
        const value = change.file
          ? btoa(Array.from(change.file.bytes, (byte) => String.fromCharCode(byte)).join(""))
          : change.value;
        if (existing) {
          // A name that differs only in its number is no rename.
          if (change.renamed || nameStem(existing.name) !== nameStem(change.name))
            existing.name = change.name;
          existing.kind = change.kind;
          if (value !== undefined) existing.value = value;
        } else {
          item.fields.push({
            externalFieldId: fakeId("ff"),
            name: change.name,
            kind: change.kind,
            value: value ?? "",
          });
        }
      }
      item.version += 1;
      item.updatedAt = now();
      vault.contentVersion += 1;
      return itemMeta(item, capabilities.passkeys);
    },
    async archiveItem(ctx, externalVaultId, externalItemId) {
      charge(
        ctx,
        { op: "archiveItem", connectionId: ctx.connectionId, externalVaultId, externalItemId },
        "write",
      );
      const vault = writableVault(externalVaultId);
      const item = itemById(vault, externalItemId);
      item.archived = true;
      item.archivedAt = now();
      vault.contentVersion += 1;
    },
    async createVault(ctx, input) {
      charge(ctx, { op: "createVault", connectionId: ctx.connectionId }, "admin");
      if (!capabilities.createVault)
        throw new VaultProviderError("provider_conflict", "cannot create vaults");
      const vault: FakeVault = {
        externalVaultId: fakeId("fv"),
        name: input.name,
        items: [],
        contentVersion: 1,
        readOnly: false,
      };
      vaults.push(vault);
      return vaultMeta(vault);
    },
    ...(capabilities.passkeys
      ? {
          async readPasskeys(
            ctx: VaultProviderContext,
            externalVaultId: string,
            externalItemId: string,
          ) {
            charge(
              ctx,
              {
                op: "readPasskeys",
                connectionId: ctx.connectionId,
                externalVaultId,
                externalItemId,
              },
              "read",
            );
            const item = itemById(vaultById(externalVaultId), externalItemId);
            return item.passkeys.map((passkey) => ({ ...passkey }));
          },
          async updatePasskeySignCount(
            ctx: VaultProviderContext,
            externalVaultId: string,
            externalItemId: string,
            update: { credentialId: string; signCount: number },
          ) {
            charge(
              ctx,
              {
                op: "updatePasskeySignCount",
                connectionId: ctx.connectionId,
                externalVaultId,
                externalItemId,
              },
              "write",
            );
            const vault = writableVault(externalVaultId);
            const item = itemById(vault, externalItemId);
            const passkey = item.passkeys.find(
              (candidate) => candidate.credentialId === update.credentialId,
            );
            if (!passkey) throw new VaultProviderError("provider_not_found", "passkey not found");
            if (update.signCount <= passkey.signCount) return;
            passkey.signCount = update.signCount;
            item.version += 1;
            item.updatedAt = now();
            vault.contentVersion += 1;
          },
        }
      : {}),
    ...(capabilities.passkeys && seed.savesPasskeys
      ? {
          async savePasskey(
            ctx: VaultProviderContext,
            externalVaultId: string,
            input: {
              passkey: ProviderPasskey;
              name: string;
              websites: string[];
              notOn?: readonly string[];
            },
          ) {
            charge(
              ctx,
              { op: "savePasskey", connectionId: ctx.connectionId, externalVaultId },
              "write",
            );
            const vault = writableVault(externalVaultId);
            const { passkey } = input;
            const logins = vault.items.filter((item) => item.type === "login" && !item.archived);
            let item = logins.find((candidate) =>
              candidate.passkeys.some(({ credentialId }) => credentialId === passkey.credentialId),
            );
            if (item) return { externalItemId: item.externalItemId };
            item = loginForPasskey(
              logins
                .filter(({ externalItemId }) => !input.notOn?.includes(externalItemId))
                .map((login) => ({
                  websites: login.websites,
                  username: login.fields.find(({ name }) => name === "username")?.value ?? null,
                  hasPasskey: login.passkeys.length > 0,
                  login,
                })),
              passkey,
            )?.login;
            if (!item) {
              item = {
                externalItemId: fakeId("fi"),
                name: input.name,
                type: "login",
                category: null,
                websites: [...input.websites],
                fields: passkey.userName
                  ? [
                      {
                        externalFieldId: fakeId("ff"),
                        name: "username",
                        kind: "text",
                        value: passkey.userName,
                      },
                    ]
                  : [],
                passkeys: [],
                version: 0,
                archived: false,
                archivedAt: null,
                updatedAt: now(),
              };
              vault.items.push(item);
            }
            item.passkeys.push({ ...passkey });
            item.version += 1;
            item.updatedAt = now();
            vault.contentVersion += 1;
            return { externalItemId: item.externalItemId };
          },
        }
      : {}),
  };
  return provider;
}
