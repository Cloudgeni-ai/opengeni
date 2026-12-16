import { describe, expect, test } from "bun:test";

import {
  canChangeOwnWorkspaceAccess,
  canContributeWorkspaceContent,
  canManageWorkspaceMembers,
  canManageWorkspaceSettings,
  hasWorkspacePermission,
  buildApiKeyPermissionGroups,
  buildWorkspaceMemberPermissionGroups,
  delegableApiKeyPermissions,
  fixedOrganizationApiKeyPermissions,
  workspaceAccessLevels,
  isWorkspacePermissionDenied,
  lacksWorkspacePermission,
} from "@opengeni/react/app/lib/permissions";

describe("workspace member permission groups", () => {
  test("members connect their own accounts without gaining integration administration", () => {
    const member = workspaceAccessLevels.find((level) => level.role === "member")!;
    expect(member.permissions).toContain("connections:read");
    // Workspace-owned provider keys and the Slack bot also check capabilities:manage.
    expect(member.permissions).toContain("connections:write");
    expect(member.permissions).not.toContain("capabilities:manage");
  });

  test("member contains artifacts:read", () => {
    const member = workspaceAccessLevels.find((level) => level.role === "member")!;
    expect(member.permissions).toContain("artifacts:read");
    // Everyone in the workspace may create and publish artifacts.
    expect(member.permissions).toContain("artifacts:publish");
  });

  test("member is a full teammate: a superset of viewer without settings powers", () => {
    const level = (role: string) => workspaceAccessLevels.find((item) => item.role === role)!;
    const member = new Set(level("member").permissions);
    expect(level("viewer").permissions.filter((permission) => !member.has(permission))).toEqual([]);
    expect(level("member").permissions.every((p) => level("admin").permissions.includes(p))).toBe(
      true,
    );
    for (const teammate of [
      "stream:control",
      "terminal:attach",
      "codemode:call",
      "files:write",
      "connections:write",
      "mcp_servers:attach",
      "rigs:manage",
      "enrollments:read",
      "artifacts:publish",
    ]) {
      expect(member.has(teammate)).toBe(true);
    }
    for (const administrative of [
      "workspace:admin",
      "members:manage",
      "api_keys:manage",
      "capabilities:manage",
      "github:manage",
      // Enrolling and sharing Connected Machines stays admin-managed.
      "enrollments:manage",
      "variable-sets:manage",
      "secrets:read",
    ]) {
      expect(member.has(administrative)).toBe(false);
    }
  });

  test("only a loaded grant proves a missing workspace permission", () => {
    const context = (permissions: string[]) =>
      ({
        workspaceGrants: [{ workspaceId: "workspace", permissions }],
      }) as unknown as Parameters<typeof lacksWorkspacePermission>[0];
    expect(lacksWorkspacePermission(context(["files:read"]), "workspace", "artifacts:read")).toBe(
      true,
    );
    expect(
      lacksWorkspacePermission(context(["artifacts:read"]), "workspace", "artifacts:read"),
    ).toBe(false);
    expect(
      lacksWorkspacePermission(context(["workspace:admin"]), "workspace", "artifacts:read"),
    ).toBe(false);
    expect(lacksWorkspacePermission(context(["files:read"]), "other", "artifacts:read")).toBe(
      false,
    );
    expect(lacksWorkspacePermission(null, "workspace", "artifacts:read")).toBe(false);
  });

  test("distinguishes access denial from transient connection failures", () => {
    expect(isWorkspacePermissionDenied({ status: 403 })).toBe(true);
    expect(isWorkspacePermissionDenied({ status: 503 })).toBe(false);
    expect(isWorkspacePermissionDenied(new Error("network unavailable"))).toBe(false);
  });
  test("keeps baseline workspace visibility out of the fine-grained editor", () => {
    const permissions = buildWorkspaceMemberPermissionGroups().flatMap(
      (group) => group.permissions,
    );

    expect(permissions).not.toContain("workspace:read");
    expect(buildWorkspaceMemberPermissionGroups().map((group) => group.label)).not.toContain(
      "Workspace",
    );
    expect(buildApiKeyPermissionGroups().flatMap((group) => group.permissions)).toContain(
      "workspace:read",
    );
  });
});

describe("organization API key delegation", () => {
  test("pins the immutable organization-key permission contract", () => {
    expect(fixedOrganizationApiKeyPermissions).toEqual([
      "account:read",
      "workspace:create",
      "workspace:read",
      "workspace:admin",
      "api_keys:manage",
    ]);
    expect(fixedOrganizationApiKeyPermissions).not.toContain("secrets:read");
  });
});

