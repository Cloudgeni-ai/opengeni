import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ApiRouteDeps } from "@opengeni/core";

const realDb = { ...(await import("@opengeni/db")) };
const realCore = { ...(await import("@opengeni/core")) };
const workspaceId = "00000000-0000-4000-8000-000000000001";
const fakeDb = {} as ApiRouteDeps["db"];
const deps = { db: fakeDb } as ApiRouteDeps;
type Members = Awaited<ReturnType<typeof realDb.listWorkspaceMembers>>;
const member = (subjectId: string, subjectLabel: string | null): Members[number] => ({
  subjectId,
  subjectLabel,
  role: "member",
  permissions: [],
  createdAt: "2026-01-01T00:00:00.000Z",
});
let members: Members = [];
let productIds = new Map<string, { source: string; externalId: string }>();
const readGrant = { workspaceId, permissions: ["workspace:read", "sessions:control"] } as never;
let grantPermissions: string[] = ["workspace:read", "sessions:control"];
let authorized = true;
let owner: { subjectId: string } | null = { subjectId: "user:ada" };
const lookups: string[] = [];
const notificationRecipients: string[] = [];
const callRecipients: string[] = [];
const waits: unknown[] = [];

mock.module("@opengeni/core", () => ({
  ...realCore,
  setSessionWaitingOn: async (
    ...args: Parameters<typeof realCore.setSessionWaitingOn>
  ): ReturnType<typeof realCore.setSessionWaitingOn> => {
    if (args[0].db !== fakeDb) return realCore.setSessionWaitingOn(...args);
    waits.push(args[1].waitingOn);
    return undefined as never;
  },
}));

mock.module("@opengeni/db", () => ({
  ...realDb,
  listWorkspaceMembers: async (db: typeof fakeDb, scope: string) => {
    if (db !== fakeDb) return realDb.listWorkspaceMembers(db, scope);
    lookups.push(scope);
    return scope === workspaceId ? members : [member("user:outsider", "Other workspace")];
  },
  readWorkspacePeople: async (db: typeof fakeDb, scope: string, subjectIds: string[]) => {
    if (db !== fakeDb) return realDb.readWorkspacePeople(db, scope, subjectIds);
    return new Map(
      members.flatMap((each) =>
        scope === workspaceId &&
        subjectIds.includes(each.subjectId) &&
        /^(user|external_user):/.test(each.subjectId)
          ? [
              [
                each.subjectId,
                {
                  personId: realDb.workspacePersonId(
                    each.subjectId,
                    productIds.get(each.subjectId),
                  ),
                  name: each.subjectLabel?.trim() || null,
                },
              ] as const,
            ]
          : [],
      ),
    );
  },
  getManagedUserByEmail: async (db: typeof fakeDb, email: string) => {
    if (db !== fakeDb) return realDb.getManagedUserByEmail(db, email);
    return email.toLowerCase() === "bea.account@example.test" ? "bea" : null;
  },
  getSessionInboxRecipient: async (...args: Parameters<typeof realDb.getSessionInboxRecipient>) => {
    if (args[0] !== fakeDb) return realDb.getSessionInboxRecipient(...args);
    return owner;
  },
  getMemberNotificationsAllowed: async (
    ...args: Parameters<typeof realDb.getMemberNotificationsAllowed>
  ) => {
    if (args[0] !== fakeDb) return realDb.getMemberNotificationsAllowed(...args);
    notificationRecipients.push(args[1].subjectId);
    return false;
  },
  getSessionTitles: async (...args: Parameters<typeof realDb.getSessionTitles>) => {
    if (args[0] !== fakeDb) return realDb.getSessionTitles(...args);
    return new Map();
  },
  placeAgentCall: async (...args: Parameters<typeof realDb.placeAgentCall>) => {
    if (args[0] !== fakeDb) return realDb.placeAgentCall(...args);
    callRecipients.push(args[1].calleeSubjectId);
    return { placed: false, refusal: "no_phone" };
  },
}));

const { registerNotificationTools, requireMember, resolveMember } =
  await import("../src/mcp/notification-tools");
const { registerAgentCallTools } = await import("../src/mcp/agent-call-tools");
const { registerSessionCoordinationTools } = await import("../src/mcp/session-coordination-tools");

