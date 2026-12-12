import { expect, test } from "bun:test";
import type { AccessContext, ClientConfig, ScheduledTask } from "@opengeni/sdk";

import {
  canChooseRunsAsWorkspace,
  confirmCreatedRunsAs,
  createScheduledTaskRunningAs,
  RUNS_AS_UNSUPPORTED_MESSAGE,
  runsAsLeftoverMessage,
  runsAsNotStartedMessage,
  runsAsUnconfirmedMessage,
} from "../src/app/lib/scheduled-task-run-as";

const WORKSPACE = "00000000-0000-4000-8000-0000000000aa";

function access(permissions: string[], credential?: unknown): AccessContext {
  return {
    mode: "managed",
    subjectId: "user:me",
    accountGrants: [],
    workspaceGrants: [{ workspaceId: WORKSPACE, permissions }],
    defaultAccountId: null,
    defaultWorkspaceId: WORKSPACE,
    ...(credential ? { credential } : {}),
  } as unknown as AccessContext;
}

const supported = { scheduledTaskRunAsWorkspace: true } as unknown as ClientConfig;

test("Runs as is offered to people who manage automations, on servers that accept it", () => {
  const manager = access(["scheduled_tasks:manage"]);
  expect(
    canChooseRunsAsWorkspace({
      clientConfig: supported,
      accessContext: manager,
      workspaceId: WORKSPACE,
    }),
  ).toBe(true);
  // An older server ignores runAs and would make the person the owner.
  expect(
    canChooseRunsAsWorkspace({
      clientConfig: {} as ClientConfig,
      accessContext: manager,
      workspaceId: WORKSPACE,
    }),
  ).toBe(false);
  expect(
    canChooseRunsAsWorkspace({
      clientConfig: supported,
      accessContext: access(["scheduled_tasks:run"]),
      workspaceId: WORKSPACE,
    }),
  ).toBe(false);
  // An API key's schedules are ownerless already.
  expect(
    canChooseRunsAsWorkspace({
      clientConfig: supported,
      accessContext: access(["scheduled_tasks:manage"], { kind: "organization_api_key" }),
      workspaceId: WORKSPACE,
    }),
  ).toBe(false);
  // A Personal workspace's connections are the person's own.
  expect(
    canChooseRunsAsWorkspace({
      clientConfig: supported,
      accessContext: manager,
      workspaceId: WORKSPACE,
      workspace: { kind: "personal" },
    }),
  ).toBe(false);
  expect(
    canChooseRunsAsWorkspace({
      clientConfig: supported,
      accessContext: manager,
      workspaceId: WORKSPACE,
      workspace: { kind: "shared" } as never,
    }),
  ).toBe(true);
});

test("a schedule an older server made owned is removed again, never left running as the person", async () => {
  const deleted: string[] = [];
  const client = {
    deleteScheduledTask: async (_workspaceId: string, taskId: string) => {
      deleted.push(taskId);
    },
    pauseScheduledTask: async () => {
      throw new Error("not expected");
    },
  };
  const owned = { id: "task-1", ownerSubjectId: "user:me" } as ScheduledTask;
  const ownerless = { id: "task-2", ownerSubjectId: null } as unknown as ScheduledTask;
  expect(await confirmCreatedRunsAs(client, WORKSPACE, ownerless, "workspace")).toBe(ownerless);
  expect(await confirmCreatedRunsAs(client, WORKSPACE, owned, "creator")).toBe(owned);
  expect(await confirmCreatedRunsAs(client, WORKSPACE, owned, undefined)).toBe(owned);
  expect(deleted).toEqual([]);
  await expect(confirmCreatedRunsAs(client, WORKSPACE, owned, "workspace")).rejects.toThrow(
    RUNS_AS_UNSUPPORTED_MESSAGE,
  );
  expect(deleted).toEqual(["task-1"]);
});

test("one that can't be removed again is paused, and the message names it", async () => {
  const paused: string[] = [];
  const owned = { id: "task-1", name: "AWS Dev Watch", ownerSubjectId: "user:me" } as ScheduledTask;
  const client = {
    deleteScheduledTask: async () => {
      throw new Error("network");
    },
    pauseScheduledTask: async (_workspaceId: string, taskId: string) => {
      paused.push(taskId);
      return owned;
    },
  };
  await expect(confirmCreatedRunsAs(client, WORKSPACE, owned, "workspace")).rejects.toThrow(
    runsAsLeftoverMessage("AWS Dev Watch", true),
  );
  expect(paused).toEqual(["task-1"]);
  const stuck = {
    deleteScheduledTask: async () => {
      throw new Error("network");
    },
    pauseScheduledTask: async () => {
      throw new Error("network");
    },
  };
  await expect(confirmCreatedRunsAs(stuck, WORKSPACE, owned, "workspace")).rejects.toThrow(
    "couldn't remove or pause it",
  );
});

