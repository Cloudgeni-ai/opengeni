import { describe, expect, test } from "bun:test";
import {
  normalizeOrganizationAccessPolicy,
  organizationAccessPresetPermissions,
  type Permission,
} from "@opengeni/contracts";

import { lastUsedOrganizationId } from "@/routes/connect-agent";
import {
  ORGANIZATION_PERMISSION_GROUPS,
  accessChoiceFor,
  apiKeyPolicySummary,
  choicePolicy,
  connectedAgentDefaultPolicy,
  creatorCanGive,
  creatorCanGiveInChosenWorkspaces,
  everydayPermissions,
  policySummary,
  presetPermissions,
  serviceAccountFullAccessPermissions,
} from "./organization-access";

describe("Everyday work", () => {
  test("is today's sign-in default, so the preselection is unchanged", () => {
    expect(connectedAgentDefaultPolicy().permissions).toEqual(everydayPermissions());
    const ceiling = new Set(["sessions:read", "sessions:create", "members:manage"]);
    expect(connectedAgentDefaultPolicy(ceiling).permissions).toEqual(everydayPermissions(ceiling));
  });

  test("never reaches people, keys, billing, administration or secret values", () => {
    const everyday = new Set<string>(everydayPermissions());
    for (const permission of [
      "members:manage",
      "api_keys:manage",
      "billing:manage",
      "account:admin",
      "workspace:create",
      "workspace:admin",
      "connections:write",
      "connections:personal",
      "capabilities:manage",
      "secrets:read",
      "secrets:write",
      "terminal:attach",
    ])
      expect(everyday.has(permission)).toBe(false);
    for (const permission of [
      "sessions:create",
      "sessions:control",
      "artifacts:publish",
      "scheduled_tasks:manage",
      "files:write",
      "documents:manage",
      "secrets:use",
      "goals:manage",
    ])
      expect(everyday.has(permission)).toBe(true);
  });

  test("goes to the server as exactly its permissions, limited to the person's access", () => {
    const base = connectedAgentDefaultPolicy();
    const ceiling = new Set(["sessions:read", "sessions:create", "members:manage"]);
    const policy = choicePolicy("everyday", base, ceiling);
    expect(policy.preset).toBe("custom");
    expect([...policy.permissions].sort()).toEqual(["sessions:create", "sessions:read"]);
    const normalized = normalizeOrganizationAccessPolicy(
      policy as Parameters<typeof normalizeOrganizationAccessPolicy>[0],
    );
    expect([...normalized.permissions].sort()).toEqual(["sessions:create", "sessions:read"]);
    // Full access and Read only stay whole presets; the server caps them.
    expect(choicePolicy("full", base, ceiling)).toMatchObject({
      preset: "full",
      permissions: presetPermissions("full"),
    });
  });

  test("reads back as its own choice; anything else picked is Custom", () => {
    const ceiling = new Set(["sessions:read", "sessions:create"]);
    const everyday = { preset: "custom" as const, permissions: everydayPermissions() };
    expect(accessChoiceFor(everyday)).toBe("everyday");
    expect(accessChoiceFor(everyday, ceiling)).toBe("everyday");
    const capped = { preset: "custom" as const, permissions: everydayPermissions(ceiling) };
    expect(accessChoiceFor(capped, ceiling)).toBe("everyday");
    expect(accessChoiceFor(capped)).toBe("custom");
    expect(accessChoiceFor({ preset: "custom", permissions: everydayPermissions().slice(1) })).toBe(
      "custom",
    );
    expect(accessChoiceFor({ preset: "read_only", permissions: [] })).toBe("read_only");
    expect(policySummary({ ...everyday, workspaceScope: { kind: "all" } })).toBe("Everyday work");
    // Organization API keys name their own presets.
    expect(apiKeyPolicySummary({ ...everyday, workspaceScope: { kind: "all" } })).toBe(
      `Custom · ${everydayPermissions().length} permissions`,
    );
    expect(
      policySummary({
        preset: "custom",
        permissions: ["sessions:read"],
        workspaceScope: { kind: "all" },
      }),
    ).toBe("Custom · 1 permission");
  });
});

