import { describe, expect, test } from "bun:test";
import type { VaultItem, VaultSummary } from "@opengeni/react";

import {
  acceptsItem,
  connectionAttention,
  connectionName,
  creatableTypes,
  everListed,
  healthLabel,
  HOSTED_OPERATIONS,
  LEGACY_PROVIDER_OPERATIONS,
  lockedText,
  needsAttention,
  PROVIDER_IDS,
  removalLabel,
  renewalNotice,
  sourceHome,
  stillPending,
  unavailableProviders,
  vaultHealth,
  vaultOperations,
  writesPausedReason,
  type VaultProviderOperations,
} from "./vault-providers";

let nextId = 0;

function vault(overrides: Partial<VaultSummary> = {}): VaultSummary {
  nextId += 1;
  return {
    id: `00000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`,
    workspaceId: "ws",
    ownerKind: "workspace",
    ownerLabel: "Platform engineering",
    rootSessionId: null,
    name: `Vault ${nextId}`,
    description: null,
    source: "opengeni",
    mode: "read_write",
    syncStatus: "ok",
    syncErrorCode: null,
    syncErrorMessage: null,
    lastSyncedAt: null,
    rateLimitedUntil: null,
    providerConnectionId: null,
    availability: null,
    isDefault: false,
    itemCount: 0,
    canWrite: true,
    canManage: true,
    generation: 1,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

const PROTON: VaultProviderOperations = {
  ...LEGACY_PROVIDER_OPERATIONS,
  createItemTypes: ["login", "note"],
  updateItem: false,
  removeField: false,
  archiveKind: "trash",
  createTotp: false,
  updateTotp: false,
};

function item(overrides: Partial<Pick<VaultItem, "type" | "fields">> = {}) {
  return { type: "login" as const, fields: [], ...overrides } as Pick<VaultItem, "type" | "fields">;
}

describe("what a vault can do", () => {
  test("hosted vaults do everything; an old server's provider vault keeps 1Password's rules", () => {
    expect(vaultOperations(vault())).toEqual(HOSTED_OPERATIONS);
    expect(vaultOperations(vault({ source: "onepassword" }))).toEqual(LEGACY_PROVIDER_OPERATIONS);
  });

  test("read-only links and people who can't write narrow the provider's operations", () => {
    const proton = vault({ source: "protonpass", providerOperations: PROTON });
    expect(creatableTypes(vaultOperations(proton))).toEqual(["login", "note"]);
    for (const narrowed of [
      { ...proton, mode: "read_only" as const },
      { ...proton, canWrite: false },
    ]) {
      const operations = vaultOperations(narrowed);
      expect(creatableTypes(operations)).toEqual([]);
      expect(operations.archiveItem).toBe(false);
      expect(operations.archiveKind).toBe("none");
      expect(operations.readFiles).toBe(true);
    }
  });

  test("files need file writes and passkeys are never created", () => {
    expect(
      creatableTypes({
        ...HOSTED_OPERATIONS,
        createItemTypes: ["file", "passkey", "login"],
        writeFiles: false,
      }),
    ).toEqual(["login"]);
  });

  test("a copy goes only where its type, files and one-time codes fit", () => {
    const proton = vault({ source: "protonpass", providerOperations: PROTON });
    const totp = { kind: "totp" } as VaultItem["fields"][number];
    const file = { kind: "file" } as VaultItem["fields"][number];
    expect(acceptsItem(proton, item())).toBe(true);
    expect(acceptsItem(proton, item({ type: "api_key" }))).toBe(false);
    expect(acceptsItem(proton, item({ fields: [totp] }))).toBe(false);
    expect(acceptsItem(vault(), item({ type: "file", fields: [file] }))).toBe(true);
    expect(acceptsItem(vault({ ownerKind: "task" }), item())).toBe(false);
    expect(acceptsItem(vault({ canWrite: false }), item())).toBe(false);
    const passkey = item({ type: "passkey" });
    const bitwarden = vault({ source: "bitwarden", providerOperations: PROTON });
    expect(acceptsItem(bitwarden, passkey)).toBe(PROTON.updateItem);
    expect(
      acceptsItem({ ...bitwarden, providerOperations: { ...PROTON, updateItem: true } }, passkey),
    ).toBe(true);
    expect(acceptsItem({ ...bitwarden, mode: "read_only" }, passkey)).toBe(false);
    expect(acceptsItem(proton, passkey)).toBe(false);
    expect(acceptsItem(vault(), passkey)).toBe(false);
  });

  test("removing says where it happens", () => {
    expect(removalLabel(vault(), "archive")).toBe("Archive");
    expect(removalLabel(vault({ source: "protonpass" }), "trash")).toBe(
      "Move to trash in Proton Pass",
    );
    expect(removalLabel(vault({ source: "onepassword" }), "archive")).toBe("Archive in 1Password");
    expect(sourceHome(vault({ source: "external" }))).toBe("your vault service");
  });

  test("writes wait while the provider refuses, is locked or is down", () => {
    const bitwarden = (overrides: Partial<VaultSummary>) =>
      vault({ source: "bitwarden", providerOperations: PROTON, ...overrides });
    const service = (overrides: Partial<VaultSummary>) =>
      vault({ source: "external", providerOperations: PROTON, ...overrides });
    for (const [paused, reason] of [
      [bitwarden({ syncStatus: "auth_expired" }), "Changes wait until Bitwarden is reconnected."],
      [
        bitwarden({ syncStatus: "error", syncErrorCode: "provider_locked" }),
        "Changes wait until Bitwarden is unlocked.",
      ],
      [
        bitwarden({ freshness: { state: "unavailable" } as VaultSummary["freshness"] }),
        "Changes wait until Bitwarden responds again.",
      ],
      [
        service({ freshness: { state: "unavailable" } as VaultSummary["freshness"] }),
        "Changes wait until your vault service is reachable again.",
      ],
    ] as const) {
      expect(creatableTypes(vaultOperations(paused))).toEqual([]);
      expect(vaultOperations(paused).archiveItem).toBe(false);
      expect(writesPausedReason(paused)).toBe(reason);
      expect(acceptsItem(paused, item())).toBe(false);
    }
    // Stale, rate-limited and incomplete listings still take writes.
    for (const ok of [
      bitwarden({ freshness: { state: "stale" } as VaultSummary["freshness"] }),
      bitwarden({ syncStatus: "rate_limited" }),
      bitwarden({ syncStatus: "error", syncErrorCode: "provider_inventory_incomplete" }),
    ]) {
      expect(creatableTypes(vaultOperations(ok))).toEqual(["login", "note"]);
      expect(writesPausedReason(ok)).toBeNull();
    }
    expect(writesPausedReason(vault({ syncStatus: "auth_expired" }))).toBeNull();
  });
});

describe("a linked vault's health", () => {
  test("failures are their own states, never an empty healthy vault", () => {
    const linked = (overrides: Partial<VaultSummary>) =>
      vault({ source: "bitwarden", ...overrides });
    expect(vaultHealth(vault({ syncStatus: "error" })).kind).toBe("ok");
    expect(vaultHealth(linked({})).kind).toBe("ok");
    expect(
      vaultHealth(linked({ syncErrorCode: "provider_locked", syncStatus: "error" })).kind,
    ).toBe("locked");
    expect(vaultHealth(linked({ syncStatus: "auth_expired" })).kind).toBe("auth_expired");
    expect(
      vaultHealth(linked({ syncStatus: "error", syncErrorCode: "provider_inventory_incomplete" }))
        .kind,
    ).toBe("incomplete");
    expect(
      vaultHealth(
        linked({
          freshness: {
            state: "unavailable",
            lastCheckedAt: null,
            sourceSyncedAt: null,
            source: "cache",
            errorCode: "provider_unavailable",
            retryAt: null,
          },
        }),
      ).kind,
    ).toBe("unavailable");
    expect(
      vaultHealth(
        linked({
          freshness: {
            state: "stale",
            lastCheckedAt: "2026-10-15T09:00:00Z",
            sourceSyncedAt: null,
            source: "cache",
            errorCode: null,
            retryAt: null,
          },
        }),
      ),
    ).toEqual({ kind: "stale", checkedAt: "2026-10-15T09:00:00Z" });
    expect(vaultHealth(linked({ syncStatus: "error", syncErrorMessage: "boom" }))).toEqual({
      kind: "failed",
      message: "boom",
    });
  });

  test("stale is quiet; offline is for machines you run, unavailable for vendors", () => {
    expect(needsAttention({ kind: "stale", checkedAt: null })).toBe(false);
    expect(needsAttention({ kind: "locked" })).toBe(true);
    expect(healthLabel({ kind: "unavailable" }, "external")).toBe("Offline");
    expect(healthLabel({ kind: "unavailable" }, "bitwarden")).toBe("Unavailable");
    expect(healthLabel({ kind: "unavailable" }, "keeper")).toBe("Unavailable");
    expect(healthLabel({ kind: "auth_expired" }, "onepassword")).toBe("Token expired");
    expect(healthLabel({ kind: "auth_expired" }, "keeper")).toBe("Needs reconnect");
    expect(healthLabel({ kind: "stale", checkedAt: null }, "keeper")).toBeNull();
  });

  test("never listed is not the same as empty", () => {
    expect(everListed(vault({ source: "keeper" }))).toBe(false);
    expect(everListed(vault({ source: "keeper", lastSyncedAt: "2026-10-15T09:00:00Z" }))).toBe(
      true,
    );
  });

  test("a connection reports its worst vault, and a server without it first", () => {
    const ok = vault({ source: "keeper" });
    expect(connectionAttention([ok])).toBeNull();
    expect(connectionAttention([ok, vault({ source: "keeper", syncStatus: "error" })])).toBe(
      "sync_failed",
    );
    expect(
      connectionAttention([
        vault({ source: "keeper", syncStatus: "error" }),
        vault({ source: "keeper", syncStatus: "auth_expired" }),
      ]),
    ).toBe("auth_expired");
    expect(connectionAttention([ok], { available: false })).toBe("unavailable_here");
  });

  test("a pending connection asks to finish connecting, after a server without it", () => {
    const ok = vault({ source: "keeper" });
    expect(connectionAttention([], { available: true, verificationStatus: "pending" })).toBe(
      "pending",
    );
    expect(connectionAttention([ok], { available: false, verificationStatus: "pending" })).toBe(
      "unavailable_here",
    );
    expect(connectionAttention([ok], { available: true, verificationStatus: "ready" })).toBeNull();
  });

  test("a verify that is still pending fails with the provider's reason", () => {
    const ready = { discoveryPending: false } as Parameters<typeof stillPending>[0];
    expect(stillPending(ready)).toBe(ready);
    const pending = {
      discoveryPending: true,
      errorCode: "provider_auth_expired",
    } as Parameters<typeof stillPending>[0];
    expect(() => stillPending(pending)).toThrow();
    try {
      stillPending(pending);
    } catch (error) {
      expect((error as { code?: string; status?: number }).code).toBe("provider_auth_expired");
      expect((error as { status?: number }).status).toBe(409);
    }
    const unknown = { discoveryPending: true } as Parameters<typeof stillPending>[0];
    expect(() => stillPending(unknown)).toThrow();
  });

  test("a connection's name falls back from label to account to provider", () => {
    expect(connectionName({ provider: "keeper", label: " Ops ", accountName: "acme" })).toBe("Ops");
    expect(connectionName({ provider: "keeper", label: null, accountName: "acme" })).toBe("acme");
    expect(connectionName({ provider: "protonpass", label: null, accountName: null })).toBe(
      "Proton Pass",
    );
  });
});

describe("which providers this server can connect", () => {
  const NOT_ENABLED = "Not enabled on this server";
  const CLOUD_NOT_ENABLED = {
    awssecretsmanager: NOT_ENABLED,
    azurekeyvault: NOT_ENABLED,
    gcpsecretmanager: NOT_ENABLED,
  };
  const fullCatalog = (unavailable: string[] = []) =>
    PROVIDER_IDS.map((provider) =>
      unavailable.includes(provider)
        ? { provider, available: false, reason: "not_enabled" as const }
        : { provider, available: true, reason: null },
    );

  test("the server's catalog decides, even with no connections yet", () => {
    const catalog = fullCatalog(["protonpass"]);
    expect(unavailableProviders(catalog, [])).toEqual({ protonpass: NOT_ENABLED });
    expect(unavailableProviders(catalog, null)).toEqual({ protonpass: NOT_ENABLED });
    // The catalog wins over a connection's own hint.
    expect(unavailableProviders(catalog, [{ provider: "keeper", available: false }])).toEqual({
      protonpass: NOT_ENABLED,
    });
  });

  test("a provider an older server's catalog leaves out is one it can't connect", () => {
    const older = fullCatalog().filter(
      (each) => !["awssecretsmanager", "azurekeyvault", "gcpsecretmanager"].includes(each.provider),
    );
    expect(unavailableProviders(older, [], ["user", "workspace"])).toEqual(CLOUD_NOT_ENABLED);
  });

  test("someone who connects only for themselves can't connect a cloud secret store", () => {
    const catalog = fullCatalog(["azurekeyvault"]);
    expect(unavailableProviders(catalog, [], ["user"])).toEqual({
      awssecretsmanager: "Needs workspace access",
      azurekeyvault: NOT_ENABLED,
      gcpsecretmanager: "Needs workspace access",
    });
    expect(unavailableProviders(catalog, [], ["user", "workspace"])).toEqual({
      azurekeyvault: NOT_ENABLED,
    });
  });

  test("an older server without a catalog hints through its connections and has no cloud stores", () => {
    expect(unavailableProviders(undefined, null)).toEqual(CLOUD_NOT_ENABLED);
    expect(
      unavailableProviders(undefined, [
        { provider: "keeper", available: false },
        { provider: "onepassword", available: true },
      ]),
    ).toEqual({ keeper: NOT_ENABLED, ...CLOUD_NOT_ENABLED });
  });
});

describe("renewing a connection's access", () => {
  test("a checked renewal is a success", () => {
    expect(renewalNotice("protonpass", {})).toEqual({ tone: "success", title: "Token replaced" });
    expect(renewalNotice("keeper", { discoveryPending: false }).tone).toBe("success");
  });

  test("a saved but unchecked renewal is not a success and never asks again", () => {
    const keeper = renewalNotice("keeper", { discoveryPending: true });
    expect(keeper.tone).toBe("warning");
    expect(keeper.title).toBe("Saved the new device");
    expect(keeper.description).toContain("Finish connecting");
    expect(keeper.description).toContain("you don't need a new token");
    const bitwarden = renewalNotice("bitwarden", { discoveryPending: true });
    expect(bitwarden.title).toBe("Saved the new API key");
    expect(bitwarden.description).toContain("you don't need to enter it again");
  });
});

describe("a locked provider", () => {
  test("names where it is locked in that provider's words", () => {
    expect(lockedText("protonpass", "connect")).toBe(
      "Proton Pass says this session is locked. Unlock Proton Pass, then connect again.",
    );
    expect(lockedText("external", "retry")).toBe(
      "Your service says its vault is locked. Unlock it there, then try again.",
    );
    expect(lockedText("keeper", "retry")).toBe("Keeper is locked. Unlock it, then try again.");
    for (const provider of ["protonpass", "external", "keeper", "bitwarden"] as const) {
      expect(lockedText(provider, "connect")).not.toContain("bridge");
    }
  });
});
