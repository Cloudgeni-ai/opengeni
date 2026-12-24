// DEV-only fetch interceptor for the vault REST routes (design §10B.1.10).
// On when localStorage "og-dev-secrets-mock" is "1"; never in production
// bundles (main.tsx imports it behind import.meta.env.DEV).
//
//   og-dev-secrets-mock-role      owner | admin | member | viewer (default owner)
//   og-dev-secrets-mock-scenario  comma list: empty, error, missing-key, slow,
//                                 capability-off, rate-limited, auth-expired,
//                                 many-vaults, conflict, empty-task, narrowed,
//                                 inherited, and for the other password managers:
//                                 provider-locked (your service), provider-offline
//                                 (Bitwarden, your service), provider-expired and
//                                 incomplete and syncing (Proton Pass),
//                                 provider-rate-limited and stale and never-synced
//                                 (Keeper), adapter-unavailable (Keeper off here),
//                                 long-names, keeper-pending (a Keeper connection
//                                 not finished), verify-fails, verify-refused,
//                                 fresh-server (no connections; Proton Pass and
//                                 Keeper not enabled), no-catalog (an older server
//                                 that lists connections without its providers),
//                                 move-saved, move-changed, move-missing (a move
//                                 saved its copy but kept the original),
//                                 move-unlisted (a copy not listed yet), move-fails
//                                 (nothing saved, the dialog can try again),
//                                 renew-pending (new access saved, not checked)
import {
  totpCodeSync,
  totpRemainingMs,
  parseTotpInput,
  generatePassword,
  secretNameKey,
  VAULT_DEFAULT_PRIMARY_FIELD,
} from "@opengeni/contracts";
import type { VaultItemSummary, VaultSummary } from "@opengeni/react";
import type { VaultProviderConnectionSummary } from "@opengeni/sdk";

import {
  buildMockState,
  mockId,
  MOCK_NOW,
  MOCK_OPERATIONS,
  NO_OPERATIONS,
  type MockItem,
  type MockState,
} from "./fixtures";

const FLAG = "og-dev-secrets-mock";

