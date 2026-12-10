import { describe, expect, test } from "bun:test";

import {
  organizationLandingWorkspaceId,
  organizationSettingsWorkspaceId,
} from "@opengeni/react/app/lib/org";
import {
  organizationSettingsAccess,
  resolveOrganizationSettingsSection,
} from "./organization-settings-access";
import { organizationSettingsDescription } from "../components/settings/organization-settings-pages";
import type { AccessContext, Workspace } from "@opengeni/react/app/types";

const managed = { productAccessMode: "managed", auth: { mode: "managedSession" } } as const;
const local = { productAccessMode: "local", auth: { mode: "none" } } as const;

function context(
  role: "owner" | "admin" | "member" | undefined,
  permissions: string[],
  workspaceGrants: { workspaceId: string; accountId: string; permissions: string[] }[] = [],
): AccessContext {
  return {
    mode: "managed",
    subjectId: "user:alex",
    defaultAccountId: "acme",
    accountGrants: [{ accountId: "acme", subjectId: "user:alex", role, permissions }],
    workspaceGrants: workspaceGrants.map((grant) => ({ ...grant, subjectId: "user:alex" })),
  } as unknown as AccessContext;
}

function visible(
  role: "owner" | "admin" | "member" | undefined,
  permissions: string[],
  clientConfig: typeof managed | typeof local = managed,
  workspaceGrants: { workspaceId: string; accountId: string; permissions: string[] }[] = [],
): string[] {
  return [
    ...organizationSettingsAccess({
      accessContext: context(role, permissions, workspaceGrants),
      clientConfig: clientConfig as never,
      accountId: "acme",
    }).visibleSections,
  ].sort();
}

