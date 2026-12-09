import { expect, test } from "bun:test";
import type { AccessContext, ClientConfig, ScheduledTask } from "@opengeni/sdk";

import {
  canChooseRunsAsWorkspace,
  confirmCreatedRunsAs,
  RUNS_AS_UNSUPPORTED_MESSAGE,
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
});

test("a schedule an older server made owned is removed again, never left running as the person", async () => {
  const deleted: string[] = [];
  const client = {
    deleteScheduledTask: async (_workspaceId: string, taskId: string) => {
      deleted.push(taskId);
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
