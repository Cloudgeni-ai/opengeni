import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  CreateScheduledTaskRequest,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  type AccessGrant,
  type OpenGeniSlackBotConnectionMetadata,
} from "@opengeni/contracts";
import { createValidatedScheduledTask } from "@opengeni/core";
import {
  ScheduledTargetChatUnavailableError,
  bindAuthorizedGitHubInstallationRepositories,
  bootstrapWorkspace,
  createDb,
  createRig,
  revokeScopedRig,
  createSession,
  deleteSessionTreeIfQuiescent,
  getOrganizationPrivateSessionSettings,
  getScheduledTargetSessionExecution,
  listScheduledTaskRuns,
  persistSlackBotInstallationWithSuccessAudit,
  reviewScheduledTaskBlockers,
  setConnectionStatus,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
} from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { decideScheduledTaskBlocker } from "../../api/src/scheduled-task-blockers";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";
import { commentOnRefusedPullRequests } from "../src/scheduled-refusal-pr-comments";

// An automation that continues a chat its owner can no longer use: a colleague
// made the chat Only me, or the chat's sandbox environment is gone. No attempt
// can start that run, so it is refused at once and its owner is told why.
// Real PostgreSQL in the production RLS posture and the real dispatch.
setDefaultTimeout(180_000);
const REASON = "scheduled_target_chat_unavailable";
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
const bus = new MemoryEventBus();

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("scheduled-unusable-target");
  if (!acquired) throw new Error("Native PostgreSQL required for scheduled target tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);

afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

function settings() {
  return testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
  });
}

