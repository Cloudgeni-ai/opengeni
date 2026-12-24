import { describe, expect, test } from "bun:test";
import {
  type AccessGrant,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type Permission,
} from "@opengeni/contracts";
import {
  EXTERNAL_CONVERSATION_PERMISSIONS,
  EXTERNAL_PERSONAL_SETUP_PERMISSIONS,
} from "@opengeni/contracts/external-member-defaults";
import { managedPersonalWorkspacePermissions } from "@opengeni/db";
import { hasPermission, requirePermission } from "../src/access";
import {
  carryTurnPersonLimit,
  limitGrantToTurnPerson,
  toolPermissionWithheldFromTurnPerson,
} from "../src/access/turn-person";

const agentGrant = (
  permissions: Permission[],
  permissionMode?: AccessGrant["permissionMode"],
): AccessGrant => ({
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  subjectId: "worker:first-party-mcp",
  principalKind: "agent_attempt",
  permissions,
  ...(permissionMode ? { permissionMode } : {}),
});
const limited = (
  agent: Permission[],
  person: Permission[],
  options: { mode?: AccessGrant["permissionMode"]; subjectId?: string; left?: boolean } = {},
) => {
  const grant = agentGrant(agent, options.mode);
  limitGrantToTurnPerson(grant, {
    subjectId: options.subjectId ?? "user:member",
    permissions: person,
    left: options.left ?? false,
  });
  return grant;
};
const may = (grant: AccessGrant, permission: Permission) =>
  hasPermission(grant.permissions, permission, grant.permissionMode);

describe("an agent's grant limited to the person its turn works for", () => {
  test("without a person nothing changes", () => {
    const grant = agentGrant(["goals:manage"]);
    limitGrantToTurnPerson(grant, null);
    expect(grant.permissions).toEqual(["goals:manage"]);
  });

  test("keeps only what both hold", () => {
    const grant = limited(["goals:manage", "files:read"], ["files:read", "rigs:manage"]);
    expect(grant.permissions).toEqual(["files:read"]);
  });

  test("a person who holds it all changes nothing the chat may do", () => {
    const defaults = [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS];
    for (const person of [["workspace:admin"] as Permission[], managedPersonalWorkspacePermissions])
      expect(limited(defaults, person).permissions).toEqual(defaults);
  });

  test("a broad permission the person lacks still covers the narrow ones they hold", () => {
    const admin = limited(["workspace:admin"], ["workspace:read", "sessions:read"]);
    expect(may(admin, "sessions:read")).toBe(true);
    expect(may(admin, "sessions:control")).toBe(false);
    expect(may(admin, "workspace:admin")).toBe(false);

    const secrets = limited(["secrets:write"], ["secrets:personal"]);
    expect(may(secrets, "secrets:personal")).toBe(true);
    expect(may(secrets, "secrets:write")).toBe(false);

    const connections = limited(["connections:write"], ["connections:personal"]);
    expect(may(connections, "connections:personal")).toBe(true);
    expect(may(connections, "connections:write")).toBe(false);
  });

  test("never gives what the chat was not given", () => {
    const grant = limited(["workspace:read"], ["workspace:admin", "secrets:read"]);
    expect(grant.permissions).toEqual(["workspace:read"]);
    const explicit = limited(["workspace:admin"], ["goals:manage"], { mode: "explicit" });
    expect(may(explicit, "goals:manage")).toBe(false);
  });

  test("reads old names of the secret permissions both ways", () => {
    expect(may(limited(["secrets:use"], ["variable-sets:use"]), "secrets:use")).toBe(true);
    expect(may(limited(["variable-sets:use"], ["secrets:use"]), "secrets:use")).toBe(true);
    expect(may(limited(["secrets:write"], ["environments:manage"]), "secrets:write")).toBe(true);
  });

  test("reading secret values needs the literal permission of both", () => {
    expect(may(limited(["secrets:read"], ["workspace:admin"]), "secrets:read")).toBe(false);
    expect(may(limited(["secrets:read"], ["secrets:read"]), "secrets:read")).toBe(true);
    expect(may(limited(["workspace:admin"], ["secrets:read"]), "secrets:read")).toBe(false);
  });

  test("leaves what a membership never states", () => {
    const grant = limited(["codemode:call", "members:manage", "goals:manage"], ["workspace:read"]);
    expect(grant.permissions).toContain("codemode:call");
    expect(may(grant, "goals:manage")).toBe(false);
  });

  test("an external person with exactly the unstated defaults is not limited", () => {
    const external = { subjectId: "external_user:one" };
    const defaults = [...EXTERNAL_CONVERSATION_PERMISSIONS];
    for (const held of [defaults, [...EXTERNAL_PERSONAL_SETUP_PERMISSIONS]])
      expect(may(limited(["goals:manage"], held, external), "goals:manage")).toBe(true);
    for (const held of [defaults.slice(1), [...defaults, "rigs:use" as const]])
      expect(may(limited(["goals:manage"], held, external), "goals:manage")).toBe(false);
    // The same list on somebody with an account was chosen by an administrator.
    expect(may(limited(["goals:manage"], defaults), "goals:manage")).toBe(false);
  });

  // Written out on purpose. If this fails, somebody changed what the SDK gives
  // an external user by default. People added earlier keep the old list, and
  // `holdsUnchosenExternalDefaults` in turn-person.ts recognises only the lists
  // it knows: without the old one, those people's running chats lose every
  // tool the list doesn't name. Keep recognising the old list there, add it to
  // the test above, and only then change this one.
  test("the defaults this rule recognises are the ones it was written for", () => {
    const conversation: Permission[] = [
      "workspace:read",
      "sessions:create",
      "sessions:read",
      "sessions:control",
      "files:upload",
      "files:read",
      "mcp_servers:attach",
    ];
    expect([...EXTERNAL_CONVERSATION_PERMISSIONS]).toEqual(conversation as never);
    expect([...EXTERNAL_PERSONAL_SETUP_PERMISSIONS]).toEqual([
      ...conversation,
      "connections:personal",
    ] as never);
  });

  test("a fresh copy of the grant carries the limit, and limiting twice is the same", () => {
    const grant = limited(["goals:manage", "files:read"], ["files:read"]);
    const fresh = agentGrant(["goals:manage", "files:read"]);
    carryTurnPersonLimit(grant, fresh);
    expect(fresh.permissions).toEqual(["files:read"]);
    limitGrantToTurnPerson(fresh, {
      subjectId: "user:member",
      permissions: ["goals:manage"],
      left: false,
    });
    expect(fresh.permissions).toEqual(["goals:manage"]);
  });
});

