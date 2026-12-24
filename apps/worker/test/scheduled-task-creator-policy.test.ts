import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as opengeniDb from "@opengeni/db";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  SCHEDULED_SLACK_BOT_POSTING_TOOLS,
  metadataWithTurnExecutionPolicyV1,
  readTurnExecutionPolicyV1,
  TurnExecutionPolicyV1,
  type FirstPartyMcpToolName,
} from "@opengeni/contracts";
import { resolveFirstPartyMcpToolPolicy } from "@opengeni/config";
import {
  bootstrapWorkspace,
  createDb,
  createConnection,
  createScheduledTask,
  createSession,
  claimSessionWorkForAttempt,
  getScheduledTaskRunAcceptedExecution,
  getSession,
  listScheduledTaskRuns,
  type DbClient,
  type ScheduledTaskCreatorPolicy,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices, DispatchScheduledTaskRunInput } from "../src/activities/types";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-scheduled-creator-policy");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("scheduled-task creator policy tests require real PostgreSQL");
    }
    available = false;
    console.warn("[worker-scheduled-creator-policy] PostgreSQL unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

function activities(settingsOverrides: Parameters<typeof testSettings>[0] = {}) {
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    sandboxBackend: "none",
    ...settingsOverrides,
  });
  return {
    settings,
    activities: createScheduledTaskActivities(
      async () =>
        ({
          settings,
          db: client.db,
          bus: new MemoryEventBus(),
          wakeSessionWorkflow: async () => undefined,
        }) as unknown as ActivityServices,
    ),
  };
}

async function workspaceGrant() {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `scheduled-creator-account-${crypto.randomUUID()}`,
    accountName: "Scheduled creator policy account",
    workspaceExternalSource: "test",
    workspaceExternalId: `scheduled-creator-workspace-${crypto.randomUUID()}`,
    workspaceName: "Scheduled creator policy workspace",
    subjectId: "user:scheduled-creator-owner",
  });
  const grant = access.workspaceGrants[0]!;
  const [personal] = await shared!.admin`insert into workspaces (account_id, name)
    values (${grant.accountId}, 'Personal schedule fixture') returning id`;
  await shared!.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id)
    values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
  return grant;
}

async function generatedTask(
  grant: Awaited<ReturnType<typeof workspaceGrant>>,
  creatorPolicy: ScheduledTaskCreatorPolicy | null,
  target?: { runMode: "existing_session" | "reusable_session"; targetSessionId?: string },
  destination: { slackBotConnectionId?: string; slackBotChannelId?: string } = {},
) {
  return await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    name: "Generated session creator policy",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `scheduled-creator-${crypto.randomUUID()}`,
    runMode: target?.runMode ?? "new_session_per_run",
    ...(target?.targetSessionId ? { targetSessionId: target.targetSessionId } : {}),
    overlapPolicy: "allow_concurrent",
    agentConfig: {
      prompt: "Run with the creator's boundary",
      resources: [],
      tools: [],
      metadata: {},
      ...destination,
    },
    metadata: {},
    creatorPolicy,
  });
}

async function botConnection(grant: Awaited<ReturnType<typeof workspaceGrant>>) {
  const identity = crypto.randomUUID().replaceAll("-", "");
  return await createConnection(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: null,
    providerDomain: "slack.com",
    kind: "app_install",
    credentialEncrypted: "scheduled-creator-bot-fixture",
    grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
    verifiedInstallAt: new Date(0),
    verifiedInstallVersion: 1,
    metadata: {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId: `T${identity}`,
      slackTeamName: "Creator policy fixture",
      botUserId: `U${identity}`,
      botId: `B${identity}`,
      // The verified installation binding requires the canonical bot identity.
      botDisplayName: "Opengeni",
      verifiedAt: new Date(0).toISOString(),
    },
    createdBySubjectId: grant.subjectId,
  });
}