async function member(accountId: string, subjectId: string, role: "owner" | "member") {
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${accountId}, 'Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id, role)
    values (${accountId}, ${subjectId}, 'active', ${personal!.id}, ${role})`;
  return personal!.id;
}

/** One person's automation that continues a colleague's chat (or their own), shared at first. */
async function fixture(options: { environment?: boolean; ownChat?: boolean } = {}) {
  const subjectId = `user:unusable-target:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "unusable-target",
    accountExternalId: crypto.randomUUID(),
    accountName: "Unusable target",
    workspaceExternalSource: "unusable-target",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Unusable target",
    subjectId,
  });
  const grant: AccessGrant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  await member(grant.accountId, subjectId, "owner");
  const colleague = options.ownChat ? subjectId : `user:unusable-target:${crypto.randomUUID()}`;
  if (!options.ownChat) {
    await member(grant.accountId, colleague, "member");
    await shared.admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role)
      values (${grant.accountId}, ${workspaceId}, ${colleague}, 'member')`;
  }
  const scope = { accountId: grant.accountId, workspaceId, subjectId };
  const rig = options.environment
    ? await createRig(app.db, { ...scope, scope: "workspace", name: "Ours" })
    : null;
  const chat = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId,
    visibility: "workspace_shared",
    createdBy: { kind: "subject", subjectId: colleague },
    subjectId: colleague,
    ...(rig ? { rigId: rig.id, rigVersionId: rig.activeVersion!.id } : {}),
    initialMessage: "",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const task = await createValidatedScheduledTask({
    settings: settings(),
    db: app.db,
    objectStorage: null,
    grant,
    payload: CreateScheduledTaskRequest.parse({
      name: "Check the deploys",
      schedule: { type: "manual" },
      agentConfig: { prompt: "Check the deploys", resources: [], tools: [], metadata: {} },
      runMode: "existing_session",
      targetSessionId: chat.id,
      overlapPolicy: "buffer_one",
    }),
  });
  return { grant, workspaceId, taskId: task.id, chatId: chat.id, colleague, rigId: rig?.id };
}
type Ctx = Awaited<ReturnType<typeof fixture>>;

async function fire(
  ctx: Ctx,
  triggerType: "scheduled" | "event" | "manual" = "scheduled",
  producerKey = `unusable-target:${crypto.randomUUID()}`,
  overrides: Parameters<typeof testSettings>[0] = {},
) {
  return await createScheduledTaskActivities(
    async () =>
      ({
        settings: { ...settings(), ...overrides },
        db: app.db,
        bus,
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: ctx.workspaceId,
    taskId: ctx.taskId,
    producerKey,
    ...(triggerType === "manual"
      ? {
          triggerType,
          agentRunUsageIdempotencyKey: `usage:${producerKey}`,
          initiator: { kind: "human", subjectId: ctx.grant.subjectId },
        }
      : { triggerType }),
  } as Parameters<ReturnType<typeof createScheduledTaskActivities>["dispatchScheduledTaskRun"]>[0]);
}

async function runs(ctx: Ctx) {
  return await listScheduledTaskRuns(app.db, ctx.workspaceId, ctx.taskId);
}

async function setVisibility(ctx: Ctx, targetVisibility: "user_private" | "workspace_shared") {
  const setting = await getOrganizationPrivateSessionSettings(app.db, {
    organizationId: ctx.grant.accountId,
    actorSubjectId: ctx.grant.subjectId,
  });
  if (!setting.enabled)
    await updateOrganizationPrivateSessionSettings(app.db, {
      organizationId: ctx.grant.accountId,
      actorSubjectId: ctx.grant.subjectId,
      enabled: true,
      expectedVersion: setting.version,
      operationId: crypto.randomUUID(),
    });
  const [session] = await shared.admin<Array<{ authority_epoch: number }>>`
    select authority_epoch from sessions where id = ${ctx.chatId}`;
  await transitionSessionVisibility(app.db, {
    workspaceId: ctx.workspaceId,
    sessionId: ctx.chatId,
    actorSubjectId: ctx.colleague,
    targetVisibility,
    expectedAuthorityEpoch: session!.authority_epoch,
    operationKey: crypto.randomUUID(),
  });
}

async function apiReview(ctx: Ctx) {
  await reviewScheduledTaskBlockers(
    app.db,
    ctx.workspaceId,
    ctx.taskId,
    decideScheduledTaskBlocker,
  );
}

async function status(ctx: Ctx) {
  const [task] = await shared.admin`select status from scheduled_tasks where id = ${ctx.taskId}`;
  return task!.status;
}

async function review(ctx: Ctx) {
  const [row] = await shared.admin<Array<Record<string, unknown>>>`
    select state, reason, message, blocked_run_id, reviewed_run_id, notice_pending
    from scheduled_task_blocker_reviews where task_id = ${ctx.taskId}`;
  return row;
}

async function inbox(ctx: Ctx) {
  return await shared.admin<Array<Record<string, unknown>>>`
    select recipient_subject_id, title, subtitle, status from opengeni_private.inbox_items
    where source_key like ${`scheduled-task-blocker:${ctx.taskId}:%`} order by created_at`;
}

test("a chat a colleague made Only me refuses the run at once and tells its owner why", async () => {
  const ctx = await fixture();
  await setVisibility(ctx, "user_private");
  const producerKey = `unusable-target:${crypto.randomUUID()}`;
  const refusal = { version: 1, reason: REASON, retryable: false } as const;
  expect(await fire(ctx, "scheduled", producerKey)).toMatchObject({
    action: "blocked",
    reason: REASON,
    refusal,
  });
  // A redelivery answers from the same receipt.
  await fire(ctx, "scheduled", producerKey);
  const [run, ...others] = await runs(ctx);
  expect(others).toEqual([]);
  expect(run).toMatchObject({
    status: "failed",
    error: REASON,
    admissionRefusal: refusal,
    sessionId: null,
  });
  expect(await review(ctx)).toMatchObject({
    state: "notified",
    reason: REASON,
    blocked_run_id: run!.id,
    reviewed_run_id: run!.id,
  });
  const items = await inbox(ctx);
  expect(items).toHaveLength(1);
  // Neither the run nor the notice says what became of someone else's chat.
  expect(JSON.stringify([run, items])).not.toContain(ctx.chatId);
  expect(JSON.stringify(items)).not.toMatch(/only me|private|deleted/iu);
});

test("later runs stay quiet, and the automation recovers when the chat is shared again", async () => {
  const ctx = await fixture();
  await setVisibility(ctx, "user_private");
  await fire(ctx);
  const first = await review(ctx);
  await fire(ctx);
  expect(await review(ctx)).toMatchObject({
    message: first!.message,
    blocked_run_id: first!.blocked_run_id,
  });
  expect(await inbox(ctx)).toHaveLength(1);
  // An API that also reviews refused runs, of this or an earlier release,
  // leaves the automation running.
  await apiReview(ctx);
  expect(await status(ctx)).toBe("active");
  await setVisibility(ctx, "workspace_shared");
  expect(await fire(ctx)).toMatchObject({ action: expect.stringMatching(/start|signal/u) });
  // Stands in for the chat finishing that run.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_task_runs set status = 'succeeded'
      where task_id = ${ctx.taskId} and status <> 'failed'`;
  });
  await apiReview(ctx);
  expect(await review(ctx)).toMatchObject({ state: "clear" });
  expect((await inbox(ctx)).filter((item) => item.status === "open")).toEqual([]);
});

