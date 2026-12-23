import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  CreateScheduledTaskRequest,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type Permission,
} from "@opengeni/contracts";
import { createValidatedScheduledTask, type AccessGrantAuthorization } from "@opengeni/core";
import { createDb, createSession, listScheduledTaskRuns, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

/**
 * A schedule made as the workspace runs with no more than the person who set
 * it up held. Posting into a chat uses that chat's permissions, which can be
 * widened after the schedule was saved, so every run checks them again.
 */

let shared: SharedTestDatabase;
let client: DbClient;
const bus = new MemoryEventBus();

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-workspace-run-chat-ceiling");
  if (!acquired) throw new Error("Workspace-run chat ceiling verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function settings() {
  return testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" });
}

const scheduler = () =>
  createScheduledTaskActivities(
    async () =>
      ({
        settings: settings(),
        db: client.db,
        bus,
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  );

// A member who may post into chats but holds fewer Opengeni permissions than
// a schedule's runs get by default.
const PERSON_PERMISSIONS: Permission[] = [
  "workspace:read",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "sessions:read",
  "sessions:create",
  "sessions:control",
  "files:read",
];

async function fixture() {
  const admin = shared.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('workspace run chat ceiling') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Team') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const person = `user:person-${crypto.randomUUID()}`;
  const [personal] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Personal') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${personal!.id}, ${account!.id})`;
  await admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
    values (${account!.id}, ${person}, 'active', ${personal!.id})`;
  await admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
    values (${account!.id}, ${workspace!.id}, ${person})`;
  const authorization: AccessGrantAuthorization = {
    grant: {
      accountId: account!.id,
      workspaceId: workspace!.id,
      subjectId: person,
      subjectLabel: "Ada Berg",
      principalKind: "human_session",
      permissions: PERSON_PERMISSIONS,
      metadata: {},
    },
    accountGrant: null,
    authenticatedSubjectId: person,
    contextIntegrity: true,
    canonicalManagedHumanSession: true,
    canonicalLocalHumanSession: false,
  };
  const held = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
    PERSON_PERMISSIONS.includes(permission),
  );
  const chat = await createSession(client.db, {
    accountId: account!.id,
    workspaceId: workspace!.id,
    initialMessage: "Team chat",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    firstPartyMcpPermissions: held,
    createdBy: { kind: "subject", subjectId: person, label: "Ada Berg" },
    createdByContext: {},
  });
  return { workspaceId: workspace!.id, authorization, chatId: chat.id };
}

async function runErrors(workspaceId: string, taskId: string) {
  return (await listScheduledTaskRuns(client.db, workspaceId, taskId)).map((run) => run.error);
}

describe("a schedule made as the workspace, posting into a chat", () => {
  test("is refused once the chat can do more than its person could", async () => {
    const workspace = await fixture();
    const task = await createValidatedScheduledTask({
      settings: settings(),
      db: client.db,
      objectStorage: null,
      grant: workspace.authorization.grant,
      authorization: workspace.authorization,
      toolsProvided: false,
      payload: CreateScheduledTaskRequest.parse({
        name: "AWS Dev Watch",
        schedule: { type: "interval", everySeconds: 3_600 },
        runMode: "existing_session",
        overlapPolicy: "allow_concurrent",
        targetSessionId: workspace.chatId,
        runAs: "workspace",
        agentConfig: { prompt: "Check the dev account" },
      }),
    });
    expect(task.ownerSubjectId).toBeNull();
    const fire = () =>
      scheduler().dispatchScheduledTaskRun({
        workspaceId: workspace.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
        producerKey: `workspace-run-chat-ceiling:${crypto.randomUUID()}`,
      });

    // Within its limit, the run is admitted.
    await fire();
    expect(await runErrors(workspace.workspaceId, task.id)).not.toContain(
      "scheduled_authority_unavailable",
    );

    // Someone widens the chat after the schedule was saved.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions
        set first_party_mcp_permissions = ${tx.json([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS])}
        where id = ${workspace.chatId}::uuid`;
    });
    expect(await fire()).toMatchObject({ action: "blocked" });
    expect(await runErrors(workspace.workspaceId, task.id)).toContain(
      "scheduled_authority_unavailable",
    );
  }, 180_000);
});