describe("organization settings access", () => {
  test("only a signed-in human owner can authorize recurring credit charges", () => {
    const access = (
      role: "owner" | "admin" | "member",
      subjectId = "user:alex",
      authMode = "managedSession",
      accountId = "acme",
      permissions = ["billing:manage"],
    ) =>
      organizationSettingsAccess({
        accessContext: { ...context(role, permissions), subjectId },
        clientConfig: { ...managed, auth: { mode: authMode } } as never,
        accountId,
      });
    expect(access("owner").canManageAutomaticTopUp).toBe(true);
    expect(access("admin").canManageAutomaticTopUp).toBe(false);
    expect(access("member").canManageAutomaticTopUp).toBe(false);
    expect(access("owner", "api_key:k1").canManageAutomaticTopUp).toBe(false);
    expect(access("owner", "service:worker").canManageAutomaticTopUp).toBe(false);
    expect(access("owner", "user:alex", "deploymentKey").canManageAutomaticTopUp).toBe(false);
    expect(access("owner", "user:alex", "none").canManageAutomaticTopUp).toBe(false);
    expect(
      access("owner", "user:alex", "managedSession", "different-org").canManageAutomaticTopUp,
    ).toBe(false);
    expect(
      access("owner", "user:alex", "managedSession", "acme", ["billing:read"])
        .canManageAutomaticTopUp,
    ).toBe(false);
  });

  test("owners see every page", () => {
    expect(
      visible("owner", [
        "account:read",
        "account:admin",
        "workspace:create",
        "billing:read",
        "billing:manage",
        "api_keys:manage",
      ]),
    ).toEqual(
      [
        "agents",
        "billing",
        "developer",
        "general",
        "insights",
        "integrations",
        "models",
        "people",
        "security",
        "shared",
        "workspaces",
      ].sort(),
    );
  });

  test("members see only what they can use: Models, their agents, People (names only) and security", () => {
    // Models shows a member their own Personal workspace's default and allowed models.
    // Every member connects their own coding agents to the organization MCP server.
    // People shows a member who is in the organization, by name only.
    // General only renames the organization, so members don't get it.
    expect(visible("member", ["account:read"])).toEqual(["agents", "models", "people", "security"]);
    // Single-user local mode has no people, and a key or service is no member.
    expect(visible("member", ["account:read"], local)).not.toContain("people");
    expect([
      ...organizationSettingsAccess({
        accessContext: {
          ...context("member", ["account:read"]),
          subjectId: "api_key:k1",
        } as AccessContext,
        clientConfig: managed as never,
        accountId: "acme",
      }).visibleSections,
    ]).not.toContain("people");
  });

  test("a session without an organization membership gets no Models page", () => {
    expect(visible(undefined, ["account:read"])).toEqual(["security"]);
  });

  test("owners and admins manage organization Knowledge; members don't", () => {
    const access = (
      role: "owner" | "admin" | "member",
      permissions: string[],
      clientConfig: typeof managed | typeof local = managed,
    ) =>
      organizationSettingsAccess({
        accessContext: context(role, permissions, []),
        clientConfig: clientConfig as never,
        accountId: "acme",
      });
    const admin = access("admin", ["account:read", "members:manage", "billing:read"]);
    expect(admin.canManageOrganizationKnowledge).toBe(true);
    // Billing stays the owner's.
    expect(admin.canManageBilling).toBe(false);
    // The unusual-spend alert switch is an organization setting admins change.
    expect(admin.canManageUnusualSpendAlerts).toBe(true);
    const owner = access("owner", ["account:read", "account:admin", "billing:manage"]);
    expect(owner.canManageOrganizationKnowledge).toBe(true);
    expect(owner.canManageUnusualSpendAlerts).toBe(true);
    const member = access("member", ["account:read"]);
    expect(member.canManageOrganizationKnowledge).toBe(false);
    expect(member.canManageUnusualSpendAlerts).toBe(false);
    expect(access("member", ["account:read", "billing:read"]).canManageUnusualSpendAlerts).toBe(
      false,
    );
    // The admin role counts only in a signed-in session, as on the server.
    expect(
      access("admin", ["account:read"], {
        productAccessMode: "managed",
        auth: { mode: "none" },
      } as never).canManageOrganizationKnowledge,
    ).toBe(false);
  });

  test("the deployment's access key administers the organization's model accounts", () => {
    // A configured key is an account owner with account:admin but no person:
    // it is not an owner-or-admin session, yet the API and the database
    // accept it for the organization's subscription accounts, so Models opens.
    const deploymentKey = { productAccessMode: "managed", auth: { mode: "deploymentKey" } };
    const access = (permissions: string[]) =>
      organizationSettingsAccess({
        accessContext: context("owner", permissions),
        clientConfig: deploymentKey as never,
        accountId: "acme",
      });
    const key = access(["account:read", "account:admin"]);
    expect(key.administrator).toBe(false);
    expect(key.modelsAdministrator).toBe(true);
    expect(key.visibleSections.has("models")).toBe(true);
    // A key without account:admin still gets no Models page.
    const reader = access(["account:read"]);
    expect(reader.modelsAdministrator).toBe(false);
    expect(reader.visibleSections.has("models")).toBe(false);
  });

  test("a member without account:admin is no models administrator", () => {
    const member = organizationSettingsAccess({
      accessContext: context("member", ["account:read"]),
      clientConfig: managed as never,
      accountId: "acme",
    });
    expect(member.modelsAdministrator).toBe(false);
    const owner = organizationSettingsAccess({
      accessContext: context("owner", ["account:read", "account:admin"]),
      clientConfig: managed as never,
      accountId: "acme",
    });
    expect(owner).toMatchObject({ administrator: true, modelsAdministrator: true });
  });

  test("owners and admins manage organization integrations and keys; only the owner makes a service account an admin", () => {
    const access = (
      role: "owner" | "admin" | "member",
      permissions: string[],
      clientConfig: typeof managed | typeof local = managed,
    ) =>
      organizationSettingsAccess({
        accessContext: context(role, permissions, []),
        clientConfig: clientConfig as never,
        accountId: "acme",
      });
    const admin = access("admin", ["account:read", "members:manage", "billing:read"]);
    expect(admin.canManageOrganizationIntegrations).toBe(true);
    expect(admin.canMakeServiceAccountAdmin).toBe(false);
    // Admins manage member-level keys and service accounts; owner-level ones stay the owner's.
    expect(admin.canManageOrganizationApiKeys).toBe(true);
    expect(admin.canManageOwnerLevelApiKeys).toBe(false);
    expect(admin.visibleSections.has("developer")).toBe(true);
    const owner = access("owner", ["account:read", "account:admin", "api_keys:manage"]);
    expect(owner.canManageOrganizationIntegrations).toBe(true);
    expect(owner.canMakeServiceAccountAdmin).toBe(true);
    expect(owner.canManageOrganizationApiKeys).toBe(true);
    expect(owner.canManageOwnerLevelApiKeys).toBe(true);
    expect(access("owner", ["account:admin"], local).canManageOrganizationIntegrations).toBe(true);
    const member = access("member", ["account:read"]);
    expect(member.canManageOrganizationIntegrations).toBe(false);
    expect(member.canManageOrganizationApiKeys).toBe(false);
    expect(member.visibleSections.has("developer")).toBe(false);
    // Without a signed-in session the admin role counts for nothing, as on the server.
    const signedOut = access("admin", ["account:read"], {
      productAccessMode: "managed",
      auth: { mode: "none" },
    } as never);
    expect(signedOut.canManageOrganizationIntegrations).toBe(false);
    expect(signedOut.canManageOrganizationApiKeys).toBe(false);
    expect(signedOut.visibleSections.has("developer")).toBe(false);
  });

  test("a workspace admin also sees Models, for the workspaces they administer", () => {
    const grants = [
      { workspaceId: "ws-team", accountId: "acme", permissions: ["workspace:admin"] },
      { workspaceId: "ws-other", accountId: "acme", permissions: ["workspace:read"] },
      { workspaceId: "ws-elsewhere", accountId: "other", permissions: ["workspace:admin"] },
    ];
    expect(visible("member", ["account:read"], managed, grants)).toEqual([
      "agents",
      "models",
      "people",
      "security",
    ]);
    expect(
      organizationSettingsAccess({
        accessContext: context("member", ["account:read"], grants),
        clientConfig: managed as never,
        accountId: "acme",
      }).administeredWorkspaceIds,
    ).toEqual(["ws-team"]);
    // A Personal workspace grant (no workspace:admin) is not administering one.
    expect(
      organizationSettingsAccess({
        accessContext: context(
          "member",
          ["account:read"],
          [
            {
              workspaceId: "ws-me",
              accountId: "acme",
              permissions: ["workspace:read", "connections:write"],
            },
          ],
        ),
        clientConfig: managed as never,
        accountId: "acme",
      }).administeredWorkspaceIds,
    ).toEqual([]);
  });

  test("the single local user administers without a People page", () => {
    const pages = visible("owner", ["account:admin"], local);
    expect(pages).toContain("workspaces");
    expect(pages).not.toContain("people");
    // The organization MCP server signs in managed people only.
    expect(pages).not.toContain("agents");
  });

  test("a hidden page falls back to the first page the person can use", () => {
    const sections = new Set(["general", "security"] as const);
    expect(resolveOrganizationSettingsSection("people", sections)).toBe("general");
    // The retired organization identity page's old links land on General.
    expect(resolveOrganizationSettingsSection("identity", sections)).toBe("general");
    expect(resolveOrganizationSettingsSection("security", sections)).toBe("security");
    expect(resolveOrganizationSettingsSection(null, sections)).toBe("general");
  });
});