describe("workspace API key delegation", () => {
  test("workspace admin cannot delegate missing literal organization or workspace powers", () => {
    const delegable = delegableApiKeyPermissions(["workspace:admin", "api_keys:manage"]);
    for (const permission of [
      "account:read",
      "account:admin",
      "workspace:create",
      "billing:read",
      "billing:manage",
      "members:manage",
      "secrets:read",
    ]) {
      expect(delegable.has(permission)).toBe(false);
    }
    expect(delegable.has("files:read")).toBe(true);
  });

  test("only literal grants from the matching authorities enable high-trust permissions", () => {
    const delegable = delegableApiKeyPermissions(
      ["workspace:admin", "members:manage"],
      ["account:read", "billing:manage"],
    );
    expect(delegable.has("members:manage")).toBe(true);
    expect(delegable.has("billing:manage")).toBe(true);
    expect(delegable.has("account:read")).toBe(true);
    expect(delegable.has("account:admin")).toBe(false);
    expect(delegable.has("billing:read")).toBe(false);
    expect(delegable.has("secrets:read")).toBe(false);
  });

  test("a non-admin grant cannot borrow the organization's permissions", () => {
    expect(delegableApiKeyPermissions(["api_keys:manage"], ["billing:manage"])).toEqual(
      new Set(["api_keys:manage"]),
    );
  });
});

describe("Personal workspace settings", () => {
  test("uses the current owner's active membership without expanding admin powers", () => {
    const workspace = { id: "personal", accountId: "org", kind: "personal" as const };
    const context = {
      mode: "managed" as const,
      subjectId: "user:owner",
      defaultAccountId: "org",
      defaultWorkspaceId: "personal",
      accountGrants: [],
      workspaceGrants: [
        {
          workspaceId: "personal",
          accountId: "org",
          subjectId: "user:owner",
          permissions: ["workspace:read"],
        },
      ],
    };
    const self = {
      identity: { credentialGeneration: 1, managedUserId: "owner", subjectId: "user:owner" },
      memberships: [
        {
          id: "membership",
          organizationId: "org",
          status: "active" as const,
          personalWorkspaceId: "personal",
        },
      ],
    };
    expect(canManageWorkspaceSettings(context, workspace, self)).toBe(true);
    for (const permission of ["workspace:admin", "members:manage", "api_keys:manage"]) {
      expect(hasWorkspacePermission(context, workspace.id, permission)).toBe(false);
    }
    expect(canManageWorkspaceSettings(context, workspace, null)).toBe(false);
    expect(canManageWorkspaceSettings(context, workspace, { ...self, memberships: [] })).toBe(
      false,
    );
    expect(
      canManageWorkspaceSettings({ ...context, subjectId: "user:other" }, workspace, self),
    ).toBe(false);
    expect(canManageWorkspaceSettings({ ...context, workspaceGrants: [] }, workspace, self)).toBe(
      false,
    );
    expect(
      canManageWorkspaceSettings(context, { ...workspace, accountId: "other-org" }, self),
    ).toBe(false);
    expect(canManageWorkspaceSettings(context, { ...workspace, kind: "shared" }, self)).toBe(false);
    expect(
      canManageWorkspaceSettings(context, workspace, {
        ...self,
        memberships: [{ ...self.memberships[0]!, personalWorkspaceId: "different-workspace" }],
      }),
    ).toBe(false);
  });
});

