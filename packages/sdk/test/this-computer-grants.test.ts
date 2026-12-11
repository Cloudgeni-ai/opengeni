import { describe, expect, test } from "bun:test";

import type { UserResourceAuthorityGrant, UserResourceAuthoritySummary } from "../src/types";

import {
  COMPUTER_NOT_LISTED_CODE,
  ComputerNotListedError,
  allowAgentsOnComputer,
  disallowAgentsOnComputer,
  isComputerNotListedError,
  type ComputerGrantClient,
} from "../src/this-computer";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const MACHINE = "22222222-2222-4222-8222-222222222222";

function grant(overrides: Partial<UserResourceAuthorityGrant>): UserResourceAuthorityGrant {
  return {
    grantId: crypto.randomUUID(),
    targetWorkspaceId: WORKSPACE,
    targetSessionId: null,
    action: "connected_machine.use",
    mode: "always",
    context: "user_private",
    authorityEpoch: null,
    generation: 1,
    status: "active",
    expiresAt: null,
    delegation: {} as UserResourceAuthorityGrant["delegation"],
    ...overrides,
  };
}

function authority(
  resourceId: string,
  grants: UserResourceAuthorityGrant[] = [],
): UserResourceAuthoritySummary {
  return {
    authorityId: `authority-${resourceId}`,
    resourceKind: "connected_machine",
    resourceId,
    originWorkspaceId: WORKSPACE,
    generation: 1,
    status: "active",
    grants,
  };
}

function client(pages: UserResourceAuthoritySummary[][]) {
  const issued: Array<{ authorityId: string; context: string; acknowledged: unknown }> = [];
  const cursors: Array<string | undefined> = [];
  const api: ComputerGrantClient = {
    listUserResourceAuthorities: async (_workspaceId, options) => {
      cursors.push(options.cursor);
      const index = options.cursor ? Number(options.cursor) : 0;
      return {
        scope: "user",
        authorities: pages[index] ?? [],
        nextCursor: index + 1 < pages.length ? String(index + 1) : null,
      };
    },
    issueUserResourceGrant: async (_workspaceId, authorityId, request) => {
      issued.push({
        authorityId,
        context: request.context,
        acknowledged: request.workspaceSharedAcknowledged,
      });
      return { scope: "user", grant: grant({ context: request.context }) };
    },
  };
  return { api, issued, cursors };
}