test("a run its owner starts by hand says why and adds no notice", async () => {
  const ctx = await fixture();
  await setVisibility(ctx, "user_private");
  expect(await fire(ctx, "manual")).toMatchObject({ action: "blocked", reason: REASON });
  expect(await runs(ctx)).toMatchObject([{ status: "failed", error: REASON }]);
  expect(await review(ctx)).toBeUndefined();
});

test("runs recorded out of order never pause the automation", async () => {
  const ctx = await fixture();
  await setVisibility(ctx, "user_private");
  await fire(ctx, "event");
  const [newest] = await runs(ctx);
  // The run recorded first started last, as when several events arrive at once.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_task_runs set created_at = now() + interval '1 minute'
      where id = ${newest!.id}`;
  });
  await fire(ctx, "event");
  expect(await runs(ctx)).toHaveLength(2);
  expect(await review(ctx)).toMatchObject({ state: "notified", reviewed_run_id: newest!.id });
  await apiReview(ctx);
  expect(await status(ctx)).toBe("active");
  expect(await inbox(ctx)).toMatchObject([{ status: "open" }]);
});

test("events arriving together give one notice and leave the automation running", async () => {
  const ctx = await fixture();
  await setVisibility(ctx, "user_private");
  await Promise.all(Array.from({ length: 4 }, () => fire(ctx, "event")));
  await apiReview(ctx);
  expect(await runs(ctx)).toHaveLength(4);
  expect(await status(ctx)).toBe("active");
  expect(await review(ctx)).toMatchObject({ state: "notified", reason: REASON });
  expect(await inbox(ctx)).toMatchObject([{ status: "open" }]);
});

test("the owner is told again after changing the automation, then once", async () => {
  const ctx = await fixture();
  await setVisibility(ctx, "user_private");
  await fire(ctx);
  await shared.admin`update scheduled_tasks set updated_at = clock_timestamp()
    where id = ${ctx.taskId}`;
  await fire(ctx);
  await fire(ctx);
  await apiReview(ctx);
  expect(await status(ctx)).toBe("active");
  expect(await review(ctx)).toMatchObject({ blocked_run_id: (await runs(ctx))[1]!.id });
  const items = await inbox(ctx);
  expect(items).toHaveLength(2);
  expect(items.filter((item) => item.status === "open")).toHaveLength(1);
});

test("a deleted chat keeps its own reason", async () => {
  const ctx = await fixture();
  expect(
    (
      await deleteSessionTreeIfQuiescent(app.db, {
        workspaceId: ctx.workspaceId,
        subjectId: ctx.colleague,
        sessionId: ctx.chatId,
      })
    ).status,
  ).toBe("deleted");
  await fire(ctx);
  expect(await runs(ctx)).toMatchObject([
    { status: "failed", error: "scheduled_target_session_unavailable" },
  ]);
});

test("a chat whose sandbox environment was deleted refuses the run the same way", async () => {
  const ctx = await fixture({ environment: true });
  await revokeScopedRig(
    app.db,
    {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.workspaceId,
      subjectId: ctx.grant.subjectId,
    },
    ctx.rigId!,
  );
  expect(await fire(ctx)).toMatchObject({ action: "blocked", reason: REASON });
  expect(await runs(ctx)).toMatchObject([{ status: "failed", error: REASON }]);
  expect(await inbox(ctx)).toHaveLength(1);
});

test("a run an event started says the event isn't tried again", async () => {
  const ctx = await fixture();
  await setVisibility(ctx, "user_private");
  await fire(ctx, "event");
  expect((await review(ctx))!.message).toEndWith(
    "The event that started it wasn't handled and isn't tried again.",
  );
  expect(await inbox(ctx)).toHaveLength(1);
});

test("an earlier general notice is replaced by the reason", async () => {
  const ctx = await fixture();
  await createScheduledTaskActivities(
    async () => ({ settings: settings(), db: app.db, bus }) as unknown as ActivityServices,
  ).recordScheduledTaskDispatchFailure({
    workspaceId: ctx.workspaceId,
    taskId: ctx.taskId,
    triggerType: "scheduled",
    producerKey: `unusable-target:${crypto.randomUUID()}`,
  });
  expect(await review(ctx)).toMatchObject({ reason: "scheduled_dispatch_exhausted" });
  await setVisibility(ctx, "user_private");
  await fire(ctx);
  expect(await review(ctx)).toMatchObject({ state: "notified", reason: REASON });
  expect((await inbox(ctx)).filter((item) => item.status === "open")).toHaveLength(1);
});

test("a failure that may pass is still thrown and tried again", async () => {
  const ctx = await fixture();
  await expect(
    getScheduledTargetSessionExecution(
      app.db,
      ctx.workspaceId,
      crypto.randomUUID(),
      ctx.grant.subjectId,
    ),
  ).rejects.not.toBeInstanceOf(ScheduledTargetChatUnavailableError);
  // An automation without an owner is not affected by whose chat it is.
  await setVisibility(ctx, "user_private");
  await expect(
    getScheduledTargetSessionExecution(app.db, ctx.workspaceId, ctx.chatId, null),
  ).resolves.toBeDefined();
});

/** The same person's automation that runs in a new chat with a Slack bot. */
async function slackFixture() {
  const ctx = await fixture({ ownChat: true });
  const suffix = crypto.randomUUID().replaceAll("-", "");
  const metadata: OpenGeniSlackBotConnectionMetadata = {
    credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
    credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
    slackTeamId: `T${suffix}`,
    slackTeamName: "Unusable target",
    botUserId: `U${suffix}`,
    botId: `B${suffix}`,
    botDisplayName: "Opengeni",
    verifiedAt: new Date(0).toISOString(),
  };
  /** Connects the bot, or reconnects the same one, as the Slack install does. */
  const connectBot = async () =>
    await persistSlackBotInstallationWithSuccessAudit(app.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.workspaceId,
      subjectId: ctx.grant.subjectId!,
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId: metadata.slackTeamId,
      credentialEncrypted: "fixture-bot",
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
      verifiedInstallAt: new Date(metadata.verifiedAt),
      metadata,
    });
  const bot = await connectBot();
  const task = await createValidatedScheduledTask({
    settings: settings(),
    db: app.db,
    objectStorage: null,
    grant: ctx.grant,
    payload: CreateScheduledTaskRequest.parse({
      name: "Post the deploys",
      schedule: { type: "manual" },
      agentConfig: {
        prompt: "Post the deploys",
        resources: [],
        tools: [],
        metadata: {},
        slackBotConnectionId: bot.id,
      },
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
    }),
  });
  const setBot = async (connectionStatus: "revoked" | "needs_reauth" | "error") =>
    expect(
      await setConnectionStatus(app.db, ctx.workspaceId, connectionStatus, null, {
        id: bot.id,
        version: bot.version,
        subjectId: null,
      }),
    ).toBe(true);
  return { ...ctx, taskId: task.id, setBot, connectBot };
}

test.each(["revoked", "needs_reauth"] as const)(
  "a Slack bot that is %s refuses the run at once, tells the owner once, and pauses nothing",
  async (connectionStatus) => {
    const reason = "scheduled_slack_authority_unavailable";
    const ctx = await slackFixture();
    await ctx.setBot(connectionStatus);
    for (let round = 0; round < 3; round += 1)
      expect(await fire(ctx, "event")).toMatchObject({
        action: "blocked",
        reason,
        refusal: { version: 1, reason, retryable: false },
      });
    await apiReview(ctx);
    expect(await status(ctx)).toBe("active");
    expect(await runs(ctx)).toMatchObject(
      Array.from({ length: 3 }, () => ({ status: "failed", error: reason, sessionId: null })),
    );
    expect(await review(ctx)).toMatchObject({
      state: "notified",
      reason,
      message: expect.stringContaining("The Slack bot it uses isn't connected."),
    });
    expect(await inbox(ctx)).toMatchObject([{ status: "open" }]);
    // Reconnecting the same bot is enough.
    await ctx.connectBot();
    expect(await fire(ctx)).toMatchObject({ action: "start" });
  },
);

test("a Slack bot in an error state is still thrown and tried again", async () => {
  const ctx = await slackFixture();
  await ctx.setBot("error");
  await expect(fire(ctx)).rejects.toThrow("not active (error)");
  expect(await runs(ctx)).toEqual([]);
  expect(await review(ctx)).toBeUndefined();
});

/** Refuses a run a pull request event started, for want of credits, and returns the comment. */
async function pullRequestComment(ctx: Ctx) {
  const occurrenceId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const scope = { accountId: ctx.grant.accountId, workspaceId: ctx.workspaceId };
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const [source] = await tx<Array<{ id: string }>>`
      insert into event_sources
        (account_id, workspace_id, name, kind, visibility, external_key, created_by_subject_id)
      values (${scope.accountId}, ${scope.workspaceId}, 'GitHub', 'github', 'workspace',
        ${crypto.randomUUID()}, ${ctx.grant.subjectId!}) returning id`;
    await tx`insert into inbound_events
      (id, account_id, workspace_id, source_id, type, occurred_at, summary, actor_kind, actor_name,
        data)
      values (${eventId}, ${scope.accountId}, ${scope.workspaceId}, ${source!.id},
        'pull_request.opened', now(), 'Opened', 'person', 'octocat', ${tx.json({
          repository: { id: 42, full_name: "acme/api" },
          pull_request: { number: 7 },
        })})`;
    await tx`insert into scheduled_task_event_occurrences
      (id, account_id, workspace_id, task_id, trigger_ids, event_count, event_ids, events)
      values (${occurrenceId}, ${scope.accountId}, ${scope.workspaceId}, ${ctx.taskId},
        array[gen_random_uuid()], 1, array[${eventId}::uuid], '[]'::jsonb)`;
  });
  const checkedAt = new Date();
  await bindAuthorizedGitHubInstallationRepositories(app.db, {
    ...scope,
    installationId: 7000,
    githubAccountId: 9001,
    accountLogin: "acme",
    accountType: "User",
    linkedBySubjectId: ctx.grant.subjectId!,
    githubActorId: 9001,
    githubActorLogin: "acme",
    authorityKind: "personal_owner",
    authorityCheckedAt: checkedAt,
    authorityExpiresAt: new Date(checkedAt.getTime() + 600_000),
    authorityNonce: crypto.randomUUID(),
    repositoryIds: [42],
    eventRouteSecret: null,
  });
  const producerKey = `scheduled-task-event:${occurrenceId}`;
  expect(
    await fire(ctx, "event", producerKey, { billingMode: "stripe", usageLimitsMode: "managed" }),
  ).toMatchObject({ action: "blocked", reason: "insufficient_credits" });
  const posted: string[] = [];
  const warnings: unknown[] = [];
  await commentOnRefusedPullRequests(
    {
      db: app.db,
      settings: { ...settings(), githubAppSlug: "opengeni" },
      lookup: (async () => ({ id: 42 })) as never,
      mintToken: async () => "token",
      fetch: async (_url, init) => {
        if (init.method !== "POST") return Response.json([]);
        posted.push((JSON.parse(String(init.body)) as { body: string }).body);
        return Response.json({}, { status: 201 });
      },
      warn: (...warning) => warnings.push(warning),
    },
    { workspaceId: ctx.workspaceId, taskId: ctx.taskId, producerKey },
  );
  expect(warnings).toEqual([]);
  expect(posted).toHaveLength(1);
  return posted[0]!;
}

test("a pull request comment names an automation only while its chat is shared", async () => {
  const ctx = await fixture({ ownChat: true });
  expect(await pullRequestComment(ctx)).toStartWith(
    "Opengeni couldn't run the automation `Check the deploys` on this pull request: ",
  );
  // Making the chat Only me hides its automation from everyone else, whatever
  // refuses the next run.
  const hidden = await fixture({ ownChat: true });
  await setVisibility(hidden, "user_private");
  const comment = await pullRequestComment(hidden);
  expect(comment).toStartWith("Opengeni couldn't run an automation on this pull request: ");
  expect(comment).not.toContain("Check the deploys");
});