describe("what an organization admin who isn't the owner can give a key", () => {
  const creator = {
    organizationId: "org",
    accountGrants: [
      {
        accountId: "org",
        permissions: ["account:read", "members:manage", "workspace:create", "billing:read"],
      },
    ],
    workspaceGrants: [
      { accountId: "org", workspaceId: "team", permissions: ["workspace:read", "secrets:read"] },
      { accountId: "other", workspaceId: "ops", permissions: ["secrets:read"] },
    ],
  };

  const all = { kind: "all" } as const;
  const selected = (...workspaceIds: string[]) => ({ kind: "selected" as const, workspaceIds });

  test("everyday work everywhere, secret values only where they read them", () => {
    expect(creatorCanGive(creator, all, "sessions:write")).toBe(true);
    expect(creatorCanGive(creator, selected("team", "ops"), "sessions:write")).toBe(true);
    expect(creatorCanGive(creator, selected("team"), "secrets:read")).toBe(true);
    // Another organization's grant doesn't count.
    expect(creatorCanGive(creator, selected("team", "ops"), "secrets:read")).toBe(false);
    // Every workspace includes ones created later, where they hold nothing yet.
    expect(creatorCanGive(creator, all, "secrets:read")).toBe(false);
    expect(creatorCanGive(creator, all, "members:manage")).toBe(false);
    // Secret values are theirs to give for Team, so only chosen workspaces are the limit.
    expect(creatorCanGiveInChosenWorkspaces(creator, "secrets:read", ["team", "ops"])).toBe(true);
    expect(creatorCanGiveInChosenWorkspaces(creator, "members:manage", ["team"])).toBe(false);
    // Only workspaces a key can choose count (never a Personal one).
    expect(creatorCanGiveInChosenWorkspaces(creator, "secrets:read", ["ops"])).toBe(false);
  });

  test("organization powers only from their own organization grant", () => {
    expect(creatorCanGive(creator, all, "billing:read")).toBe(true);
    expect(creatorCanGive(creator, all, "billing:manage")).toBe(false);
    expect(creatorCanGive(creator, selected("team"), "account:admin")).toBe(false);
    expect(creatorCanGive(creator, selected("team"), "usage_allowances:manage")).toBe(false);
  });
});