afterAll(() => mock.restore());
beforeEach(() => {
  members = [member("user:ada", "Ada"), member("user:bea", "bea.account@example.test")];
  productIds = new Map();
  grantPermissions = ["workspace:read", "sessions:control"];
  authorized = true;
  owner = { subjectId: "user:ada" };
  lookups.length = 0;
  notificationRecipients.length = 0;
  callRecipients.length = 0;
  waits.length = 0;
});

type Handler = (input: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<unknown>;
function tools() {
  const handlers = new Map<string, Handler>();
  const input = {
    server: {
      registerTool: (name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
      },
    } as never,
    deps,
    grant: { workspaceId, permissions: grantPermissions, permissionMode: "explicit" } as never,
    sessionId: "00000000-0000-4000-8000-000000000002",
    authorize: async () => {
      if (!authorized) throw new Error("Unauthorized");
    },
    attempt: () => ({
      callerTurnId: "turn",
      callerExecutionGeneration: 1,
      callerAttemptId: "attempt",
    }),
    json: (value: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value) }],
    }),
  };
  registerNotificationTools(input);
  registerAgentCallTools(input);
  return (name: string, recipient: string) =>
    handlers.get(name)!(
      { title: "Review ready", reason: "Review needed", message: "", urgency: "normal", recipient },
      { signal: new AbortController().signal },
    );
}