describe("organization helpers for the picker", () => {
  const workspaces = [
    { id: "ws-member", accountId: "member", name: "Member workspace", kind: "shared" },
    { id: "ws-a", accountId: "a", name: "Main", kind: "shared" },
    { id: "ws-b-personal", accountId: "b", name: "Alpha", kind: "personal" },
    { id: "ws-b-z", accountId: "b", name: "Zulu", kind: "shared" },
    { id: "ws-c-personal", accountId: "c", name: "Personal workspace", kind: "personal" },
  ] as Workspace[];

  test("switching organization lands on its first shared workspace, else the Personal one", () => {
    expect(organizationLandingWorkspaceId(workspaces, "b")).toBe("ws-b-z");
    expect(organizationLandingWorkspaceId(workspaces, "c")).toBe("ws-c-personal");
    expect(organizationLandingWorkspaceId(workspaces, "empty")).toBeNull();
  });

  test("organization settings open through an accessible workspace of that organization", () => {
    expect(organizationSettingsWorkspaceId(workspaces, "a", "ws-a")).toBe("ws-a");
    expect(organizationSettingsWorkspaceId(workspaces, "b", "ws-a")).toBe("ws-b-personal");
    expect(organizationSettingsWorkspaceId(workspaces, "b", "ws-b-z")).toBe("ws-b-z");
    expect(organizationSettingsWorkspaceId(workspaces, "empty", "ws-a")).toBeNull();
  });

  test("switching organization returns to the workspace last used there, while it is still open", () => {
    expect(organizationLandingWorkspaceId(workspaces, "b", "ws-b-personal")).toBe("ws-b-personal");
    // Gone, or in another organization: fall back to the first shared workspace.
    expect(organizationLandingWorkspaceId(workspaces, "b", "ws-deleted")).toBe("ws-b-z");
    expect(organizationLandingWorkspaceId(workspaces, "b", "ws-a")).toBe("ws-b-z");
    expect(organizationLandingWorkspaceId(workspaces, "b", null)).toBe("ws-b-z");
  });

  test("creating workspaces follows Organization settings > Workspaces: owners and admins only", () => {
    const pages = (role: "owner" | "admin" | "member", permissions: string[]) =>
      organizationSettingsAccess({
        accessContext: context(role, permissions),
        clientConfig: managed as never,
        accountId: "acme",
      }).visibleSections.has("workspaces");
    expect(pages("owner", ["account:admin"])).toBe(true);
    expect(pages("admin", ["account:read", "workspace:create"])).toBe(true);
    expect(pages("member", ["account:read"])).toBe(false);
  });
});

describe("People subtitle", () => {
  test("members, who see names only, aren't told about roles", () => {
    expect(organizationSettingsDescription("people", "Acme")).toBe(
      "Everyone in Acme, with one role each and a private Personal workspace.",
    );
    expect(organizationSettingsDescription("people", "Acme", false)).toBe("Everyone in Acme.");
  });
});