describe("connected agent sign-in defaults", () => {
  test("starts with Read only plus exactly the everyday-work set", () => {
    const policy = connectedAgentDefaultPolicy();
    expect(policy.preset).toBe("custom");
    expect(policy.workspaceScope).toEqual({ kind: "all" });
    const readOnly = new Set<string>(organizationAccessPresetPermissions("read_only"));
    expect(
      (policy.permissions as string[]).filter((permission) => !readOnly.has(permission)).sort(),
    ).toEqual(
      [
        "artifacts:publish",
        "documents:manage",
        "files:upload",
        "files:write",
        "github:use",
        "goals:manage",
        "rigs:use",
        "scheduled_tasks:manage",
        "scheduled_tasks:run",
        "secrets:use",
        "sessions:control",
        "sessions:create",
        "stream:acknowledge",
      ].filter((permission) => !readOnly.has(permission)),
    );
    for (const permission of [
      "secrets:read",
      "secrets:write",
      "connections:write",
      "capabilities:manage",
      "github:manage",
      "enrollments:manage",
      "rigs:manage",
      "terminal:attach",
      "codemode:call",
      "mcp_servers:attach",
      "workspace:admin",
      "agents:read",
      "billing:manage",
      "members:manage",
      "api_keys:manage",
      "account:admin",
      "billing:manage",
      "usage_allowances:manage",
    ])
      expect(policy.permissions).not.toContain(permission as Permission);
    // The server keeps it as given: a valid Custom set, nothing added.
    const normalized = normalizeOrganizationAccessPolicy(
      policy as Parameters<typeof normalizeOrganizationAccessPolicy>[0],
    );
    expect([...normalized.permissions].sort() as string[]).toEqual(
      [...policy.permissions].sort() as string[],
    );
  });

  test("nothing beyond the person's own access starts checked", () => {
    const policy = connectedAgentDefaultPolicy(new Set(["sessions:read", "artifacts:read"]));
    expect(policy.permissions.sort()).toEqual(["artifacts:read", "sessions:read"]);
  });

  test("app data has its own group in the permission list", () => {
    const apps = ORGANIZATION_PERMISSION_GROUPS.find(
      (group) => group.label === "Apps and artifacts",
    );
    expect(apps?.permissions).toEqual(["artifacts:read", "artifacts:publish"]);
  });

  test("picks the organization of the workspace last used, else none", () => {
    const request = {
      organizations: [
        { id: "personal", workspaces: [{ id: "w-personal" }] },
        { id: "team", workspaces: [{ id: "w-team" }] },
      ],
    } as unknown as Parameters<typeof lastUsedOrganizationId>[0];
    expect(lastUsedOrganizationId(request, "w-team")).toBe("team");
    expect(lastUsedOrganizationId(request, "gone")).toBeNull();
    expect(lastUsedOrganizationId(request, null)).toBeNull();
  });
});

describe("service account Full access", () => {
  test("is everything the role allows; a member's leaves out people, keys and billing", () => {
    expect(serviceAccountFullAccessPermissions("admin")).toEqual(
      organizationAccessPresetPermissions("full"),
    );
    const member = serviceAccountFullAccessPermissions("member");
    for (const permission of [
      "account:admin",
      "members:manage",
      "billing:manage",
      "api_keys:manage",
      "usage_allowances:manage",
    ])
      expect(member).not.toContain(permission as Permission);
    expect(member).toContain("workspace:admin");
    expect(member).toContain("workspace:create");
  });

  test("a key holding a member's Full access reads as Full member access, as the server stores it", () => {
    const stored = normalizeOrganizationAccessPolicy({
      preset: "custom",
      permissions: [...serviceAccountFullAccessPermissions("member")].reverse(),
      workspaceScope: { kind: "all" },
    });
    expect(stored.preset).toBe("custom");
    expect(apiKeyPolicySummary(stored)).toBe("Full member access");
    expect(apiKeyPolicySummary({ ...stored, permissions: stored.permissions.slice(1) })).toBe(
      `Custom · ${stored.permissions.length - 1} permissions`,
    );
    const full = normalizeOrganizationAccessPolicy({
      preset: "full",
      permissions: organizationAccessPresetPermissions("full"),
      workspaceScope: { kind: "all" },
    });
    expect(apiKeyPolicySummary(full)).toBe("Full access");
  });

  test("reads legacy aliases and connections:write as the member set, as the server does", () => {
    const member = serviceAccountFullAccessPermissions("member");
    expect(member).toContain("secrets:list");
    expect(member).toContain("secrets:use");
    expect(member).toContain("connections:personal");
    const legacy = member
      .filter((permission) => permission !== "connections:personal")
      .map(
        (permission): Permission =>
          permission === "secrets:list"
            ? "variable-sets:list"
            : permission === "secrets:use"
              ? "environments:use"
              : permission,
      );
    const policy = { preset: "custom" as const, workspaceScope: { kind: "all" as const } };
    expect(apiKeyPolicySummary({ ...policy, permissions: legacy })).toBe("Full member access");
    // Without connections:write, connections:personal is really missing.
    const fewer = legacy.filter((permission) => permission !== "connections:write");
    expect(apiKeyPolicySummary({ ...policy, permissions: fewer })).toBe(
      `Custom · ${fewer.length} permissions`,
    );
  });
});