describe("member recipient discovery", () => {
  for (const name of ["notify_user", "call_user"]) {
    test(`${name} lists exact recipients after failed guesses and allows a retry`, async () => {
      const call = tools();
      for (const recipient of ["Bea", "bea.work@example.test", "guessed@example.test"]) {
        await expect(call(name, recipient)).rejects.toThrow(
          'Workspace members:\n- "Ada": recipient="ada"\n' +
            '- "bea.account@example.test": recipient="bea"',
        );
      }
      expect(lookups.every((scope) => scope === workspaceId)).toBe(true);
      expect(notificationRecipients).toEqual([]);
      expect(callRecipients).toEqual([]);
      // Discovery does not bypass opt-in: the correct ID reaches the existing
      // permission/device check, rather than another recipient-resolution error.
      if (name === "notify_user") {
        await expect(call(name, "bea")).rejects.toThrow("hasn't allowed");
        expect(notificationRecipients).toEqual(["user:bea"]);
      } else {
        expect(await call(name, "bea")).toMatchObject({
          content: [{ text: expect.stringContaining('"refusal":"no_phone"') }],
        });
        expect(callRecipients).toEqual(["user:bea"]);
      }
    });

    test(`${name} lists both duplicate labels with distinct retry IDs`, async () => {
      members = [member("user:bea", "Bea Smith"), member("user:other-bea", "Bea Smith")];
      await expect(tools()(name, "bea smith")).rejects.toThrow(
        'Workspace members:\n- "Bea Smith": recipient="bea"\n' +
          '- "Bea Smith": recipient="other-bea"',
      );
      for (const each of members) {
        const personId = each.subjectId.slice("user:".length);
        expect(await requireMember(deps, readGrant, personId)).toEqual({
          subjectId: each.subjectId,
          label: "Bea Smith",
          personId,
        });
      }
    });

    test(`${name} does not list members before authorization or without a person`, async () => {
      const call = tools();
      authorized = false;
      await expect(call(name, "Nobody")).rejects.toThrow("Unauthorized");
      expect(lookups).toEqual([]);
      authorized = true;
      owner = null;
      await expect(call(name, "Nobody")).rejects.toThrow("works for no person");
      expect(lookups).toEqual([]);
    });

    test(`${name} lists members only for a grant that may read them`, async () => {
      grantPermissions = ["sessions:control"];
      const call = tools();
      const refusal = call(name, "Bea");
      await expect(refusal).rejects.toThrow(
        "Bea is not a member of this workspace (or the name matches more than one member). Use their email.",
      );
      await expect(refusal).rejects.not.toThrow("Workspace members");
      expect(lookups.every((scope) => scope === workspaceId)).toBe(true);
      // The exact email still resolves without discovery.
      if (name === "notify_user") {
        await expect(call(name, "bea.account@example.test")).rejects.toThrow("hasn't allowed");
      }
    });
  }

  test("preserves person id, exact subject, case-insensitive full label and account email matching", async () => {
    members[1] = member("user:bea", "Bea Smith");
    for (const recipient of [" bea ", " user:bea ", " BEA SMITH ", "BEA.ACCOUNT@example.test"]) {
      expect(await requireMember(deps, readGrant, recipient)).toEqual({
        subjectId: "user:bea",
        label: "Bea Smith",
        personId: "bea",
      });
    }
    expect(await resolveMember(deps, workspaceId, "Bea")).toBeNull();
    expect(await resolveMember(deps, workspaceId, "Bea Smit")).toBeNull();
    expect(lookups).toHaveLength(6); // Successful resolution needs no discovery query.
  });

  test("handles missing labels and escapes labels without inventing list entries", async () => {
    members = [
      member("user:one", null),
      member("user:two", " "),
      member("external_user:three", 'A\n"B"'),
    ];
    await expect(requireMember(deps, readGrant, "Nobody")).rejects.toThrow(
      'Workspace members:\n- "one": recipient="one"\n' +
        '- "two": recipient="two"\n- "A\\n\\"B\\"": recipient="three"',
    );
    expect(await requireMember(deps, readGrant, "three")).toMatchObject({
      subjectId: "external_user:three",
    });
  });

  test("an empty workspace gives an explicit empty result", async () => {
    members = [];
    await expect(requireMember(deps, readGrant, "Nobody")).rejects.toThrow(
      "No workspace members are available.",
    );
  });

  test("lists every member, including the last member of a large workspace", async () => {
    members = Array.from({ length: 500 }, (_, index) => member(`user:${index}`, `Member ${index}`));
    await expect(requireMember(deps, readGrant, "Nobody")).rejects.toThrow(
      '- "Member 499": recipient="499"',
    );
  });

  test("an end user goes by the id their product knows them by, never their subject", async () => {
    members = [
      member("external_user:11111111-1111-4111-8111-111111111111", "Cleo"),
      member("external_user:22222222-2222-4222-8222-222222222222", "Dan"),
      member("external_user:33333333-3333-4333-8333-333333333333", "Eve"),
    ];
    productIds = new Map([
      [members[0]!.subjectId, { source: "default", externalId: "crm-42" }],
      [members[1]!.subjectId, { source: "billing", externalId: "acct/7" }],
    ]);
    await expect(requireMember(deps, readGrant, "Nobody")).rejects.toThrow(
      'Workspace members:\n- "Cleo": recipient="crm-42"\n' +
        '- "Dan": recipient="billing/acct/7"\n' +
        '- "Eve": recipient="33333333-3333-4333-8333-333333333333"',
    );
    for (const [recipient, index] of [
      ["crm-42", 0],
      ["billing/acct/7", 1],
      ["33333333-3333-4333-8333-333333333333", 2],
    ] as const) {
      expect(await requireMember(deps, readGrant, recipient)).toEqual({
        subjectId: members[index]!.subjectId,
        label: members[index]!.subjectLabel!,
        personId: recipient,
      });
    }
  });

  test("set_waiting_on shows the person's id to the model and keeps the subject for the chat", async () => {
    const handlers = new Map<string, Handler>();
    registerSessionCoordinationTools({
      server: {
        registerTool: (name: string, _config: unknown, handler: Handler) => {
          handlers.set(name, handler);
        },
      } as never,
      deps,
      grant: { workspaceId, permissions: grantPermissions, metadata: { turnId: "turn" } } as never,
      sessionId: "00000000-0000-4000-8000-000000000002",
      authorize: async () => {},
      wake: () => null,
      wakeTarget: async () => null,
      json: (value: unknown) => ({
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
      }),
    });
    const result = (await handlers.get("set_waiting_on")!(
      { person: "bea", reason: "review" },
      { signal: new AbortController().signal },
    )) as { content: { text: string }[] };
    const text = result.content[0]!.text;
    expect(JSON.parse(text).waitingOn).toEqual({
      person: "bea.account@example.test",
      personId: "bea",
      reason: "review",
    });
    expect(text).not.toContain("user:");
    expect(waits).toEqual([
      { person: "bea.account@example.test", subjectId: "user:bea", reason: "review" },
    ]);
  });
});