function setting(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function scenarios(): Set<string> {
  return new Set(
    setting(`${FLAG}-scenario`)
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

type Role = "owner" | "admin" | "member" | "viewer";
function role(): Role {
  const value = setting(`${FLAG}-role`);
  return value === "admin" || value === "member" || value === "viewer" ? value : "owner";
}

function json(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fail(status: number, code: string, message: string, details?: Record<string, unknown>) {
  return json(status, { error: { code, message, ...(details ? { details } : {}) } });
}

const states = new Map<string, MockState>();
function stateFor(workspaceId: string): MockState {
  let state = states.get(workspaceId);
  if (!state) {
    state = buildMockState(workspaceId);
    if (scenarios().has("many-vaults")) {
      for (let index = 0; index < 32; index += 1) {
        const base = state.vaults[1]!;
        state.vaults.push({
          ...base,
          id: mockId(`many-${index}`),
          name: `Team vault ${String(index + 1).padStart(2, "0")}`,
          isDefault: false,
          description: null,
          itemCount: (index * 7) % 23,
        });
      }
    }
    states.set(workspaceId, state);
    if (scenarios().has("keeper-pending")) {
      // A second Keeper application whose setup saved its device but couldn't list yet.
      const id = mockId("keeper-pending-connection");
      state.connections.push({
        ...state.connections.find((each) => each.provider === "keeper")!,
        id,
        ownership: "workspace",
        accountName: "Staging agents",
        label: null,
        verificationStatus: "pending",
      });
      state.providerVaults[id] = [
        { externalVaultId: "kp-pending", name: "Staging", itemCount: 9, writeAccess: "unknown" },
      ];
    }
    if (scenarios().has("long-names")) {
      for (const each of state.vaults) {
        if (each.source === "keeper")
          each.name = "Keeper production shared folder for payments, billing and reconciliation";
      }
      for (const each of state.connections) {
        if (each.provider === "keeper")
          each.label = "Acme Corporation Keeper Secrets Manager application for production agents";
        if (each.provider === "bitwarden")
          each.label = "Ola's Bitwarden account for the payments team's shared agent collections";
        for (const folder of state.providerVaults[each.id] ?? []) {
          if (each.provider === "keeper" && folder.name === "Staging")
            folder.name =
              "Staging shared folder for customer notifications and billing reconciliation";
        }
      }
      for (const item of state.items) {
        if (item.name === "Twilio")
          item.name =
            "Twilio messaging API key for the customer notifications service in production";
      }
    }
  }
  return state;
}

/** A provider vault that has never listed: nothing to show, which isn't empty. */
function neverListed(vault: VaultSummary): boolean {
  return vault.source === "keeper" && scenarios().has("never-synced");
}

const minutesFromNow = (minutes: number) => new Date(MOCK_NOW + minutes * 60_000).toISOString();

/** The health a scenario gives a provider vault; untouched otherwise. */
function providerHealth(vault: VaultSummary): Partial<VaultSummary> {
  const active = scenarios();
  const unavailable = (errorCode: string, lastCheckedAt: string | null) => ({
    syncStatus: "error" as const,
    syncErrorCode: errorCode,
    syncErrorMessage: null,
    freshness: {
      state: "unavailable" as const,
      lastCheckedAt,
      sourceSyncedAt: vault.freshness?.sourceSyncedAt ?? null,
      source: "cache" as const,
      errorCode,
      retryAt: null,
    },
  });
  switch (vault.source) {
    case "bitwarden":
      return active.has("provider-offline")
        ? unavailable("provider_unavailable", vault.lastSyncedAt)
        : {};
    case "external":
      if (active.has("provider-locked")) return unavailable("provider_locked", vault.lastSyncedAt);
      return active.has("provider-offline")
        ? unavailable("provider_unavailable", vault.lastSyncedAt)
        : {};
    case "protonpass":
      if (active.has("provider-expired"))
        return { syncStatus: "auth_expired", syncErrorCode: "provider_auth_expired" };
      if (active.has("incomplete"))
        return { syncStatus: "error", syncErrorCode: "provider_inventory_incomplete" };
      if (active.has("syncing")) return { syncStatus: "syncing" };
      return {};
    case "keeper":
      if (active.has("never-synced"))
        return {
          ...unavailable("provider_unavailable", null),
          lastSyncedAt: null,
          itemCount: 0,
        };
      if (active.has("provider-rate-limited"))
        return {
          syncStatus: "rate_limited",
          syncErrorCode: "provider_rate_limited",
          rateLimitedUntil: minutesFromNow(25),
        };
      if (active.has("stale"))
        return {
          freshness: {
            state: "stale",
            lastCheckedAt: new Date(MOCK_NOW - 3 * 3_600_000).toISOString(),
            sourceSyncedAt: null,
            source: "cache",
            errorCode: null,
            retryAt: null,
          },
        };
      return {};
    default:
      return {};
  }
}

function visibleVault(vault: VaultSummary): VaultSummary {
  const who = role();
  const ownedByMe = vault.ownerKind === "user" || vault.ownerKind === "task";
  const writable = vault.mode === "read_write";
  const canWrite =
    writable &&
    (who === "owner" ||
      who === "admin" ||
      (who === "member" && vault.ownerKind !== "organization"));
  const canManage =
    who === "owner" || who === "admin" ? true : who === "member" ? ownedByMe : false;
  let syncStatus = vault.syncStatus;
  let rateLimitedUntil = vault.rateLimitedUntil;
  const active = scenarios();
  if (vault.source === "onepassword" && vault.mode === "read_only") {
    if (active.has("rate-limited")) {
      syncStatus = "rate_limited";
      rateLimitedUntil = new Date(MOCK_NOW + 25 * 60_000).toISOString();
    } else if (active.has("auth-expired")) {
      syncStatus = "auth_expired";
    }
  }
  return {
    ...vault,
    canWrite,
    canManage,
    syncStatus,
    rateLimitedUntil,
    ...providerHealth(vault),
  };
}

/** A connection as this role and scenario see it. */
function visibleConnection(
  connection: VaultProviderConnectionSummary,
): VaultProviderConnectionSummary {
  const who = role();
  return {
    ...connection,
    canManage:
      who === "owner" || who === "admin" || (who === "member" && connection.ownership === "user"),
    available: !(connection.provider === "keeper" && scenarios().has("adapter-unavailable")),
  };
}

/** The providers this mock server can connect, as its catalog says. */
function providerCatalog() {
  const off = new Set<string>();
  if (scenarios().has("adapter-unavailable")) off.add("keeper");
  if (scenarios().has("fresh-server")) {
    off.add("protonpass");
    off.add("keeper");
  }
  return (["onepassword", "protonpass", "keeper", "bitwarden", "external"] as const).map(
    (provider) => ({
      provider,
      available: !off.has(provider),
      reason: off.has(provider) ? ("not_enabled" as const) : null,
    }),
  );
}

function summary(item: MockItem): VaultItemSummary {
  const {
    fields: _fields,
    passkey: _passkey,
    aliases: _aliases,
    primaryFieldId: _p,
    createdBySubjectId: _c,
    createdAt: _ca,
    generation: _g,
    ...rest
  } = item;
  return rest;
}

function detail(item: MockItem) {
  return {
    ...item,
    fields: item.fields.map(({ versions: _versions, ...field }) => field),
  };
}

function refresh(state: MockState, vaultId: string) {
  const vault = state.vaults.find((each) => each.id === vaultId);
  if (vault) {
    vault.itemCount = state.items.filter(
      (each) => each.vaultId === vaultId && !each.archivedAt,
    ).length;
    vault.updatedAt = new Date().toISOString();
  }
}

type Handler = (match: RegExpMatchArray, body: any, url: URL) => Response | Promise<Response>;
type Route = { method: string; pattern: RegExp; handle: Handler };

function routes(state: MockState): Route[] {
  const vaultOf = (id: string) => state.vaults.find((each) => each.id === id);
  const itemOf = (vaultId: string, id: string) =>
    state.items.find((each) => each.vaultId === vaultId && each.id === id);
  const notFound = () => fail(404, "vault_not_found", "Vault not found.");
  const readOnly = (vault: VaultSummary) =>
    !visibleVault(vault).canWrite
      ? vault.mode === "read_only"
        ? fail(409, "vault_read_only", "Vault is read-only.")
        : fail(403, "vault_permission_denied", "Permission denied.")
      : null;

  const fieldsFromInput = (owner: VaultSummary, itemName: string, inputs: any[] = []) =>
    inputs
      .filter((input) => !input.remove)
      .map((input, position) => {
        const kind = input.kind ?? (input.name === "username" ? "text" : "concealed");
        const value = input.generate
          ? generatePassword(input.generate)
          : input.generateKey
            ? "-----BEGIN OPENSSH PRIVATE KEY-----\nfake-generated\n-----END OPENSSH PRIVATE KEY-----"
            : (input.value ?? "");
        return {
          id: mockId(`${itemName}/${input.name}`),
          name: input.name,
          kind,
          position,
          currentVersion: 1,
          value: kind === "text" ? value : null,
          fileName: input.fileName ?? null,
          fileSize: input.fileBase64 ? Math.round((input.fileBase64.length * 3) / 4) : null,
          reference: `{{secret:${owner.name}/${itemName}/${input.name}}}`,
          updatedAt: new Date().toISOString(),
          versions: [{ value, createdAt: new Date().toISOString(), by: "human" as const }],
        };
      });

  const first: Route[] = [
    {
      method: "GET",
      pattern: /\/vaults$/,
      handle: () => {
        const active = scenarios();
        if (active.has("missing-key"))
          return fail(503, "encryption_key_missing", "Secrets encryption key is not configured.");
        if (active.has("error")) return fail(500, "internal_error", "Something went wrong.");
        if (active.has("empty")) return json(200, { vaults: [] });
        return json(200, {
          vaults: state.vaults.filter((each) => each.ownerKind !== "task").map(visibleVault),
        });
      },
    },
    {
      method: "POST",
      pattern: /\/vaults$/,
      handle: (_m, body) => {
        if (
          state.vaults.some((each) => each.name.toLowerCase() === String(body.name).toLowerCase())
        )
          return fail(409, "vault_name_conflict", "Name taken.");
        const base = state.vaults[1]!;
        const created: VaultSummary = {
          ...base,
          id: mockId(`new-${body.name}`),
          name: body.name,
          description: body.description ?? null,
          ownerKind: body.ownerKind,
          ownerLabel: body.ownerKind === "user" ? "Only me" : "Platform engineering",
          availability:
            body.ownerKind === "organization" || body.ownerKind === "user"
              ? (body.availability ?? { allowedWorkspaceIds: null, allowPersonalWorkspaces: true })
              : null,
          isDefault: false,
          itemCount: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        state.vaults.push(created);
        return json(201, visibleVault(created));
      },
    },
    {
      method: "POST",
      pattern: /\/vaults\/link$/,
      handle: (_m, body) => {
        const provider = (body.provider ??
          "onepassword") as VaultProviderConnectionSummary["provider"];
        const base =
          state.vaults.find((each) => each.source === provider) ??
          state.vaults.find((each) => each.source === "onepassword")!;
        const meta = (state.providerVaults[body.connectionId] ?? []).find(
          (each) => each.externalVaultId === body.externalVaultId,
        );
        // A partial failure, for the chooser: one Keeper folder refuses to link.
        if (meta?.name === "Staging" && provider === "keeper")
          return fail(503, "provider_unavailable", "Keeper didn't respond.");
        const created: VaultSummary = {
          ...base,
          id: mockId(`link-${body.externalVaultId}`),
          name: body.name ?? `1P ${body.externalVaultId}`,
          ownerKind: body.ownerKind,
          mode: body.mode,
          providerConnectionId: body.connectionId ?? null,
          source: provider,
          providerOperations: body.mode === "read_only" ? NO_OPERATIONS : MOCK_OPERATIONS[provider],
          syncStatus: "ok",
          syncErrorCode: null,
          syncErrorMessage: null,
          lastSyncedAt: new Date().toISOString(),
          itemCount: meta?.itemCount ?? 4,
        };
        state.vaults.push(created);
        if (body.connectionId) {
          state.links[`${body.connectionId}/${body.externalVaultId}`] = created.id;
        }
        return json(201, visibleVault(created));
      },
    },
    {
      method: "GET",
      pattern: /\/vaults\/([^/]+)$/,
      handle: (match) => {
        const vault = vaultOf(match[1]!);
        return vault ? json(200, visibleVault(vault)) : notFound();
      },
    },
    {
      method: "PATCH",
      pattern: /\/vaults\/([^/]+)$/,
      handle: (match, body) => {
        const vault = vaultOf(match[1]!);
        if (!vault) return notFound();
        if (body.expectedGeneration !== vault.generation)
          return fail(409, "vault_generation_conflict", "Changed elsewhere.");
        Object.assign(vault, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.availability !== undefined ? { availability: body.availability } : {}),
          ...(body.takesNewSecrets !== undefined ? { takesNewSecrets: body.takesNewSecrets } : {}),
          generation: vault.generation + 1,
          updatedAt: new Date().toISOString(),
        });
        return json(200, visibleVault(vault));
      },
    },
    {
      method: "DELETE",
      pattern: /\/vaults\/([^/]+)$/,
      handle: (match) => {
        state.vaults = state.vaults.filter((each) => each.id !== match[1]);
        return new Response(null, { status: 204 });
      },
    },
    {
      method: "POST",
      pattern: /\/vaults\/([^/]+)\/sync$/,
      handle: (match) => {
        const vault = vaultOf(match[1]!);
        if (!vault) return notFound();
        Object.assign(vault, {
          syncStatus: "ok",
          syncErrorCode: null,
          syncErrorMessage: null,
          lastSyncedAt: new Date().toISOString(),
        });
        return json(200, visibleVault(vault));
      },
    },
    {
      method: "GET",
      pattern: /\/vaults\/([^/]+)\/items$/,
      handle: (match, _body, url) => {
        const vault = vaultOf(match[1]!);
        if (!vault) return notFound();
        if (neverListed(vault)) return json(200, { items: [], nextCursor: null });
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const type = url.searchParams.get("type");
        const archived = url.searchParams.get("includeArchived") === "true";
        const items = state.items
          .filter((each) => each.vaultId === vault.id)
          .filter((each) => archived || !each.archivedAt)
          .filter((each) => !type || each.type === type)
          .filter(
            (each) =>
              !q ||
              each.name.toLowerCase().includes(q) ||
              (each.username ?? "").toLowerCase().includes(q) ||
              each.websites.some((site) => site.toLowerCase().includes(q)),
          )
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(summary);
        return json(200, { items, nextCursor: null });
      },
    },
    {
      method: "POST",
      pattern: /\/vaults\/([^/]+)\/items$/,
      handle: (match, body) => {
        const vault = vaultOf(match[1]!);
        if (!vault) return notFound();
        const blocked = readOnly(vault);
        if (blocked) return blocked;
        if (
          vault.providerOperations &&
          !vault.providerOperations.createItemTypes.includes(body.type)
        )
          return fail(409, "vault_read_only", "This type can't be created here.");
        if (
          state.items.some(
            (each) =>
              each.vaultId === vault.id &&
              each.name.toLowerCase() === String(body.name).toLowerCase(),
          )
        )
          return fail(409, "vault_item_name_conflict", "Name taken.");
        const fields = fieldsFromInput(vault, body.name, body.fields);
        const primary = fields.find(
          (field) =>
            field.name ===
            (body.primaryFieldName ??
              VAULT_DEFAULT_PRIMARY_FIELD[body.type as keyof typeof VAULT_DEFAULT_PRIMARY_FIELD]),
        );
        const totp = fields.find((field) => field.kind === "totp");
        const now = new Date().toISOString();
        const created: MockItem = {
          id: mockId(`item-${body.name}`),
          vaultId: vault.id,
          type: body.type,
          category: body.category ?? null,
          name: body.name,
          websites: body.websites ?? [],
          username: fields.find((field) => field.name === "username")?.value ?? null,
          hasTotp: Boolean(totp),
          hasPasskey: false,
          expiresAt: body.expiresAt ?? null,
          archivedAt: null,
          lastUsedAt: null,
          updatedAt: now,
          references: {
            primary: primary ? `{{secret:${vault.name}/${body.name}/${primary.name}}}` : null,
            otp: totp ? `{{secret:${vault.name}/${body.name}/${totp.name}/otp}}` : null,
            byField: Object.fromEntries(fields.map((field) => [field.name, field.reference])),
          },
          fields,
          passkey: null,
          aliases: [],
          primaryFieldId: primary?.id ?? null,
          createdBySubjectId: null,
          createdAt: now,
          generation: 1,
        };
        state.items.push(created);
        refresh(state, vault.id);
        return json(201, detail(created));
      },
    },
    {
      method: "GET",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)$/,
      handle: (match) => {
        const found = itemOf(match[1]!, match[2]!);
        return found
          ? json(200, detail(found))
          : fail(404, "vault_item_not_found", "Item not found.");
      },
    },
    {
      method: "PATCH",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)$/,
      handle: (match, body) => {
        const vault = vaultOf(match[1]!);
        const found = itemOf(match[1]!, match[2]!);
        if (!vault || !found) return fail(404, "vault_item_not_found", "Item not found.");
        const blocked = readOnly(vault);
        if (blocked) return blocked;
        if (vault.providerOperations && !vault.providerOperations.updateItem)
          return fail(409, "vault_read_only", "Items can't be changed here.");
        if (scenarios().has("conflict") || body.expectedGeneration !== found.generation)
          return fail(409, "vault_generation_conflict", "Changed elsewhere.");
        if (body.name && body.name !== found.name) {
          found.aliases = [found.name, ...found.aliases];
          found.name = body.name;
        }
        if (body.websites) found.websites = body.websites;
        if (body.expiresAt !== undefined) found.expiresAt = body.expiresAt;
        const changes: any[] = body.fields ?? [];
        // As the server does: a name another change frees is a new field, added last.
        const freed = new Set(
          found.fields
            .filter((field) =>
              changes.some(
                (input) =>
                  (input.fieldId === field.id &&
                    secretNameKey(input.name) !== secretNameKey(field.name)) ||
                  (input.remove &&
                    (input.fieldId === field.id ||
                      secretNameKey(input.name) === secretNameKey(field.name))),
              ),
            )
            .map((field) => secretNameKey(field.name)),
        );
        const addsLast = (input: any) =>
          !input.remove &&
          !found.fields.some((field) => field.id === input.fieldId) &&
          freed.has(secretNameKey(input.name));
        const last = changes.filter(addsLast);
        for (const input of [...changes.filter((each) => !last.includes(each)), ...last]) {
          const existing =
            found.fields.find((field) => field.id === input.fieldId) ??
            found.fields.find((field) => secretNameKey(field.name) === secretNameKey(input.name));
          if (input.remove && existing) {
            found.fields = found.fields.filter((field) => field !== existing);
            continue;
          }
          const value = input.generate ? generatePassword(input.generate) : input.value;
          if (existing) {
            existing.name = input.name ?? existing.name;
            if (value !== undefined) {
              existing.versions.push({ value, createdAt: new Date().toISOString(), by: "human" });
              existing.currentVersion = existing.versions.length;
              if (existing.kind === "text") existing.value = value;
              existing.updatedAt = new Date().toISOString();
            }
          } else {
            found.fields.push(
              ...fieldsFromInput(vault, found.name, [input]).map((field) => ({
                ...field,
                position: found.fields.length,
              })),
            );
          }
        }
        found.username = found.fields.find((field) => field.name === "username")?.value ?? null;
        found.hasTotp = found.fields.some((field) => field.kind === "totp");
        found.generation += 1;
        found.updatedAt = new Date().toISOString();
        return json(200, detail(found));
      },
    },
    {
      method: "DELETE",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)$/,
      handle: (match, _body, url) => {
        const found = itemOf(match[1]!, match[2]!);
        if (!found) return fail(404, "vault_item_not_found", "Item not found.");
        // A password manager keeps the archived or trashed item; the mirror drops it.
        const remote = vaultOf(match[1]!)?.source !== "opengeni";
        if (url.searchParams.get("permanent") === "true" || remote) {
          state.items = state.items.filter((each) => each !== found);
        } else {
          found.archivedAt = new Date().toISOString();
        }
        refresh(state, match[1]!);
        return new Response(null, { status: 204 });
      },
    },
    {
      method: "POST",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)\/restore$/,
      handle: (match) => {
        const found = itemOf(match[1]!, match[2]!);
        if (!found) return fail(404, "vault_item_not_found", "Item not found.");
        found.archivedAt = null;
        refresh(state, match[1]!);
        return json(200, detail(found));
      },
    },
    {
      method: "POST",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)\/move$/,
      handle: (match, body) => {
        const source = vaultOf(match[1]!);
        const found = itemOf(match[1]!, match[2]!);
        const target = vaultOf(String(body.targetVaultId ?? ""));
        if (!source || !found || !target) return fail(404, "vault_item_not_found", "Not found.");
        const blocked = readOnly(target);
        if (blocked) return blocked;
        const active = scenarios();
        // An ordinary failure: nothing saved, the dialog stays and can try again.
        if (active.has("move-fails"))
          return fail(503, "provider_unavailable", "The password manager didn't respond.");
        const unlisted = active.has("move-unlisted");
        const now = new Date().toISOString();
        // References name the vault they're in: the copy's name the target.
        const retarget = (ref: string) =>
          ref.replace(`secret:${source.name}/`, `secret:${target.name}/`);
        const copy: MockItem = {
          ...found,
          id: mockId(`item-${target.id}-${found.name}`),
          vaultId: target.id,
          archivedAt: null,
          updatedAt: now,
          createdAt: now,
          generation: 1,
          references: {
            primary: found.references.primary ? retarget(found.references.primary) : null,
            otp: found.references.otp ? retarget(found.references.otp) : null,
            byField: Object.fromEntries(
              Object.entries(found.references.byField).map(([name, ref]) => [name, retarget(ref)]),
            ),
          },
          fields: found.fields.map((field) => ({
            ...field,
            reference: `{{secret:${target.name}/${found.name}/${field.name}}}`,
          })),
        };
        // A copy a password manager confirmed but didn't list yet appears after a sync.
        if (!unlisted) {
          state.items.push(copy);
          refresh(state, target.id);
        }
        // The copy is saved; the original's step didn't finish (core moveAcrossProviders).
        const kept = {
          saved: true,
          sourceArchived: false,
          vaultId: target.id,
          itemId: copy.id,
          sourceItemId: found.id,
          sourceVaultId: source.id,
        };
        if (body.mode === "move" && active.has("move-saved"))
          return fail(
            503,
            "provider_unavailable",
            "Archiving the original did not complete.",
            kept,
          );
        if (body.mode === "move" && active.has("move-changed"))
          return fail(409, "vault_generation_conflict", "Changed after its values were read.", {
            ...kept,
            sourceChanged: true,
          });
        if (body.mode === "move" && active.has("move-missing"))
          return fail(404, "vault_item_not_found", "No longer listed at the version read.", {
            ...kept,
            sourceChanged: true,
          });
        if (body.mode === "move") {
          if (source.source === "opengeni") found.archivedAt = now;
          else state.items = state.items.filter((each) => each !== found);
          refresh(state, source.id);
        }
        if (unlisted)
          return fail(503, "provider_inventory_incomplete", "Saved, but not listed yet.", {
            saved: true,
            vaultId: target.id,
            itemName: found.name,
            ...(body.mode === "move" ? { sourceArchived: true } : {}),
          });
        return json(200, detail(copy));
      },
    },
    {
      method: "POST",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)\/fields\/([^/]+)\/reveal$/,
      handle: (match, body) => {
        if (role() === "viewer") return fail(403, "vault_permission_denied", "Permission denied.");
        const found = itemOf(match[1]!, match[2]!);
        const field = found?.fields.find((each) => each.id === match[3]);
        if (!found || !field) return fail(404, "vault_field_not_found", "Field not found.");
        const version = typeof body?.version === "number" ? body.version : field.versions.length;
        const value = field.versions[version - 1]?.value ?? field.versions.at(-1)!.value;
        let totp = null;
        if (field.kind === "totp") {
          const params = parseTotpInput(value);
          const now = Date.now();
          totp = {
            code: totpCodeSync(params, now),
            periodSeconds: params.periodSeconds,
            expiresAt: new Date(now + totpRemainingMs(params, now)).toISOString(),
          };
        }
        return json(200, {
          value: field.kind === "file" ? btoa(value) : value,
          encoding: field.kind === "file" ? "base64" : "utf8",
          version: field.currentVersion === null ? null : version,
          totp,
        });
      },
    },
    {
      method: "GET",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)\/fields\/([^/]+)\/versions$/,
      handle: (match) => {
        const found = itemOf(match[1]!, match[2]!);
        const field = found?.fields.find((each) => each.id === match[3]);
        if (!found || !field) return fail(404, "vault_field_not_found", "Field not found.");
        return json(200, {
          versions: field.versions
            .map((version, index) => ({
              version: index + 1,
              current: index === field.versions.length - 1,
              createdAt: version.createdAt,
              createdByKind: version.by,
              createdBySubjectId: null,
            }))
            .reverse(),
        });
      },
    },
    {
      method: "POST",
      pattern: /\/vaults\/([^/]+)\/items\/([^/]+)\/fields\/([^/]+)\/restore$/,
      handle: (match, body) => {
        const found = itemOf(match[1]!, match[2]!);
        const field = found?.fields.find((each) => each.id === match[3]);
        if (!found || !field) return fail(404, "vault_field_not_found", "Field not found.");
        const restored = field.versions[body.version - 1];
        if (restored) {
          field.versions.push({ ...restored, createdAt: new Date().toISOString(), by: "human" });
          field.currentVersion = field.versions.length;
          found.generation += 1;
        }
        return json(200, detail(found));
      },
    },
    {
      method: "GET",
      pattern: /\/sessions\/([^/]+)\/secrets$/,
      handle: (match) => sessionSecrets(match[1]!),
    },
    {
      method: "PUT",
      pattern: /\/sessions\/([^/]+)\/vault-policy$/,
      handle: (match, body) => {
        state.sessionPolicies[match[1]!] = body.policy;
        return sessionSecrets(match[1]!);
      },
    },
  ];
  function sessionSecrets(sessionId: string): Response {
    const active = scenarios();
    const inherited = active.has("inherited");
    const policy =
      state.sessionPolicies[sessionId] ??
      (active.has("narrowed") || inherited
        ? { mode: "selected" as const, vaultIds: [state.vaults[1]!.id, state.vaults[4]!.id] }
        : { mode: "all" as const });
    const reachable = state.vaults.filter((each) => each.ownerKind !== "task");
    const allowedByParent = inherited
      ? new Set([state.vaults[0]!.id, state.vaults[1]!.id, state.vaults[4]!.id])
      : null;
    const selected = (id: string) => policy.mode === "all" || policy.vaultIds.includes(id);
    const taskVault = state.vaults.find((each) => each.ownerKind === "task")!;
    return json(200, {
      capabilityEnabled: !active.has("capability-off"),
      policy,
      effectiveVaultIds: reachable.filter((each) => selected(each.id)).map((each) => each.id),
      narrowedBySessionId: inherited ? state.taskSessionId : null,
      taskVault: visibleVault(taskVault),
      taskItems: active.has("empty-task")
        ? []
        : state.items.filter((each) => each.vaultId === taskVault.id).map(summary),
      reachableVaults: reachable.map((each) => ({
        ...visibleVault(each),
        selected: selected(each.id) && (!allowedByParent || allowedByParent.has(each.id)),
        selectable: !allowedByParent || allowedByParent.has(each.id),
      })),
    });
  }
  return [
    ...first,
    {
      method: "GET",
      pattern: /\/connections\/1password\/service-accounts$/,
      handle: () =>
        json(200, {
          connections: scenarios().has("empty")
            ? []
            : state.connections
                .filter((each) => each.provider === "onepassword")
                .map(({ provider: _p, operations: _o, available: _a, ...rest }) => ({
                  ...rest,
                  planTier: rest.planTier ?? "business",
                })),
        }),
    },
    {
      method: "GET",
      pattern: /\/vault-providers\/connections$/,
      handle: () =>
        json(200, {
          connections:
            scenarios().has("empty") || scenarios().has("fresh-server")
              ? []
              : state.connections.map(visibleConnection),
          ...(scenarios().has("no-catalog") ? {} : { providers: providerCatalog() }),
        }),
    },
    {
      method: "POST",
      pattern: /\/vault-providers\/connections$/,
      handle: (_m, body) => {
        const credentials = body.credentials ?? {};
        const provider = credentials.provider as Exclude<
          VaultProviderConnectionSummary["provider"],
          "onepassword"
        >;
        const rejected = credentialFailure(credentials);
        if (rejected) return rejected;
        const connectionId = mockId(`${provider}-connection-${state.connections.length}`);
        const accountName =
          provider === "protonpass"
            ? "pass@example.com"
            : provider === "keeper"
              ? "Opengeni agents"
              : provider === "bitwarden"
                ? "you@example.com"
                : new URL(credentials.endpoint).host;
        // "pending" in the token: the provider accepted it (a Keeper token is spent) but
        // listing failed, so the access is saved and the connection waits for Finish connecting.
        const pending = String(credentials.token ?? credentials.oneTimeToken ?? "").includes(
          "pending",
        );
        state.connections.push({
          id: connectionId,
          provider,
          ownership: body.ownership,
          accountName,
          label: body.label ?? null,
          verifiedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          createdBySubjectId: null,
          canManage: true,
          operations: MOCK_OPERATIONS[provider],
          available: true,
          verificationStatus: pending ? "pending" : "ready",
        });
        state.providerVaults[connectionId] =
          provider === "keeper"
            ? [
                {
                  externalVaultId: "kp-new-prod",
                  name: "Production",
                  itemCount: 12,
                  writeAccess: "unknown",
                },
                {
                  externalVaultId: "kp-new-staging",
                  name: "Staging",
                  itemCount: 9,
                  writeAccess: "unknown",
                },
              ]
            : [
                {
                  externalVaultId: `${provider}-new-ops`,
                  name: "Operations",
                  itemCount: 23,
                  writeAccess: "read_write",
                },
                {
                  externalVaultId: `${provider}-new-shared`,
                  name: "Shared with me",
                  itemCount: 6,
                  writeAccess: "read_only",
                },
              ];
        if (pending)
          return json(202, {
            connectionId,
            accountName,
            provider,
            operations: MOCK_OPERATIONS[provider],
            vaults: [],
            discoveryPending: true,
            errorCode: "provider_unavailable",
          });
        return json(201, {
          connectionId,
          accountName,
          provider,
          operations: MOCK_OPERATIONS[provider],
          vaults: providerVaultsOf(connectionId),
        });
      },
    },
    {
      method: "POST",
      pattern: /\/vault-providers\/connections\/([^/]+)\/verify$/,
      handle: (match) => {
        const connection = state.connections.find((each) => each.id === match[1]);
        if (!connection) return fail(404, "not_found", "Connection not found.");
        const active = scenarios();
        if (active.has("verify-refused"))
          return fail(401, "provider_auth_invalid", "Saved configuration refused.");
        const base = {
          connectionId: connection.id,
          accountName: connection.accountName,
          provider: connection.provider,
          operations: connection.operations,
        };
        if (active.has("verify-fails"))
          return json(202, {
            ...base,
            vaults: [],
            discoveryPending: true,
            errorCode: "provider_unavailable",
          });
        connection.verificationStatus = "ready";
        connection.verifiedAt = new Date().toISOString();
        return json(200, { ...base, vaults: providerVaultsOf(connection.id) });
      },
    },
    {
      method: "PUT",
      pattern: /\/vault-providers\/connections\/([^/]+)\/credentials$/,
      handle: (match, body) => {
        const connection = state.connections.find((each) => each.id === match[1]);
        if (!connection) return fail(404, "not_found", "Connection not found.");
        const rejected = credentialFailure(body.credentials ?? {});
        if (rejected) return rejected;
        // Saved but not checked yet (the API's 202): the page offers Finish connecting.
        if (scenarios().has("renew-pending")) {
          connection.verificationStatus = "pending";
          return json(202, {
            connectionId: connection.id,
            accountName: connection.accountName,
            provider: connection.provider,
            operations: connection.operations,
            vaults: [],
            discoveryPending: true,
            errorCode: "provider_unavailable",
          });
        }
        connection.verifiedAt = new Date().toISOString();
        for (const each of state.vaults) {
          if (each.providerConnectionId !== connection.id) continue;
          Object.assign(each, {
            syncStatus: "ok",
            syncErrorCode: null,
            syncErrorMessage: null,
            lastSyncedAt: new Date().toISOString(),
          });
        }
        return json(200, {
          connectionId: connection.id,
          accountName: connection.accountName,
          provider: connection.provider,
          operations: connection.operations,
          vaults: providerVaultsOf(connection.id),
        });
      },
    },
    {
      method: "DELETE",
      pattern: /\/vault-providers\/connections\/([^/]+)$/,
      handle: (match) => {
        const connectionId = match[1]!;
        if (!state.connections.some((each) => each.id === connectionId))
          return fail(404, "not_found", "Connection not found.");
        const unlinked = state.vaults.filter((each) => each.providerConnectionId === connectionId);
        state.vaults = state.vaults.filter((each) => each.providerConnectionId !== connectionId);
        state.connections = state.connections.filter((each) => each.id !== connectionId);
        return json(200, { unlinkedVaultIds: unlinked.map((each) => each.id) });
      },
    },
    {
      method: "POST",
      pattern: /\/connections\/1password\/install$/,
      handle: (_m, body) => {
        const rejected = tokenFailure(String(body.token ?? ""));
        if (rejected) return rejected;
        const connectionId = mockId(`op-connection-${state.connections.length}`);
        const accountName = body.ownership === "user" ? "my.1password.com" : "acme.1password.com";
        state.connections.push({
          id: connectionId,
          provider: "onepassword",
          ownership: body.ownership,
          accountName,
          label: null,
          planTier: body.planTier ?? "business",
          verifiedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          createdBySubjectId: null,
          canManage: true,
          operations: MOCK_OPERATIONS.onepassword,
          available: true,
        });
        state.providerVaults[connectionId] = [
          { externalVaultId: "op-eng-new", name: "Engineering", itemCount: 42 },
          { externalVaultId: "op-mkt-new", name: "Marketing", itemCount: 7 },
        ];
        return json(201, { connectionId, accountName, vaults: providerVaultsOf(connectionId) });
      },
    },
    {
      method: "PUT",
      pattern: /\/connections\/([^/]+)\/1password\/token$/,
      handle: (match, body) => {
        const connection = state.connections.find((each) => each.id === match[1]);
        if (!connection) return fail(404, "not_found", "Connection not found.");
        const token = String(body.token ?? "");
        const rejected = tokenFailure(token);
        if (rejected) return rejected;
        if (token.includes("other"))
          return fail(
            409,
            "provider_conflict",
            `This token is for other.1password.com, not ${connection.accountName}. Connect it as another 1Password account instead.`,
          );
        connection.verifiedAt = new Date().toISOString();
        if (body.planTier) connection.planTier = body.planTier;
        for (const each of state.vaults) {
          if (each.providerConnectionId !== connection.id) continue;
          each.syncStatus = "ok";
          each.syncErrorCode = null;
          each.syncErrorMessage = null;
          each.lastSyncedAt = new Date().toISOString();
        }
        return json(200, {
          connectionId: connection.id,
          accountName: connection.accountName,
          vaults: providerVaultsOf(connection.id),
        });
      },
    },
    {
      method: "DELETE",
      pattern: /\/connections\/([^/]+)\/1password$/,
      handle: (match) => {
        const connectionId = match[1]!;
        if (!state.connections.some((each) => each.id === connectionId))
          return fail(404, "not_found", "Connection not found.");
        const unlinked = state.vaults.filter((each) => each.providerConnectionId === connectionId);
        state.vaults = state.vaults.filter((each) => each.providerConnectionId !== connectionId);
        state.connections = state.connections.filter((each) => each.id !== connectionId);
        return json(200, { unlinkedVaultIds: unlinked.map((each) => each.id) });
      },
    },
    {
      method: "GET",
      pattern: /\/connections\/([^/]+)\/provider-vaults$/,
      handle: (match) => json(200, { vaults: providerVaultsOf(match[1]!) }),
    },
    {
      method: "POST",
      pattern: /\/connections\/([^/]+)\/managed-vaults$/,
      handle: (match, body) => {
        const base = state.vaults.find((each) => each.source === "onepassword")!;
        const created: VaultSummary = {
          ...base,
          id: mockId(`managed-${body.name}`),
          name: body.name,
          ownerKind: body.ownerKind,
          mode: "read_write",
          providerConnectionId: match[1]!,
          syncStatus: "ok",
          syncErrorCode: null,
          syncErrorMessage: null,
          itemCount: 0,
        };
        state.vaults.push(created);
        return json(201, visibleVault(created));
      },
    },
  ];

  function providerVaultsOf(connectionId: string) {
    return (state.providerVaults[connectionId] ?? []).map((each) => {
      const linked = state.links[`${connectionId}/${each.externalVaultId}`];
      return {
        ...each,
        linkedVaultId: linked && state.vaults.some((vault) => vault.id === linked) ? linked : null,
      };
    });
  }
}

