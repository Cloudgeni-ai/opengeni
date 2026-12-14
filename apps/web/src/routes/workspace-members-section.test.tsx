import { describe, expect, test } from "bun:test";

import { workspaceAccessLevels } from "@opengeni/react/app/lib/permissions";
import { roleMenuActions } from "@opengeni/react/ui/access-list";

import {
  initialsOf,
  lastWorkspaceManager,
  toAccessMember,
  workspaceRoleLabel,
  workspaceRoleOf,
} from "./workspace-members-section";

const viewer = workspaceAccessLevels.find((level) => level.role === "viewer")!;

describe("workspace access rows", () => {
  test("an owner grant reads as Owner, never as custom access", () => {
    const owner = {
      subjectId: "dev",
      subjectLabel: "Local dev",
      role: "owner",
      permissions: ["workspace:read", "workspace:admin", "billing:manage"],
      createdAt: "2026-08-10T12:00:00.000Z",
    };
    expect(workspaceRoleOf(owner)).toEqual({ role: "owner" });
    expect(workspaceRoleLabel(owner)).toBe("Owner");
    const row = toAccessMember(owner, "dev");
    expect(row.isOwner).toBe(true);
    expect(row.isYou).toBe(true);
    expect(row.roleLockedReason).toBeTruthy();
  });

  test("a named role with hand-picked permissions is custom and can go back to its role", () => {
    const edited = { role: "viewer", permissions: [...viewer.permissions, "sessions:create"] };
    expect(workspaceRoleOf(edited)).toEqual({ role: "custom", resetRole: "viewer" });
    expect(workspaceRoleLabel(edited)).toBe("Custom (set via API)");
    expect(workspaceRoleOf({ role: "viewer", permissions: [...viewer.permissions] })).toEqual({
      role: "viewer",
    });
  });

  test("names and initials fall back to the subject", () => {
    const row = toAccessMember(
      {
        subjectId: "service:ci-bot",
        subjectLabel: null,
        role: "member",
        permissions: [],
        createdAt: "2026-08-10T12:00:00.000Z",
      },
      "user:someone",
    );
    expect(row.name).toBe("ci-bot");
    expect(row.kind).toBe("service");
    expect(initialsOf("Maria Chen")).toBe("MC");
    expect(initialsOf("owner@example.com")).toBe("OW");
  });

  test("your own row is yours to change only when your organization role allows it", () => {
    const you = {
      subjectId: "user:me",
      subjectLabel: "Me",
      role: "member",
      permissions: ["workspace:read"],
      createdAt: "2026-08-10T12:00:00.000Z",
    };
    expect(toAccessMember(you, "user:me").managesOwnAccess).toBeUndefined();
    const editable = toAccessMember(you, "user:me", { changesOwnAccess: true });
    expect(editable.managesOwnAccess).toBe(true);
    expect(editable.roleLockedReason).toBeUndefined();
    expect(editable.removeLockedReason).toBe("You can't remove yourself here.");
    expect(
      toAccessMember({ ...you, subjectId: "user:other" }, "user:me", { changesOwnAccess: true })
        .managesOwnAccess,
    ).toBeUndefined();
  });

  test("the only member who manages people keeps that role", () => {
    const row = (subjectId: string, permissions: string[]) => ({
      subjectId,
      subjectLabel: null,
      role: "member",
      permissions,
      createdAt: "2026-08-10T12:00:00.000Z",
    });
    const admin = row("user:admin", ["workspace:admin"]);
    const reader = row("user:viewer", ["workspace:read"]);
    expect(lastWorkspaceManager([admin, reader])).toBe("user:admin");
    expect(lastWorkspaceManager([admin, row("api_key:ops", ["members:manage"])])).toBeNull();
    expect(lastWorkspaceManager([reader])).toBeNull();
    expect(
      toAccessMember(admin, "user:viewer", { lastManagerSubjectId: "user:admin" }).roleLockedReason,
    ).toBe("This workspace needs at least one admin.");
    // Reset and Custom permissions change the role too, so they lock with it.
    const custom = { ...admin, role: "custom", permissions: ["workspace:read", "members:manage"] };
    expect(
      roleMenuActions(
        toAccessMember(custom, "user:viewer", { lastManagerSubjectId: "user:admin" }),
      ),
    ).toEqual({ reset: false, customize: false });
  });
});
