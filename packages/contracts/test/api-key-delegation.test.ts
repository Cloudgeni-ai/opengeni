import { describe, expect, test } from "bun:test";

import {
  organizationKeyCreatorGives,
  organizationKeyCreatorRefusal,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
  WORKSPACE_OWNER_PERMISSIONS,
  workspaceAdminDelegates,
  workspaceGrantDelegates,
  workspaceKeyCreator,
  workspaceKeyCreatorSentence,
  workspaceKeyLiteralRefusal,
} from "../src/api-key-delegation";

describe("who can create a workspace API key", () => {
  test("a Workspace admin delegates everything but reading secret values and organization powers", () => {
    const admin = (permission: string) =>
      workspaceAdminDelegates(WORKSPACE_ADMIN_ROLE_PERMISSIONS, ["account:read"], permission);
    expect(admin("members:manage")).toBe(true);
    expect(admin("api_keys:manage")).toBe(true);
    expect(admin("terminal:attach")).toBe(true);
    expect(admin("secrets:read")).toBe(false);
    expect(admin("billing:read")).toBe(false);
  });

  test("names the least workspace role that can create it", () => {
    expect(workspaceKeyCreator(["sessions:read", "members:manage"])).toBe("workspace_admin");
    expect(workspaceKeyCreator(["sessions:read", "secrets:read"])).toBe("workspace_owner");
    expect(workspaceKeyCreator(["billing:manage"])).toBeNull();
  });

  test("says it in one sentence", () => {
    expect(workspaceKeyCreatorSentence(["api_keys:manage"])).toBe(
      "A workspace admin can create it.",
    );
    expect(workspaceKeyCreatorSentence(["members:manage", "secrets:read"])).toBe(
      "Only a workspace owner can create a key that reads secret values.",
    );
    expect(workspaceKeyCreatorSentence(["account:admin"])).toBeNull();
  });

  test("the API's refusal keeps its prefix and names who can create the key", () => {
    expect(workspaceKeyLiteralRefusal(["secrets:read"], ["sessions:read", "secrets:read"])).toBe(
      "cannot delegate missing literal permissions: secrets:read. Only a workspace owner can create a key that reads secret values.",
    );
    expect(workspaceKeyLiteralRefusal(["billing:manage"], ["billing:manage"])).toBe(
      "cannot delegate missing literal permissions: billing:manage",
    );
  });

  test("a Workspace owner holds every workspace-literal power", () => {
    expect(WORKSPACE_OWNER_PERMISSIONS).toContain("members:manage");
    expect(WORKSPACE_OWNER_PERMISSIONS).toContain("secrets:read");
    expect(WORKSPACE_ADMIN_ROLE_PERMISSIONS).not.toContain("secrets:read");
  });
});

describe("who can give an organization key a permission", () => {
  const grants: Record<string, { permissions: string[]; permissionMode?: "explicit" }> = {
    team: { permissions: ["workspace:read", "secrets:read"] },
    ops: { permissions: ["workspace:admin", "sessions:read"], permissionMode: "explicit" },
  };
  const admin = {
    organizationPermissions: ["account:read", "members:manage", "workspace:create"],
    administersOrganization: true,
    workspaceGrant: (workspaceId: string) => grants[workspaceId],
  };
  const selected = (...workspaceIds: string[]) => ({ kind: "selected" as const, workspaceIds });

  test("an organization admin gives everyday work everywhere, secret values only where they read them", () => {
    expect(organizationKeyCreatorGives(admin, { kind: "all" }, "sessions:create")).toBe(true);
    expect(organizationKeyCreatorGives(admin, selected("team"), "secrets:read")).toBe(true);
    expect(organizationKeyCreatorGives(admin, selected("team", "ops"), "secrets:read")).toBe(false);
    // Every workspace includes ones created later.
    expect(organizationKeyCreatorGives(admin, { kind: "all" }, "secrets:read")).toBe(false);
    expect(organizationKeyCreatorGives(admin, { kind: "all" }, "workspace:create")).toBe(true);
    expect(organizationKeyCreatorGives(admin, selected("team"), "billing:read")).toBe(false);
    expect(organizationKeyCreatorGives(admin, selected("team"), "api_keys:manage")).toBe(false);
  });

  test("anyone else gives only what their own grant holds in each workspace", () => {
    const agent = { ...admin, administersOrganization: false };
    expect(organizationKeyCreatorGives(agent, selected("ops"), "sessions:read")).toBe(true);
    // An explicit workspace:admin is literal, not everything.
    expect(organizationKeyCreatorGives(agent, selected("ops"), "sessions:create")).toBe(false);
    expect(organizationKeyCreatorGives(agent, { kind: "all" }, "sessions:read")).toBe(false);
    expect(workspaceGrantDelegates(undefined, [], "workspace:read")).toBe(false);
    expect(
      workspaceGrantDelegates({ permissions: ["workspace:admin"] }, [], "sessions:create"),
    ).toBe(true);
  });

  test("the refusal says what to do about it", () => {
    expect(organizationKeyCreatorRefusal(["secrets:read"], "all")).toContain("created later");
    expect(organizationKeyCreatorRefusal(["secrets:read"], "selected")).toContain(
      "Choose only workspaces where you have them.",
    );
    expect(organizationKeyCreatorRefusal(["billing:read"], "all")).toBe(
      "You can't give a key permissions you don't have yourself: billing:read.",
    );
    // Organization powers are named apart: choosing workspaces doesn't help them.
    expect(organizationKeyCreatorRefusal(["workspace:create", "secrets:read"], "all")).toBe(
      "You can't give a key permissions you don't have yourself: workspace:create. You can't give a key for every workspace permissions you don't have in all of them, including ones created later: secrets:read. Choose specific workspaces where you have them.",
    );
  });
});