describe("shared workspace content (instructions, name, custom models)", () => {
  const workspace = {
    id: "44444444-4444-4444-8444-444444444444",
    accountId: "11111111-1111-4111-8111-111111111111",
    kind: "shared" as const,
  };
  const context = (permissions: string[], extra: Record<string, unknown> = {}) =>
    ({
      mode: "managed",
      subjectId: "user:kari",
      accountGrants: [],
      workspaceGrants: [
        {
          workspaceId: workspace.id,
          accountId: workspace.accountId,
          subjectId: "user:kari",
          permissions,
          principalKind: "human_session",
        },
      ],
      defaultAccountId: workspace.accountId,
      defaultWorkspaceId: workspace.id,
      ...extra,
    }) as Parameters<typeof canContributeWorkspaceContent>[0];
  const member = ["workspace:read", "sessions:create", "documents:manage"];

  test("a member who can start chats may change it; a viewer may not", () => {
    expect(canContributeWorkspaceContent(context(member), workspace, null)).toBe(true);
    expect(canManageWorkspaceSettings(context(member), workspace, null)).toBe(false);
    expect(
      canContributeWorkspaceContent(context(["workspace:read", "sessions:read"]), workspace, null),
    ).toBe(false);
    expect(canContributeWorkspaceContent(context(["workspace:admin"]), workspace, null)).toBe(true);
  });

  test("only a person signed in as themselves, in the workspace's own organization", () => {
    expect(
      canContributeWorkspaceContent(
        context(member, { credential: { kind: "api_key" } }),
        workspace,
        null,
      ),
    ).toBe(false);
    expect(
      canContributeWorkspaceContent(
        context(member, { subjectId: "external_user:abc" }),
        workspace,
        null,
      ),
    ).toBe(false);
    expect(
      canContributeWorkspaceContent(
        context(member),
        { ...workspace, accountId: "other-org" },
        null,
      ),
    ).toBe(false);
    expect(canContributeWorkspaceContent(context(member), null, null)).toBe(false);
  });

  test("a delegated credential or a service acting for the member does not show the controls", () => {
    const withGrant = (grant: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      context(member, {
        workspaceGrants: [
          {
            workspaceId: workspace.id,
            accountId: workspace.accountId,
            subjectId: "user:kari",
            permissions: member,
            principalKind: "human_session",
            ...grant,
          },
        ],
        ...extra,
      });
    expect(canContributeWorkspaceContent(withGrant({}), workspace, null)).toBe(true);
    expect(
      canContributeWorkspaceContent(withGrant({ metadata: { delegated: true } }), workspace, null),
    ).toBe(false);
    expect(
      canContributeWorkspaceContent(
        withGrant({ serviceInitiator: { kind: "service" } }),
        workspace,
        null,
      ),
    ).toBe(false);
    expect(
      canContributeWorkspaceContent(
        withGrant(
          { subjectId: "dev", metadata: { delegated: true } },
          { mode: "local", subjectId: "dev" },
        ),
        workspace,
        null,
      ),
    ).toBe(false);
    expect(
      canContributeWorkspaceContent(
        withGrant({ subjectId: "dev" }, { mode: "local", subjectId: "dev" }),
        workspace,
        null,
      ),
    ).toBe(true);
  });
});

describe("workspace Members surface", () => {
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const shared = {
    id: "22222222-2222-4222-8222-222222222222",
    accountId: organizationId,
    kind: "shared" as const,
  };
  const personal = {
    ...shared,
    id: "33333333-3333-4333-8333-333333333333",
    kind: "personal" as const,
  };
  const context = (
    role: "owner" | "admin" | "member",
    permissions: string[] = ["workspace:read"],
  ) =>
    ({
      mode: "managed",
      subjectId: "user:me",
      accountGrants: [{ accountId: organizationId, subjectId: "user:me", role, permissions: [] }],
      workspaceGrants: [
        {
          workspaceId: shared.id,
          accountId: organizationId,
          subjectId: "user:me",
          permissions,
        },
      ],
    }) as unknown as Parameters<typeof canManageWorkspaceMembers>[0];

  test("organization owners and admins manage any shared workspace's members", () => {
    expect(canManageWorkspaceMembers(context("owner"), shared, true)).toBe(true);
    expect(canManageWorkspaceMembers(context("admin"), shared, true)).toBe(true);
    expect(canManageWorkspaceMembers(context("owner"), { ...shared, id: "other" }, true)).toBe(
      true,
    );
  });

  test("members need their own grant; Personal workspaces and non-managed sessions never qualify", () => {
    expect(canManageWorkspaceMembers(context("member"), shared, true)).toBe(false);
    expect(canManageWorkspaceMembers(context("member", ["members:manage"]), shared, true)).toBe(
      true,
    );
    expect(canManageWorkspaceMembers(context("owner"), personal, true)).toBe(false);
    expect(canManageWorkspaceMembers(context("owner"), shared, false)).toBe(false);
    expect(
      canManageWorkspaceMembers(context("owner"), { ...shared, accountId: "other-org" }, true),
    ).toBe(false);
  });

  test("organization owners and admins change their own role; workspace-only admins don't", () => {
    expect(canChangeOwnWorkspaceAccess(context("admin"), shared, true)).toBe(true);
    expect(canChangeOwnWorkspaceAccess(context("owner", ["workspace:admin"]), shared, true)).toBe(
      true,
    );
    // Managing people only through the workspace grant could lock them out.
    expect(canChangeOwnWorkspaceAccess(context("member", ["workspace:admin"]), shared, true)).toBe(
      false,
    );
    expect(canChangeOwnWorkspaceAccess(context("admin"), personal, true)).toBe(false);
    expect(canChangeOwnWorkspaceAccess(context("admin"), shared, false)).toBe(false);
    expect(
      canChangeOwnWorkspaceAccess(context("admin"), { ...shared, accountId: "other-org" }, true),
    ).toBe(false);
  });
});
