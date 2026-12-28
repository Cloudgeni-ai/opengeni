import { describe, expect, test } from "bun:test";
import {
  OrganizationAccessPolicy,
  OrganizationAccessPreset,
  OrganizationActor,
  OrganizationWorkspaceScope,
  Permission,
  isReadOnlyPermissionSet,
  normalizePermission,
  normalizeOrganizationAccessPolicy,
  organizationAccessPolicyToStore,
  organizationAccessPresetPermissions,
  readStoredOrganizationAccessPolicy,
} from "../src";

const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("organization access policy", () => {
  test("exports the stable presets and actors", () => {
    expect(OrganizationAccessPreset.options).toEqual(["read_only", "full", "custom"]);
    expect(OrganizationActor.options).toEqual(["user", "organization"]);
  });

  test("read-only includes every read/list/view/search scope except secret values", () => {
    const permissions = organizationAccessPresetPermissions("read_only");
    expect(permissions).toEqual(
      Permission.options.filter(
        (permission) =>
          /:(read|list|view|search)$/.test(permission) &&
          normalizePermission(permission) === permission &&
          permission !== "secrets:read",
      ),
    );
    for (const permission of [
      "account:read",
      "stream:view",
      "documents:search",
      "secrets:list",
      "billing:read",
    ] as const)
      expect(permissions).toContain(permission);
    expect(permissions).not.toContain("secrets:read");
    expect(permissions).not.toContain("variable-sets:read");
    // Reading secret values changes nothing, so Custom can add it and stay read-only.
    expect(isReadOnlyPermissionSet([...permissions, "secrets:read", "variable-sets:read"])).toBe(
      true,
    );
    expect(isReadOnlyPermissionSet(permissions)).toBe(true);
    expect(isReadOnlyPermissionSet([])).toBe(true);
    expect(isReadOnlyPermissionSet(["sessions:read"])).toBe(true);
    expect(isReadOnlyPermissionSet(["sessions:control"])).toBe(false);
    expect(isReadOnlyPermissionSet(["environments:use"])).toBe(false);
  });

  test("full contains every nondeprecated scope and custom is never implicitly expanded", () => {
    expect(organizationAccessPresetPermissions("full")).toEqual(
      Permission.options.filter(
        (p) => !p.startsWith("environments:") && !p.startsWith("variable-sets:"),
      ),
    );
    for (const permission of organizationAccessPresetPermissions("full"))
      expect(normalizePermission(permission)).toBe(permission);
    expect(organizationAccessPresetPermissions("custom")).toEqual([]);
    const permissions = organizationAccessPresetPermissions("full");
    permissions.pop();
    expect(organizationAccessPresetPermissions("full").length).toBe(Permission.options.length - 8);
  });

  test("normalization maps aliases, deduplicates, orders and recomputes preset without granting", () => {
    const input = {
      preset: "full" as const,
      permissions: [
        "environments:use",
        "sessions:read",
        "variable-sets:use",
        "sessions:read",
      ] as const,
      workspaceScope: { kind: "selected" as const, workspaceIds: [second, first] },
    };
    const policy = normalizeOrganizationAccessPolicy({
      ...input,
      permissions: [...input.permissions],
    });
    expect(policy).toEqual({
      preset: "custom",
      permissions: ["sessions:read", "secrets:use"],
      workspaceScope: { kind: "selected", workspaceIds: [first, second] },
    });
    expect(input.workspaceScope.workspaceIds).toEqual([second, first]);
    expect(OrganizationAccessPolicy.parse(policy)).toEqual(policy);
    for (const preset of ["read_only", "full"] as const) {
      expect(
        normalizeOrganizationAccessPolicy({
          preset: "custom",
          permissions: organizationAccessPresetPermissions(preset),
          workspaceScope: { kind: "all" },
        }).preset,
      ).toBe(preset);
    }
    expect(
      normalizeOrganizationAccessPolicy({
        preset: "read_only",
        permissions: ["files:write"],
        workspaceScope: { kind: "all" },
      }).preset,
    ).toBe("custom");
    // A full key saved with the legacy names next to the canonical ones is still full.
    expect(
      normalizeOrganizationAccessPolicy({
        preset: "custom",
        permissions: [...Permission.options],
        workspaceScope: { kind: "all" },
      }),
    ).toEqual({
      preset: "full",
      permissions: organizationAccessPresetPermissions("full"),
      workspaceScope: { kind: "all" },
    });
  });

  test("selected scope validates unique normalized UUIDs, up to 500; empty reaches nothing", () => {
    expect(
      OrganizationWorkspaceScope.safeParse({ kind: "selected", workspaceIds: [] }).success,
    ).toBe(true);
    expect(
      OrganizationWorkspaceScope.safeParse({
        kind: "selected",
        workspaceIds: [first, first.toUpperCase()],
      }).success,
    ).toBe(false);
    expect(
      OrganizationWorkspaceScope.safeParse({ kind: "selected", workspaceIds: ["other"] }).success,
    ).toBe(false);
    expect(
      OrganizationWorkspaceScope.safeParse({ kind: "all", workspaceIds: [first] }).success,
    ).toBe(false);
    expect(
      OrganizationWorkspaceScope.safeParse({
        kind: "selected",
        workspaceIds: Array.from({ length: 501 }, () => crypto.randomUUID()),
      }).success,
    ).toBe(false);
    expect(
      OrganizationWorkspaceScope.parse({ kind: "selected", workspaceIds: [first.toUpperCase()] }),
    ).toEqual({ kind: "selected", workspaceIds: [first] });
  });

  test("permissions are required even when the caller chooses a preset", () => {
    expect(
      OrganizationAccessPolicy.safeParse({ preset: "full", workspaceScope: { kind: "all" } })
        .success,
    ).toBe(false);
    expect(
      OrganizationAccessPolicy.safeParse({
        preset: "custom",
        permissions: ["unknown:read"],
        workspaceScope: { kind: "all" },
      }).success,
    ).toBe(false);
  });

  test("a policy is stored without the names its broad ones include, and read with them", () => {
    const all = { kind: "all" } as const;
    for (const preset of ["full", "read_only"] as const) {
      const policy = normalizeOrganizationAccessPolicy({
        preset,
        permissions: organizationAccessPresetPermissions(preset),
        workspaceScope: all,
      });
      const stored = organizationAccessPolicyToStore(policy);
      expect(stored.preset).toBe(preset);
      expect(stored.permissions).not.toContain("connections:personal");
      expect(stored.permissions).not.toContain("secrets:personal");
      expect(readStoredOrganizationAccessPolicy(stored)).toEqual(policy);
    }
    // Chosen on its own, a narrow name is what the policy gives.
    const own = {
      preset: "custom",
      permissions: ["secrets:personal"],
      workspaceScope: all,
    } as const;
    expect(organizationAccessPolicyToStore({ ...own, permissions: [...own.permissions] })).toEqual({
      ...own,
      permissions: [...own.permissions],
    });
  });

  test("a stored name this release doesn't know gives nothing and doesn't break the rest", () => {
    const stored = {
      preset: "custom",
      permissions: ["later:permission", "sessions:read"],
      workspaceScope: { kind: "selected", workspaceIds: [second, first] },
      later: true,
    };
    expect(readStoredOrganizationAccessPolicy(stored)).toEqual({
      preset: "custom",
      permissions: ["sessions:read"],
      workspaceScope: { kind: "selected", workspaceIds: [first, second] },
    });
    // A request is still held to the names that exist.
    expect(OrganizationAccessPolicy.safeParse(stored).success).toBe(false);
    // Where a policy reaches is never guessed.
    expect(() =>
      readStoredOrganizationAccessPolicy({ ...stored, workspaceScope: { kind: "later" } }),
    ).toThrow();
  });
});