/** Fake tokens: "invalid", "expired" or "rate" in the token fail the way 1Password would. */
function tokenFailure(token: string): Response | null {
  if (token.includes("invalid"))
    return fail(400, "provider_auth_invalid", "Invalid service account token.");
  if (token.includes("expired")) return fail(401, "provider_auth_expired", "Token expired.");
  if (token.includes("rate"))
    return fail(429, "provider_rate_limited", "Rate limited.", {
      retryAt: new Date(MOCK_NOW + 20 * 60_000).toISOString(),
    });
  return null;
}

/**
 * Fake credentials for the other password managers. In the token, signing
 * secret or API key secret: "invalid", "expired", "used" (a spent Keeper
 * one-time token), "locked" (your service), "rate"; "wrong" in a Bitwarden
 * master password; in the address: "offline".
 */
function credentialFailure(credentials: Record<string, string | undefined>): Response | null {
  const secret =
    credentials.token ??
    credentials.oneTimeToken ??
    credentials.signingSecret ??
    credentials.clientSecret ??
    "";
  if ((credentials.endpoint ?? credentials.serverUrl ?? "").includes("offline"))
    return fail(503, "provider_unavailable", "Bitwarden server could not be reached.");
  if ((credentials.masterPassword ?? "").includes("wrong"))
    return fail(
      400,
      "provider_auth_invalid",
      "The master password does not open this Bitwarden account",
    );
  if (secret.includes("used"))
    return fail(400, "provider_auth_invalid", "One-time token already used.");
  if (secret.includes("locked")) return fail(423, "provider_locked", "Vault locked.");
  return tokenFailure(secret);
}

