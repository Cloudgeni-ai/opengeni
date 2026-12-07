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
  choicePolicy,
  connectedAgentDefaultPolicy,
  everydayPermissions,
  policySummary,
  presetPermissions,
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
    expect(
      policySummary({ ...everyday, workspaceScope: { kind: "all" } }, { everyday: false }),
    ).toBe(`Custom · ${everydayPermissions().length} permissions`);
    expect(
      policySummary({
        preset: "custom",
        permissions: ["sessions:read"],
        workspaceScope: { kind: "all" },
      }),
    ).toBe("Custom · 1 permission");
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
