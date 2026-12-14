import { describe, expect, test } from "bun:test";

import {
  administersWorkspaceThroughOrganization,
  changesOwnWorkspaceAccess,
  grantManagesWorkspaceMembers,
} from "../src/workspace-member-management";

describe("workspace member management", () => {
  const person = { signedInPerson: true, organizationRole: "admin", workspaceKind: "shared" };

  test("organization owners and admins signed in as themselves manage shared workspaces", () => {
    expect(administersWorkspaceThroughOrganization(person)).toBe(true);
    expect(administersWorkspaceThroughOrganization({ ...person, organizationRole: "owner" })).toBe(
      true,
    );
    for (const refused of [
      { ...person, organizationRole: "member" },
      { ...person, organizationRole: null },
      { ...person, workspaceKind: "personal" },
      { ...person, signedInPerson: false },
    ]) {
      expect(administersWorkspaceThroughOrganization(refused)).toBe(false);
    }
  });

  test("only organization authority lets someone change their own grant", () => {
    expect(changesOwnWorkspaceAccess(person)).toBe(true);
    expect(changesOwnWorkspaceAccess({ ...person, organizationRole: "member" })).toBe(false);
  });

  test("admin and members:manage grants manage people", () => {
    expect(grantManagesWorkspaceMembers(["workspace:read", "workspace:admin"])).toBe(true);
    expect(grantManagesWorkspaceMembers(["members:manage"])).toBe(true);
    expect(grantManagesWorkspaceMembers(["workspace:read", "sessions:create"])).toBe(false);
  });
});