const WORKSPACE_PATH = /\/v1\/workspaces\/([^/]+)(\/.*)$/;
const WORKSPACE_READ = /\/v1\/workspaces(\/[^/]+)?$/;
const OWNED =
  /^\/(vaults(\/|$)|vault-providers\/connections(\/[^/]+(\/(credentials|verify))?)?$|sessions\/[^/]+\/(secrets|vault-policy)$|connections\/(1password\/(install|service-accounts)|[^/]+\/(provider-vaults|managed-vaults|1password|1password\/token))$)/;

/** "capability-off": the workspace's default agent has Secrets switched off. */
function withSecretsOff(workspace: unknown): unknown {
  if (!workspace || typeof workspace !== "object" || !("settings" in workspace)) return workspace;
  const settings = ((workspace as { settings?: Record<string, unknown> }).settings ?? {}) as Record<
    string,
    unknown
  >;
  const defaults = (settings.sessionAgentDefaults ?? {}) as Record<string, unknown>;
  return {
    ...workspace,
    settings: {
      ...settings,
      sessionAgentDefaults: { ...defaults, capabilities: { from: "all", secrets: false } },
    },
  };
}

async function patchWorkspaces(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const body = (await response.clone().json()) as unknown;
  const patched = Array.isArray(body)
    ? body.map(withSecretsOff)
    : body &&
        typeof body === "object" &&
        Array.isArray((body as { workspaces?: unknown }).workspaces)
      ? { ...body, workspaces: (body as { workspaces: unknown[] }).workspaces.map(withSecretsOff) }
      : withSecretsOff(body);
  return json(response.status, patched);
}

export function installSecretsMock(target: Window = window): void {
  const original = target.fetch.bind(target);
  target.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      target.location.href,
    );
    const match = url.pathname.match(WORKSPACE_PATH);
    if (
      scenarios().has("capability-off") &&
      WORKSPACE_READ.test(url.pathname) &&
      (init?.method ?? "GET").toUpperCase() === "GET"
    ) {
      return patchWorkspaces(await original(input, init));
    }
    if (!match || !OWNED.test(match[2]!)) return original(input, init);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const state = stateFor(match[1]!);
    const rest = match[2]!;
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    if (scenarios().has("slow")) await new Promise((resolve) => setTimeout(resolve, 600_000));
    for (const route of routes(state)) {
      if (route.method !== method) continue;
      const exact = rest.match(new RegExp(`^${route.pattern.source}`));
      if (exact) return await route.handle(exact, body, url);
    }
    return fail(404, "not_found", `No mock for ${method} ${rest}`);
  };
}