describe("the refusal", () => {
  test("says it is the person when only they lack it, and speaks of the caller otherwise", () => {
    const grant = limited(["goals:manage"], ["files:read"]);
    expect(() => requirePermission(grant, "goals:manage")).toThrow(
      "The person this turn works for doesn't have permission to manage goals in this workspace, so nothing was done. A workspace admin can change that. Don't retry it in this turn.",
    );
    expect(() => requirePermission(grant, "files:read")).toThrow(
      "You don't have permission to open files.",
    );
    // No permission helps somebody who left: another person has to go on.
    expect(() =>
      requirePermission(limited(["goals:manage"], [], { left: true }), "goals:manage"),
    ).toThrow(
      "The person this turn works for no longer has access to this workspace, so nothing was done. Someone who has access must send a message in this chat to continue the work. Don't retry it in this turn.",
    );
  });

  test("names the first permission a tool is missing, and spares the chat's own ending", () => {
    const grant = limited(
      ["documents:search", "files:read", "goals:manage", "sessions:control"],
      ["documents:search"],
    );
    expect(toolPermissionWithheldFromTurnPerson(grant, "knowledge_search")).toBeNull();
    expect(toolPermissionWithheldFromTurnPerson(grant, "knowledge_retain_file")).toBe("files:read");
    expect(toolPermissionWithheldFromTurnPerson(grant, "goal_set")).toBe("goals:manage");
    for (const tool of ["goal_complete", "goal_pause", "wait_for_input"] as const)
      expect(toolPermissionWithheldFromTurnPerson(grant, tool)).toBeNull();
    // One of several is enough.
    const either = limited(
      ["scheduled_tasks:manage", "scheduled_tasks:run"],
      ["scheduled_tasks:run"],
    );
    expect(toolPermissionWithheldFromTurnPerson(either, "scheduled_tasks_list")).toBeNull();
    expect(toolPermissionWithheldFromTurnPerson(either, "scheduled_tasks_create")).toBe(
      "scheduled_tasks:manage",
    );
  });
});