describe("allowAgentsOnComputer", () => {
  test("gives standing permission for private and shared chats", async () => {
    const h = client([[authority("other"), authority(MACHINE)]]);
    await allowAgentsOnComputer(h.api, WORKSPACE, MACHINE);
    expect(h.issued).toEqual([
      { authorityId: `authority-${MACHINE}`, context: "user_private", acknowledged: undefined },
      { authorityId: `authority-${MACHINE}`, context: "workspace_shared", acknowledged: true },
    ]);
  });

  test("leaves permission that already stands alone", async () => {
    const h = client([
      [
        authority(MACHINE, [
          grant({ context: "user_private" }),
          // Not standing: for one chat, revoked, another workspace, expired.
          grant({ context: "workspace_shared", mode: "session", targetSessionId: "s" }),
          grant({ context: "workspace_shared", status: "revoked" }),
          grant({ context: "workspace_shared", targetWorkspaceId: "elsewhere" }),
          grant({ context: "workspace_shared", expiresAt: "2000-01-01T00:00:00.000Z" }),
        ]),
      ],
    ]);
    await allowAgentsOnComputer(h.api, WORKSPACE, MACHINE);
    expect(h.issued.map((entry) => entry.context)).toEqual(["workspace_shared"]);
  });

  test("follows pages to find the computer", async () => {
    const h = client([[authority("a")], [authority("b")], [authority(MACHINE)]]);
    await allowAgentsOnComputer(h.api, WORKSPACE, MACHINE);
    expect(h.cursors).toEqual([undefined, "1", "2"]);
    expect(h.issued).toHaveLength(2);
  });

  test("says so when the computer isn't listed", async () => {
    const h = client([[authority("other")]]);
    const caught = await allowAgentsOnComputer(h.api, WORKSPACE, MACHINE).then(
      () => null,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(ComputerNotListedError);
    expect(caught).toMatchObject({
      name: "ComputerNotListedError",
      code: COMPUTER_NOT_LISTED_CODE,
      message: "This computer isn't listed as yours yet. Try again.",
    });
    expect(isComputerNotListedError(caught)).toBe(true);
    expect(h.issued).toHaveLength(0);
  });

  test("a failure to list the computer is not mistaken for it not being listed", async () => {
    const api: ComputerGrantClient = {
      listUserResourceAuthorities: async () => {
        throw new Error("server unavailable");
      },
      issueUserResourceGrant: async () => {
        throw new Error("must not grant");
      },
    };
    const caught = await allowAgentsOnComputer(api, WORKSPACE, MACHINE).then(
      () => null,
      (error: unknown) => error,
    );
    expect((caught as Error).message).toBe("server unavailable");
    expect(isComputerNotListedError(caught)).toBe(false);
  });
});

describe("isComputerNotListedError", () => {
  test("recognizes the code on an error rebuilt from a response", () => {
    expect(isComputerNotListedError({ status: 404, code: "computer_not_listed" })).toBe(true);
    expect(
      isComputerNotListedError(Object.assign(new Error("x"), { code: "computer_not_listed" })),
    ).toBe(true);
  });

  test("rejects everything else", () => {
    expect(isComputerNotListedError(new Error("This computer isn't listed as yours yet."))).toBe(
      false,
    );
    expect(isComputerNotListedError({ code: "not_found" })).toBe(false);
    expect(isComputerNotListedError("computer_not_listed")).toBe(false);
    expect(isComputerNotListedError(null)).toBe(false);
    expect(isComputerNotListedError(undefined)).toBe(false);
  });
});

describe("disallowAgentsOnComputer", () => {
  function revoking(authorities: UserResourceAuthoritySummary[]) {
    const revoked: Array<{ workspaceId: string; grantId: string }> = [];
    const issued: Array<{ workspaceId: string; authorityId: string; context: string }> = [];
    const api = {
      listUserResourceAuthorities: async () => ({
        scope: "user" as const,
        authorities,
        nextCursor: null,
      }),
      issueUserResourceGrant: async (
        workspaceId: string,
        authorityId: string,
        request: { context: "user_private" | "workspace_shared" },
      ) => {
        issued.push({ workspaceId, authorityId, context: request.context });
        return {
          scope: "user" as const,
          grant: grant({ grantId: "marker", context: request.context }),
        };
      },
      revokeUserResourceGrant: async (workspaceId: string, grantId: string) => {
        revoked.push({ workspaceId, grantId });
        return {};
      },
    };
    return { api, revoked, issued };
  }

  test("takes back only the standing permission in this workspace", async () => {
    const keep = [
      grant({ grantId: "one-chat", mode: "session", targetSessionId: "s" }),
      grant({ grantId: "revoked", status: "revoked" }),
      grant({ grantId: "elsewhere", targetWorkspaceId: "elsewhere" }),
    ];
    const h = revoking([
      authority(MACHINE, [
        grant({ grantId: "private", context: "user_private" }),
        grant({ grantId: "shared", context: "workspace_shared" }),
        ...keep,
      ]),
    ]);
    await disallowAgentsOnComputer(h.api, WORKSPACE, MACHINE);
    expect(h.revoked).toEqual([
      { workspaceId: WORKSPACE, grantId: "private" },
      { workspaceId: WORKSPACE, grantId: "shared" },
    ]);
    expect(h.issued).toEqual([]);
  });

  test("remembers it is off where nothing was recorded yet", async () => {
    // On by default where it was connected, before any standing permission.
    const h = revoking([
      authority(MACHINE, [grant({ grantId: "one-chat", mode: "session", targetSessionId: "s" })]),
    ]);
    await disallowAgentsOnComputer(h.api, WORKSPACE, MACHINE);
    expect(h.issued).toEqual([
      { workspaceId: WORKSPACE, authorityId: `authority-${MACHINE}`, context: "user_private" },
    ]);
    expect(h.revoked).toEqual([{ workspaceId: WORKSPACE, grantId: "marker" }]);
  });

  test("records nothing more when it is already off here", async () => {
    const h = revoking([authority(MACHINE, [grant({ grantId: "off", status: "revoked" })])]);
    await disallowAgentsOnComputer(h.api, WORKSPACE, MACHINE);
    expect(h.issued).toEqual([]);
    expect(h.revoked).toEqual([]);
  });

  test("is done when the computer isn't listed", async () => {
    const h = revoking([authority("other", [grant({})])]);
    await disallowAgentsOnComputer(h.api, WORKSPACE, MACHINE);
    expect(h.revoked).toHaveLength(0);
  });
});