test("one that runs as the workspace is made paused and turned on only once nobody owns it", async () => {
  const calls: string[] = [];
  const requests: Record<string, unknown>[] = [];
  let owner: string | null = null;
  let resumeFails = false;
  // The server's own refusal to turn it on, such as an agent's unfinished setup.
  let resumeRefused = false;
  // What the server holds after a failed resume: it may have turned on with
  // only the answer lost.
  let storedStatus = "paused";
  let readFails = false;
  let deleteFails = false;
  const client = {
    createScheduledTask: async (_workspaceId: string, request: Record<string, unknown>) => {
      calls.push("create");
      requests.push(request);
      return {
        id: "task-1",
        name: "AWS Dev Watch",
        ownerSubjectId: owner,
        status: request.status,
      } as unknown as ScheduledTask;
    },
    deleteScheduledTask: async () => {
      calls.push("delete");
      if (deleteFails) throw new Error("network");
    },
    pauseScheduledTask: async () => {
      calls.push("pause");
      return {} as ScheduledTask;
    },
    resumeScheduledTask: async () => {
      calls.push("resume");
      if (resumeRefused)
        throw Object.assign(new Error("Finish setting up this agent first."), { status: 409 });
      if (resumeFails) throw new Error("network");
      return { id: "task-1", ownerSubjectId: null, status: "active" } as unknown as ScheduledTask;
    },
    getScheduledTask: async () => {
      calls.push("read");
      if (readFails) throw new Error("network");
      return {
        id: "task-1",
        name: "AWS Dev Watch",
        ownerSubjectId: null,
        status: storedStatus,
      } as unknown as ScheduledTask;
    },
  } as unknown as Parameters<typeof createScheduledTaskRunningAs>[0];
  const request = { name: "AWS Dev Watch" } as unknown as Parameters<
    typeof createScheduledTaskRunningAs
  >[2];

  const running = await createScheduledTaskRunningAs(client, WORKSPACE, request, "workspace");
  expect(running.status).toBe("active");
  expect(requests[0]!.status).toBe("paused");
  expect(calls).toEqual(["create", "resume"]);

  // An older server made it owned: it never ran, and it is removed again.
  calls.length = 0;
  owner = "user:me";
  await expect(
    createScheduledTaskRunningAs(client, WORKSPACE, request, "workspace"),
  ).rejects.toThrow(RUNS_AS_UNSUPPORTED_MESSAGE);
  expect(calls).toEqual(["create", "delete"]);

  // Turning it on failed: the schedule is still returned (so a retried Save
  // can't make a second one), read back, and reported when it stayed paused.
  calls.length = 0;
  owner = null;
  resumeFails = true;
  const notStarted: string[] = [];
  const paused = await createScheduledTaskRunningAs(
    client,
    WORKSPACE,
    request,
    "workspace",
    (message) => notStarted.push(message),
  );
  expect(paused.status).toBe("paused");
  expect(calls).toEqual(["create", "resume", "read"]);
  expect(notStarted).toEqual([runsAsNotStartedMessage("AWS Dev Watch")]);
  // The answer was lost but it did turn on: nothing to report.
  calls.length = 0;
  notStarted.length = 0;
  storedStatus = "active";
  const on = await createScheduledTaskRunningAs(
    client,
    WORKSPACE,
    request,
    "workspace",
    (message) => notStarted.push(message),
  );
  expect(on.status).toBe("active");
  expect(notStarted).toEqual([]);
  // Reading it back failed too: it says so, never that it's paused.
  readFails = true;
  const known: boolean[] = [];
  await createScheduledTaskRunningAs(
    client,
    WORKSPACE,
    request,
    "workspace",
    (message, knownPaused) => {
      notStarted.push(message);
      known.push(knownPaused);
    },
  );
  expect(notStarted).toEqual([runsAsUnconfirmedMessage("AWS Dev Watch")]);
  // Its state is unknown, so callers mustn't show it as off.
  expect(known).toEqual([false]);
  readFails = false;
  storedStatus = "paused";
  resumeFails = false;

  // The server refused to turn it on: it is removed again and its reason
  // shown, as if refused at creation; nothing is left behind.
  calls.length = 0;
  resumeRefused = true;
  await expect(
    createScheduledTaskRunningAs(client, WORKSPACE, request, "workspace"),
  ).rejects.toThrow("Finish setting up this agent first.");
  expect(calls).toEqual(["create", "resume", "delete"]);
  // It couldn't be removed: shown paused, with the server's reason.
  calls.length = 0;
  notStarted.length = 0;
  deleteFails = true;
  await createScheduledTaskRunningAs(client, WORKSPACE, request, "workspace", (message) =>
    notStarted.push(message),
  );
  expect(calls).toEqual(["create", "resume", "delete", "read"]);
  expect(notStarted).toEqual([
    runsAsNotStartedMessage("AWS Dev Watch", "Finish setting up this agent first."),
  ]);
  deleteFails = false;
  resumeRefused = false;

  // You: created as asked, in one call.
  calls.length = 0;
  requests.length = 0;
  await createScheduledTaskRunningAs(client, WORKSPACE, request, "creator");
  expect(calls).toEqual(["create"]);
  expect(requests[0]!.status).toBeUndefined();
});