async function dispatchGeneratedSession(
  grant: Awaited<ReturnType<typeof workspaceGrant>>,
  taskId: string,
  settingsOverrides: Parameters<typeof testSettings>[0] = {},
  dispatchOverrides: Partial<
    Pick<
      DispatchScheduledTaskRunInput,
      "triggerType" | "credentialRestriction" | "agentRunUsageIdempotencyKey" | "initiator"
    >
  > = {},
) {
  const { settings, activities: scheduled } = activities(settingsOverrides);
  const result = await scheduled.dispatchScheduledTaskRun({
    workspaceId: grant.workspaceId,
    taskId,
    triggerType: "scheduled",
    producerKey: `scheduled-creator-${crypto.randomUUID()}`,
    ...dispatchOverrides,
  });
  const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, taskId, 10);
  if (result.action !== "start" && result.action !== "signal") {
    throw new Error(
      `unexpected dispatch result: ${JSON.stringify(result)}; run: ${JSON.stringify({
        status: run?.status,
        error: run?.error,
      })}`,
    );
  }
  const session = await getSession(client.db, grant.workspaceId, result.sessionId);
  if (!session) throw new Error("generated session missing");
  const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
    workspaceId: grant.workspaceId,
    runId: run!.id,
  });
  return { settings, session, accepted, result, run: run! };
}

