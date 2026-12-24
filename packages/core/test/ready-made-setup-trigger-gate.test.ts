import { expect, mock, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { CreateScheduledTaskRequest, type AccessGrant } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";

// Every way a trigger is created (the API, Opengeni's own tools, app sync)
// goes through createValidatedScheduledTask, which asks the readiness check
// only after the agent is known to be the caller's to use. The refusal itself
// is covered against a real database (apps/api agent-setup-readiness-postgres).
const asked: (string | null | undefined)[] = [];
const askedAs: (string | null | undefined)[] = [];
const askedOwnRepository: (boolean | undefined)[] = [];
const askedChatRemoved: (number | undefined)[] = [];
const actual = await import("../src/domain/ready-made-setup-readiness");
mock.module("../src/domain/ready-made-setup-readiness", () => ({
  ...actual,
  requireAgentTriggerReady: async (
    _deps: unknown,
    checkedAs: { subjectId?: string | null },
    agentId: string | null,
    options: {
      ownRepository?: () => Promise<boolean>;
      chat?: () => Promise<{ removedRepositories?: readonly unknown[] | null } | null>;
    } = {},
  ) => {
    asked.push(agentId);
    askedAs.push(checkedAs.subjectId);
    askedOwnRepository.push(options.ownRepository ? await options.ownRepository() : undefined);
    askedChatRemoved.push(
      options.chat ? ((await options.chat())?.removedRepositories?.length ?? 0) : undefined,
    );
    throw new HTTPException(409, {
      message: "Connect GitHub to turn this on.",
      cause: { code: "agent_setup_incomplete", missing: [] },
    });
  },
}));
// A trigger that finished its one run and is being re-armed.
const actualEvents = await import("../src/domain/event-triggers/automation-events");
mock.module("../src/domain/event-triggers/automation-events", () => ({
  ...actualEvents,
  scheduledTaskFinishedOnce: async () => true,
}));
// The chat an automation posts into, by id: one with a repository, one without.
const actualDb = await import("@opengeni/db");
mock.module("@opengeni/db", () => ({
  ...actualDb,
  getSession: async (_db: unknown, _workspaceId: string, sessionId: string) =>
    sessionId === "chat-with-repository"
      ? {
          resources: [{ kind: "repository", uri: "https://github.com/acme/api.git" }],
          removedRepositories: [
            { resource: { kind: "repository", uri: "https://github.com/acme/old.git" } },
          ],
        }
      : sessionId === "chat-without"
        ? { resources: [] }
        : null,
}));
const {
  automationRepositorySourceChanges,
  createValidatedScheduledTask,
  resumeScheduledTaskAsAdmin,
} = await import("../src/domain/scheduled-tasks");
const { agentTriggerTurnsOn } = actual;

const grant: AccessGrant = {
  accountId: "44444444-4444-4444-8444-444444444444",
  workspaceId: "11111111-1111-4111-8111-111111111111",
  subjectId: "user:gate",
  permissions: ["scheduled_tasks:manage"],
  principalKind: "human_session",
};
const agentId = "22222222-2222-4222-8222-222222222222";

function request(status: "active" | "paused") {
  return CreateScheduledTaskRequest.parse({
    name: "Review PRs",
    status,
    schedule: { type: "manual" },
    runMode: "new_session_per_run",
    overlapPolicy: "buffer_one",
    action: { kind: "agent_turn" },
    agentConfig: { prompt: "Review", resources: [], tools: [], metadata: {}, agentId },
  });
}

test("the readiness check never answers before the agent is checked", async () => {
  const db = new Proxy({} as never, {
    get() {
      throw new Error("agent checks read the database first");
    },
  });
  await expect(
    createValidatedScheduledTask({
      settings: testSettings(),
      db,
      objectStorage: null,
      grant,
      payload: request("active"),
    }),
  ).rejects.toThrow("agent checks read the database first");
  // A private agent's id can't earn a readiness message.
  expect(asked).toEqual([]);
});

test("a paused trigger isn't checked: it can be added and turned on later", async () => {
  asked.length = 0;
  await createValidatedScheduledTask({
    settings: testSettings(),
    db: new Proxy({} as never, {
      get() {
        throw new Error("stop after the gate");
      },
    }),
    objectStorage: null,
    grant,
    payload: request("paused"),
  }).catch(() => undefined);
  expect(asked).toEqual([]);
});

test("an edit is checked when it turns the trigger on or points an active one at another agent", () => {
  const base = { previousAgentId: "a", nextAgentId: "a" };
  expect(agentTriggerTurnsOn({ ...base, previousStatus: "paused", nextStatus: "active" })).toBe(
    true,
  );
  expect(agentTriggerTurnsOn({ ...base, previousStatus: "active", nextStatus: "active" })).toBe(
    false,
  );
  expect(
    agentTriggerTurnsOn({
      previousStatus: "active",
      nextStatus: "active",
      previousAgentId: "a",
      nextAgentId: "b",
    }),
  ).toBe(true);
  expect(agentTriggerTurnsOn({ ...base, previousStatus: "active", nextStatus: "paused" })).toBe(
    false,
  );
});

test("an admin turning someone's trigger back on is checked against the owner's connections", async () => {
  asked.length = 0;
  askedAs.length = 0;
  const existing = {
    id: "33333333-3333-4333-8333-333333333333",
    workspaceId: grant.workspaceId,
    status: "paused",
    ownerSubjectId: "user:owner",
    agentConfig: { agentId },
    events: null,
  } as never;
  await expect(
    resumeScheduledTaskAsAdmin(
      {} as never,
      { ...grant, subjectId: "user:admin" },
      existing,
      testSettings(),
      { task: existing },
    ),
  ).rejects.toMatchObject({ status: 409 });
  // Runs use the owner's access, so their connections count, not the admin's.
  expect(askedAs).toEqual(["user:owner"]);
});

test("re-arming a trigger that finished its one run is checked too", async () => {
  asked.length = 0;
  const finished = {
    id: "33333333-3333-4333-8333-333333333334",
    workspaceId: grant.workspaceId,
    status: "active",
    ownerSubjectId: "user:owner",
    agentConfig: { agentId },
    events: null,
  } as never;
  await expect(
    resumeScheduledTaskAsAdmin({} as never, grant, finished, testSettings(), { task: finished }),
  ).rejects.toMatchObject({ status: 409 });
  expect(asked).toEqual([agentId]);
});

test("the check knows whether the trigger's runs have a repository without the agent's", async () => {
  askedOwnRepository.length = 0;
  const paused = (resources: unknown[], more: Record<string, unknown> = {}) =>
    ({
      id: "33333333-3333-4333-8333-333333333335",
      workspaceId: grant.workspaceId,
      status: "paused",
      ownerSubjectId: "user:owner",
      runMode: "new_session_per_run",
      schedule: { type: "manual" },
      agentConfig: { agentId, resources },
      events: null,
      ...more,
    }) as never;
  const github = { triggers: [{ sourceId: "github", sourceKind: "github" }] };
  for (const task of [
    paused([]),
    // Saved with its own repository, before agents had repositories.
    paused([{ kind: "repository", uri: "https://github.com/acme/api.git" }]),
    // Each GitHub event's run opens the event's repository.
    paused([], { events: github }),
    // Not when a schedule starts it too, a chat is reused, or another source starts it.
    paused([], { events: github, schedule: { type: "interval", everySeconds: 3600 } }),
    paused([], { events: github, runMode: "reusable_session" }),
    paused([], {
      events: { triggers: [...github.triggers, { sourceId: "hook", sourceKind: "webhook" }] },
    }),
  ]) {
    await expect(
      resumeScheduledTaskAsAdmin({} as never, grant, task, testSettings(), { task: task }),
    ).rejects.toMatchObject({ status: 409 });
  }
  expect(askedOwnRepository).toEqual([false, true, true, false, false, false]);
});

test("an automation posting into an existing chat: that chat's repository counts", async () => {
  askedOwnRepository.length = 0;
  const inChat = (targetSessionId: string) =>
    ({
      id: "33333333-3333-4333-8333-333333333336",
      workspaceId: grant.workspaceId,
      status: "paused",
      ownerSubjectId: "user:owner",
      runMode: "existing_session",
      targetSessionId,
      schedule: { type: "interval", everySeconds: 3600 },
      agentConfig: { agentId, resources: [] },
      events: null,
    }) as never;
  for (const chat of ["chat-with-repository", "chat-without", "chat-gone"]) {
    await expect(
      resumeScheduledTaskAsAdmin({} as never, grant, inChat(chat), testSettings(), {
        task: inChat(chat),
      }),
    ).rejects.toMatchObject({ status: 409 });
  }
  // Its own reusable chat counts the same way.
  for (const chat of ["chat-with-repository", "chat-without"]) {
    await expect(
      resumeScheduledTaskAsAdmin(
        {} as never,
        grant,
        {
          ...(inChat(chat) as object),
          runMode: "reusable_session",
          targetSessionId: null,
          reusableSessionId: chat,
        } as never,
        testSettings(),
        {
          task: {
            ...(inChat(chat) as object),
            runMode: "reusable_session",
            targetSessionId: null,
            reusableSessionId: chat,
          } as never,
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
  }
  expect(askedOwnRepository).toEqual([true, false, false, true, false]);
  // The chat's removed repositories are passed along, so the agent's copy of one doesn't count.
  expect(askedChatRemoved.slice(-5)).toEqual([1, 0, 0, 1, 0]);
});

test("an edit of an active automation is checked again when it changes where its repository comes from", () => {
  const existing = {
    runMode: "new_session_per_run",
    schedule: { type: "manual" },
    agentConfig: { resources: [] },
    targetSessionId: null,
  } as never;
  const same = {
    runMode: "new_session_per_run" as const,
    targetSessionId: null,
  };
  // A rename or a new prompt doesn't.
  expect(automationRepositorySourceChanges(existing, same)).toBe(false);
  expect(
    automationRepositorySourceChanges(existing, {
      ...same,
      schedule: { type: "manual" } as never,
      agentConfig: { resources: [], prompt: "New" } as never,
    }),
  ).toBe(false);
  // A new file can take an agent repository's folder, so it does.
  expect(
    automationRepositorySourceChanges(existing, {
      ...same,
      agentConfig: { resources: [{ kind: "file", fileId: "f-1", mountPath: "notes" }] } as never,
    }),
  ).toBe(true);
  // Its event triggers sent again with the same sources don't.
  const github = { triggers: [{ sourceId: "source-github" }] };
  expect(
    automationRepositorySourceChanges({ ...(existing as object), events: github } as never, {
      ...same,
      events: github,
    }),
  ).toBe(false);
  // Adding a webhook trigger, a schedule, another run mode, or dropping its repository does.
  // So does changing only which repositories a trigger on the same source is about.
  const about = (names: string[]) => ({
    triggers: [
      {
        sourceId: "source-github",
        conditions: [
          { field: "data.repository.full_name", op: "equals", value: names[0] },
          { field: "type", op: "equals", value: "pull_request.opened" },
        ],
      },
    ],
  });
  expect(
    automationRepositorySourceChanges(
      { ...(existing as object), events: about(["acme/web"]) } as never,
      { ...same, events: about(["acme/api"]) },
    ),
  ).toBe(true);
  expect(
    automationRepositorySourceChanges(
      { ...(existing as object), events: about(["acme/web"]) } as never,
      { ...same, events: about(["acme/web"]) },
    ),
  ).toBe(false);
  expect(
    automationRepositorySourceChanges({ ...(existing as object), events: github } as never, {
      ...same,
      events: { triggers: [...github.triggers, { sourceId: "hook" }] },
    }),
  ).toBe(true);
  expect(
    automationRepositorySourceChanges(existing, {
      ...same,
      schedule: { type: "interval", everySeconds: 3600 } as never,
    }),
  ).toBe(true);
  expect(
    automationRepositorySourceChanges(existing, { ...same, runMode: "reusable_session" }),
  ).toBe(true);
  expect(
    automationRepositorySourceChanges(
      {
        ...(existing as object),
        agentConfig: { resources: [{ kind: "repository", uri: "https://github.com/a/b.git" }] },
      } as never,
      { ...same, agentConfig: { resources: [] } as never },
    ),
  ).toBe(true);
  // Another chat to post into does.
  expect(
    automationRepositorySourceChanges(
      { ...(existing as object), runMode: "existing_session", targetSessionId: "a" } as never,
      { ...same, runMode: "existing_session", targetSessionId: "b" },
    ),
  ).toBe(true);
});

test("a template that needs a repository: one of the agent's, or the trigger's own", () => {
  const { agentTriggerLacksRepository } = actual;
  const repository = {
    fullName: "acme/api",
    githubRepositoryId: 1,
    githubInstallationId: 9,
    defaultBranch: "main",
  };
  const required = { repository: "required" as const };
  expect(agentTriggerLacksRepository(required, [], { ownRepository: false })).toBe(true);
  expect(agentTriggerLacksRepository(required, [repository], { ownRepository: false })).toBe(false);
  expect(agentTriggerLacksRepository(required, [], { ownRepository: true })).toBe(false);
  // An entry this release can't open doesn't count.
  expect(agentTriggerLacksRepository(required, [{ fullName: "x" }], { ownRepository: false })).toBe(
    true,
  );
  expect(
    agentTriggerLacksRepository({ repository: "optional" }, [], { ownRepository: false }),
  ).toBe(false);
  expect(agentTriggerLacksRepository(null, [], { ownRepository: false })).toBe(false);
});