describe("scheduled-task creator policy inheritance (real PostgreSQL)", () => {
  for (const runMode of ["reusable_session", "existing_session"] as const) {
    test.each(["defaults", "explicit", "legacy", "empty"] as const)(
      `${runMode} notification selection respects %s intent and freezes at admission`,
      async (intent) => {
        if (!available) return;
        const grant = await workspaceGrant();
        const { settings } = activities();
        const stored: FirstPartyMcpToolName[] = intent === "empty" ? [] : ["set_session_title"];
        const target = await createSession(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          initialMessage: "Scheduled notification fixture",
          resources: [],
          tools: [],
          metadata: {},
          model: settings.openaiModel,
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          firstPartyMcpTools: stored,
          toolPolicy: {
            mode: "workspace_default",
            inheritedFromSessionId: null,
            ...(intent === "defaults"
              ? { firstPartyMode: "workspace_default" as const }
              : intent === "legacy"
                ? {}
                : { firstPartyMode: "explicit" as const }),
          },
        });
        const task = await generatedTask(grant, null, { runMode, targetSessionId: target.id });
        const { session, accepted, result, run } = await dispatchGeneratedSession(grant, task.id);
        const frozen = structuredClone(accepted!);
        const expected =
          intent === "defaults" ? resolveFirstPartyMcpToolPolicy(settings).default : stored;
        expect(accepted!.targetSessionExecution!.firstPartyMcpTools).toEqual(stored);
        expect(accepted!.targetSessionExecution!.effectiveFirstPartyMcpTools).toEqual(expected);
        expect(expected.includes("notify_user")).toBe(intent === "defaults");

        // Removing defaults after admission cannot rewrite this occurrence or
        // its already accepted selection, even before its turn is claimed.
        await shared!
          .admin`update workspaces set settings = settings || '{"sessionToolDefaults":{"firstPartyMcpTools":[]}}'::jsonb where id = ${grant.workspaceId}`;
        const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
          sessionId: session.id,
          workflowId: result.workflowId,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
        if (claimed.action !== "claimed") throw new Error(`unexpected claim: ${claimed.action}`);
        expect(claimed.turn.metadata.scheduledFirstPartyMcpTools).toEqual(expected);
        expect(
          await getScheduledTaskRunAcceptedExecution(client.db, {
            workspaceId: grant.workspaceId,
            runId: run.id,
          }),
        ).toEqual(frozen);
        const unchanged = await getSession(client.db, grant.workspaceId, target.id);
        expect(unchanged!.firstPartyMcpTools).toEqual(stored);
        expect(unchanged!.toolPolicy).toEqual(target.toolPolicy);
      },
      60_000,
    );
  }

  test("existing targets freeze effective built-ins separately from their admission proof", async () => {
    if (!available) return;
    const grant = await workspaceGrant();
    const { settings } = activities();
    const target = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "Follow built-in defaults",
      resources: [],
      tools: [],
      metadata: {},
      model: settings.openaiModel,
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      firstPartyMcpTools: ["set_session_title"],
      toolPolicy: {
        mode: "workspace_default",
        inheritedFromSessionId: null,
        firstPartyMode: "workspace_default",
      },
    });
    await shared!
      .admin`update workspaces set settings = settings || '{"sessionToolDefaults":{"firstPartyMcpTools":["session_get"]}}'::jsonb where id = ${grant.workspaceId}`;
    const task = await generatedTask(grant, null, {
      runMode: "existing_session",
      targetSessionId: target.id,
    });
    const { session, accepted, result } = await dispatchGeneratedSession(grant, task.id);
    expect(accepted!.targetSessionExecution!.firstPartyMcpTools).toEqual(["set_session_title"]);
    expect(accepted!.targetSessionExecution!.effectiveFirstPartyMcpTools).toEqual(["session_get"]);
    expect(accepted!.targetSessionExecution!.toolPolicy).toEqual(target.toolPolicy);
    // Later defaults must not change a previously accepted scheduled occurrence.
    await shared!
      .admin`update workspaces set settings = settings || '{"sessionToolDefaults":{"firstPartyMcpTools":[]}}'::jsonb where id = ${grant.workspaceId}`;
    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: session.id,
      workflowId: result.workflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`unexpected claim: ${claimed.action}`);
    expect(claimed.turn.metadata.scheduledFirstPartyMcpTools).toEqual(["session_get"]);
    expect((await getSession(client.db, grant.workspaceId, target.id))!.firstPartyMcpTools).toEqual(
      ["set_session_title"],
    );
  }, 60_000);

  test("a human/API-created task keeps the ordinary deployment defaults", async () => {
    if (!available) return;
    const grant = await workspaceGrant();
    const task = await generatedTask(grant, null);
    const { settings, session, accepted } = await dispatchGeneratedSession(grant, task.id);
    const defaults = resolveFirstPartyMcpToolPolicy(settings).default;
    // Scheduled work keeps the same capabilities as interactive work: every
    // deployment default, including the bot posting tools, in the same order.
    expect(session.firstPartyMcpTools).toEqual(defaults);
    for (const tool of SCHEDULED_SLACK_BOT_POSTING_TOOLS) {
      expect(session.firstPartyMcpTools).toContain(tool);
    }
    expect(session.firstPartyMcpPermissions).toEqual([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS]);
    expect(accepted?.resolvedFirstPartyMcpTools).toEqual(session.firstPartyMcpTools);
    expect(accepted?.resolvedFirstPartyMcpPermissions).toEqual([
      ...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
    ]);
    expect(
      TurnExecutionPolicyV1.parse(accepted?.turnExecutionPolicy).credentialRestriction,
    ).toBeUndefined();
    expect(readTurnExecutionPolicyV1(session.metadata)).toEqual({ kind: "absent" });
  }, 60_000);

  test("a task saved with retired secret permission names still starts its chat", async () => {
    if (!available) return;
    const grant = await workspaceGrant();
    const task = await generatedTask(grant, {
      firstPartyMcpTools: ["set_session_title"],
      firstPartyMcpPermissions: ["sessions:read", "secrets:list"],
      sessionPolicy: null,
    });
    // Tasks saved before the names were unified still hold the aliases; new
    // saves canonicalize them, so write the stored row the way it was then.
    await shared!.admin`update scheduled_tasks
      set creator_first_party_mcp_permissions =
        '["sessions:read","variable-sets:list","secrets:list","variable-sets:write","variable-sets:attach","variable-sets:use"]'::jsonb
      where id = ${task.id}`;
    // Before the fix the database refused the chat as an authority change.
    const { session, accepted } = await dispatchGeneratedSession(grant, task.id);
    expect(session.firstPartyMcpPermissions).toEqual([
      "sessions:read",
      "secrets:list",
      "secrets:write",
      "secrets:use",
    ]);
    expect(accepted?.resolvedFirstPartyMcpPermissions).toEqual(session.firstPartyMcpPermissions);
  }, 60_000);

  test.each(["omitted", "connection only"] as const)(
    "an explicit creator selection is preserved with destination %s",
    async (destination) => {
      if (!available) return;
      const grant = await workspaceGrant();
      const connection = destination === "connection only" ? await botConnection(grant) : null;
      const creatorPolicy: ScheduledTaskCreatorPolicy = {
        firstPartyMcpTools: ["set_session_title", ...SCHEDULED_SLACK_BOT_POSTING_TOOLS],
        firstPartyMcpPermissions: ["sessions:read"],
        sessionPolicy: null,
      };
      const task = await generatedTask(
        grant,
        creatorPolicy,
        undefined,
        connection ? { slackBotConnectionId: connection.id } : {},
      );
      const { session, accepted } = await dispatchGeneratedSession(grant, task.id);
      expect(session.firstPartyMcpTools).toEqual(creatorPolicy.firstPartyMcpTools);
      expect(accepted?.resolvedFirstPartyMcpTools).toEqual(session.firstPartyMcpTools);
      expect(session.firstPartyMcpPermissions).toEqual(creatorPolicy.firstPartyMcpPermissions);
      expect(accepted?.resolvedFirstPartyMcpPermissions).toEqual(session.firstPartyMcpPermissions);
      expect(accepted?.task.agentConfig.slackBotChannelId).toBeUndefined();
    },
    60_000,
  );

  test.each(["allowed", "disallowed"] as const)(
    "a chosen channel never adds tools the creator excluded, whatever the ceiling: posting %s",
    async (posting) => {
      if (!available) return;
      const grant = await workspaceGrant();
      const connection = await botConnection(grant);
      const creatorPolicy: ScheduledTaskCreatorPolicy = {
        firstPartyMcpTools: ["set_session_title"],
        firstPartyMcpPermissions: ["sessions:read", "connections:read"],
        sessionPolicy: null,
      };
      const destination = { slackBotConnectionId: connection.id, slackBotChannelId: "C0CREATOR01" };
      const task = await generatedTask(grant, creatorPolicy, undefined, destination);
      const allowed = [
        "set_session_title" as const,
        ...(posting === "allowed" ? SCHEDULED_SLACK_BOT_POSTING_TOOLS : []),
      ];
      const { session, accepted } = await dispatchGeneratedSession(grant, task.id, {
        allowedFirstPartyMcpTools: allowed,
      });
      expect(session.firstPartyMcpTools).toEqual(["set_session_title"]);
      for (const tool of SCHEDULED_SLACK_BOT_POSTING_TOOLS)
        expect(session.firstPartyMcpTools).not.toContain(tool);
      expect(accepted?.resolvedFirstPartyMcpTools).toEqual(session.firstPartyMcpTools);
      expect(session.firstPartyMcpPermissions).toEqual(creatorPolicy.firstPartyMcpPermissions);
      expect(accepted?.resolvedFirstPartyMcpPermissions).toEqual(session.firstPartyMcpPermissions);
      expect(accepted?.task.agentConfig).toMatchObject(destination);
      expect(session.metadata[OPENGENI_SLACK_BOT_SESSION_METADATA_KEY]).toBe(connection.id);
      expect(session.firstPartyMcpTools).not.toContain("slack_bot_post_message");
      expect(session.firstPartyMcpTools).not.toContain("scheduled_tasks_list");
    },
    60_000,
  );

  test("an agent-created task's generated session inherits the frozen creator boundary", async () => {
    if (!available) return;
    // The hole: a narrowed session (title tool only, read-only permissions)
    // could schedule a task whose generated sessions received the complete
    // deployment default catalog and the full worker permission set.
    const grant = await workspaceGrant();
    const task = await generatedTask(grant, {
      firstPartyMcpTools: ["set_session_title", "scheduled_tasks_list"],
      firstPartyMcpPermissions: ["sessions:read", "scheduled_tasks:manage"],
      sessionPolicy: { agentAccess: null, scopeSubjectId: null, memoryScope: null },
    });
    const { settings, session, accepted } = await dispatchGeneratedSession(grant, task.id);
    expect(session.firstPartyMcpTools).toEqual(["set_session_title", "scheduled_tasks_list"]);
    expect(session.firstPartyMcpPermissions).toEqual(["sessions:read", "scheduled_tasks:manage"]);
    expect(accepted?.resolvedFirstPartyMcpTools).toEqual([
      "set_session_title",
      "scheduled_tasks_list",
    ]);
    expect(accepted?.resolvedFirstPartyMcpPermissions).toEqual([
      "sessions:read",
      "scheduled_tasks:manage",
    ]);
    expect(resolveFirstPartyMcpToolPolicy(settings).default.length).toBeGreaterThan(2);
  }, 60_000);

  test("the deployment ceiling still applies on top of the frozen creator selection", async () => {
    if (!available) return;
    const grant = await workspaceGrant();
    const task = await generatedTask(grant, {
      firstPartyMcpTools: ["set_session_title", "scheduled_tasks_list", "sessions_list"],
      firstPartyMcpPermissions: ["sessions:read"],
      sessionPolicy: null,
    });
    const { session } = await dispatchGeneratedSession(grant, task.id, {
      allowedFirstPartyMcpTools: ["set_session_title", "sessions_list"],
    });
    expect(session.firstPartyMcpTools).toEqual(["set_session_title", "sessions_list"]);
    expect(session.firstPartyMcpPermissions).toEqual(["sessions:read"]);
  }, 60_000);

  test("a manual setup caller ceiling does not become generated-session standing policy", async () => {
    if (!available) return;
    const grant = await workspaceGrant();
    const task = await generatedTask(grant, null);
    const { session, accepted, result } = await dispatchGeneratedSession(
      grant,
      task.id,
      {},
      {
        triggerType: "manual",
        initiator: { kind: "subject", subjectId: grant.subjectId },
        credentialRestriction: "developer_setup",
        agentRunUsageIdempotencyKey: `manual-setup-${crypto.randomUUID()}`,
      },
    );
    expect(TurnExecutionPolicyV1.parse(accepted?.turnExecutionPolicy).credentialRestriction).toBe(
      "developer_setup",
    );
    expect(readTurnExecutionPolicyV1(session.metadata).kind).toBe("absent");
    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: session.id,
      workflowId: result.workflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`unexpected claim: ${claimed.action}`);
    const frozen = readTurnExecutionPolicyV1(claimed.turn.metadata);
    expect(frozen.kind).toBe("valid");
    if (frozen.kind !== "valid") throw new Error("manual accepted turn policy missing");
    expect(frozen.policy.credentialRestriction).toBe("developer_setup");
  }, 60_000);

  test.each(["new_session_per_run", "reusable_session", "existing_session"] as const)(
    "%s dispatch freezes setup restriction into accepted runs and claimed turns",
    async (runMode) => {
      if (!available) return;
      const grant = await workspaceGrant();
      const { settings } = activities();
      const targetSession =
        runMode === "existing_session"
          ? await createSession(client.db, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              initialMessage: "Existing schedule target",
              resources: [],
              tools: [],
              metadata: {},
              model: settings.openaiModel,
              // Match the metadata-free target's database admission default.
              reasoningEffort: "medium",
              latencyMode: "standard",
              sandboxBackend: "none",
            })
          : null;
      const task = await generatedTask(
        grant,
        {
          firstPartyMcpTools: ["set_session_title", "scheduled_tasks_list"],
          firstPartyMcpPermissions: ["sessions:read", "scheduled_tasks:manage"],
          sessionPolicy: null,
          credentialRestriction: "developer_setup",
        },
        runMode === "new_session_per_run"
          ? undefined
          : { runMode, ...(targetSession ? { targetSessionId: targetSession.id } : {}) },
      );
      const { session, accepted, result } = await dispatchGeneratedSession(grant, task.id);
      const policy = TurnExecutionPolicyV1.parse(accepted?.turnExecutionPolicy);
      expect(policy.credentialRestriction).toBe("developer_setup");
      if (runMode !== "existing_session") {
        const initial = readTurnExecutionPolicyV1(session.metadata);
        expect(initial.kind).toBe("valid");
        if (initial.kind !== "valid") throw new Error("generated session policy missing");
        expect(initial.policy).toEqual(policy);
      } else {
        expect(session.id).toBe(targetSession!.id);
        // A restricted occurrence does not rewrite the target's original authority.
        expect(session.metadata).toEqual({});
      }
      const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
        sessionId: session.id,
        workflowId: result.workflowId,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`unexpected claim: ${claimed.action}`);
      const frozen = readTurnExecutionPolicyV1(claimed.turn.metadata);
      expect(frozen.kind).toBe("valid");
      if (frozen.kind !== "valid") throw new Error("scheduled accepted turn policy missing");
      expect(frozen.policy.credentialRestriction).toBe("developer_setup");
    },
    60_000,
  );

  for (const runMode of ["new_session_per_run", "reusable_session"] as const) {
    test.each(["missing", "altered"] as const)(
      `${runMode} rejects %s standing setup policy during generated-session binding`,
      async (tampering) => {
        if (!available) return;
        const grant = await workspaceGrant();
        const task = await generatedTask(
          grant,
          {
            firstPartyMcpTools: ["set_session_title", "scheduled_tasks_list"],
            firstPartyMcpPermissions: ["sessions:read", "scheduled_tasks:manage"],
            sessionPolicy: null,
            credentialRestriction: "developer_setup",
          },
          runMode === "reusable_session" ? { runMode } : undefined,
        );
        const create = opengeniDb.createSessionWithIdempotencyKeyResult;
        const creation = spyOn(
          opengeniDb,
          "createSessionWithIdempotencyKeyResult",
        ).mockImplementation(async (db, input) => {
          const policy = readTurnExecutionPolicyV1(input.metadata);
          expect(policy.kind).toBe("valid");
          if (policy.kind !== "valid") throw new Error("standing setup policy missing");
          expect(policy.policy.credentialRestriction).toBe("developer_setup");
          const metadata = { ...input.metadata };
          if (tampering === "missing") {
            delete metadata.turnExecutionPolicyV1;
          } else {
            Object.assign(
              metadata,
              metadataWithTurnExecutionPolicyV1({}, { ...policy.policy, latencyMode: "priority" }),
            );
          }
          return await create(db, { ...input, metadata });
        });
        try {
          const { activities: scheduled } = activities();
          expect(
            await scheduled.dispatchScheduledTaskRun({
              workspaceId: grant.workspaceId,
              taskId: task.id,
              triggerType: "scheduled",
              producerKey: `scheduled-creator-${crypto.randomUUID()}`,
            }),
          ).toEqual({ action: "blocked", reason: "scheduled_run_terminal" });
          expect(creation).toHaveBeenCalledTimes(1);
          const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10);
          expect(run).toMatchObject({
            status: "failed",
            error: "scheduled_run_authority_proof_rejected",
          });
          const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
            workspaceId: grant.workspaceId,
            runId: run!.id,
          });
          expect(
            TurnExecutionPolicyV1.parse(accepted?.turnExecutionPolicy).credentialRestriction,
          ).toBe("developer_setup");
        } finally {
          creation.mockRestore();
        }
      },
      60_000,
    );
  }
});
