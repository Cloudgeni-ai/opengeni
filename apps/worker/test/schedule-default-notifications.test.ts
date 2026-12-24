import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AccessGrant, type FirstPartyMcpToolName, type Permission } from "@opengeni/contracts";
import { requirePermission } from "@opengeni/core";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createScheduledTask,
  createSession,
  getScheduledTaskRunAcceptedExecution,
  getSession,
  initializeSessionStartAtomically,
  listInboxItems,
  listScheduledTaskRuns,
  readDecisionStack,
  setMemberNotificationsAllowed,
  getSessionInboxRecipient,
  registerNativePushDevice,
  type SessionCommandActor,
} from "@opengeni/db";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import * as z from "zod/v4";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { migrate } from "../../../packages/db/src/migrate";
import { provisionRoles } from "../../../packages/db/src/provision-roles";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../../../packages/db/src/canonical-human-identities";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import { registerDecisionCardTool } from "../../api/src/mcp/decision-card-tool";
import { registerNotificationTools } from "../../api/src/mcp/notification-tools";
import type { ActivityServices } from "../src/activities/types";

let owned: OwnerMigratedTestDatabase;
let client: ReturnType<typeof createDb>;
let appUrl: string;
beforeAll(async () => {
  const acquired = await acquireOwnerMigratedTestDatabase("schedule-default-notifications");
  if (!acquired) throw new Error("PostgreSQL is required");
  owned = acquired;
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const url = new URL(owned.ownerUrl);
  url.username = "opengeni_app";
  url.password = owned.appPassword;
  appUrl = url.toString();
  client = createDb(appUrl, { max: 4, searchPath: "public", rlsStrategy: "force" });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await owned?.release();
}, 60_000);

async function fixture(
  options: {
    tools?: FirstPartyMcpToolName[] | null;
    intent?: "workspace_default" | "explicit";
    runMode?: "existing_session" | "reusable_session" | "new_session_per_run";
    ownerless?: boolean;
    permissions?: Permission[];
    /** The workspace has decision cards, which replace notifications in these chats. */
    cards?: boolean;
  } = {},
) {
  const owner = `user:${crypto.randomUUID()}`;
  const other = `user:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "schedule-default-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Test",
    workspaceExternalSource: "schedule-default-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Team",
    subjectId: owner,
  });
  const accountId = access.defaultAccountId!;
  const workspaceId = access.defaultWorkspaceId!;
  for (const subject of [owner, other]) {
    const [personal] =
      await owned.admin`insert into workspaces (account_id,name) values (${accountId},'Personal') returning id`;
    await owned.admin`insert into organization_memberships (account_id,subject_id,status,personal_workspace_id)
      values (${accountId},${subject},'active',${personal!.id})`;
  }
  await owned.admin`insert into workspace_memberships (account_id,workspace_id,subject_id,permissions)
    values (${accountId},${workspaceId},${other},'["sessions:read"]')`;
  if (options.cards)
    await owned.admin`update workspaces set settings = settings || '{"decisionCardsEnabled":true}'::jsonb
      where id = ${workspaceId}`;
  const permissions = options.permissions ?? ["sessions:read", "sessions:control"];
  const makeSession = (subjectId: string, intent: "workspace_default" | "explicit") =>
    createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "Work",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      firstPartyMcpTools: ["set_session_title"],
      firstPartyMcpPermissions: permissions,
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null, firstPartyMode: intent },
      createdBy: { kind: "subject", subjectId },
    });
  const source = await makeSession(owner, options.intent ?? "workspace_default");
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: source.id,
    clientEventId: crypto.randomUUID(),
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const sourceAttemptId = crypto.randomUUID();
  const sourceClaim = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: source.id,
    workflowId: `session-${source.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: sourceAttemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (sourceClaim.action !== "claimed") throw new Error("source claim failed");
  const actor: SessionCommandActor = {
    type: "agent_attempt",
    sessionId: source.id,
    turnId: sourceClaim.turn.id,
    attemptId: sourceAttemptId,
    executionGeneration: sourceClaim.turn.executionGeneration,
  };
  const target =
    options.runMode === "existing_session" ? await makeSession(other, "workspace_default") : null;
  const makeTask = () =>
    createScheduledTask(client.db, {
      accountId,
      workspaceId,
      createdBy: options.ownerless
        ? { kind: "service", subjectId: "test-scheduler" }
        : { kind: "subject", subjectId: owner },
      ...(!options.ownerless ? { createdByActor: actor } : {}),
      name: "Check progress",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `test-${crypto.randomUUID()}`,
      runMode: options.runMode ?? "new_session_per_run",
      ...(target ? { targetSessionId: target.id } : {}),
      overlapPolicy: "allow_concurrent",
      metadata: {},
      agentConfig: {
        prompt: "Check progress",
        model: "scripted-model",
        tools: [],
        resources: [],
        metadata: {},
      },
      creatorPolicy: {
        firstPartyMcpTools: options.tools === undefined ? null : options.tools,
        firstPartyMcpPermissions: permissions,
        sessionPolicy: null,
      },
    });
  const task = await makeTask();
  const bus = new MemoryEventBus();
  const settings = testSettings({ databaseUrl: appUrl, sandboxBackend: "none" });
  const activities = createScheduledTaskActivities(
    async () => ({ settings, db: client.db, bus }) as unknown as ActivityServices,
  );
  async function dispatch(taskId = task.id) {
    const producerKey = crypto.randomUUID();
    const input = { workspaceId, taskId, triggerType: "scheduled" as const, producerKey };
    const result = await activities.dispatchScheduledTaskRun(input);
    if (result.action !== "start" && result.action !== "signal") {
      throw new Error(
        JSON.stringify({
          result,
          runs: await listScheduledTaskRuns(client.db, workspaceId, taskId, 1),
        }),
      );
    }
    const [run] = await listScheduledTaskRuns(client.db, workspaceId, taskId, 1);
    const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
      workspaceId,
      runId: run!.id,
    });
    const session = await getSession(client.db, workspaceId, result.sessionId);
    return { result, run: run!, accepted: accepted!, session: session!, input };
  }
  async function notifier(result: Awaited<ReturnType<typeof dispatch>>["result"]) {
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: result.sessionId,
      workflowId: result.workflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error(JSON.stringify(claim));
    type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    const handlers = new Map<string, Handler>();
    const grant: AccessGrant = {
      ...access.workspaceGrants[0]!,
      permissions,
      permissionMode: "explicit",
    };
    const surface = {
      server: {
        registerTool: (name: string, config: { inputSchema: z.ZodRawShape }, handler: Handler) =>
          handlers.set(name, async (args) => handler(z.object(config.inputSchema).parse(args))),
      } as never,
      deps: { db: client.db, bus, settings } as never,
      grant,
      sessionId: result.sessionId,
      authorize: async () => {
        requirePermission(grant, "sessions:control");
      },
      attempt: () => ({
        accountId,
        workspaceId,
        subjectId: owner,
        callerSessionId: result.sessionId,
        callerTurnId: claim.turn.id,
        callerAttemptId: attemptId,
        callerExecutionGeneration: claim.turn.executionGeneration,
      }),
      json: (value: unknown) => ({
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
      }),
    };
    if (options.cards) {
      const cards = registerDecisionCardTool({ ...surface, replacesNotices: true });
      registerNotificationTools({ ...surface, cards: () => cards });
    } else registerNotificationTools(surface);
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await handlers.get(name)!(args)).content[0]!.text);
    return { call, claim };
  }
  const inbox = (subjectId: string) => listInboxItems(client.db, { accountId, subjectId });
  /** The keys of the cards that wait for them, from the top. */
  const stack = async (subjectId: string) =>
    (await readDecisionStack(client.db, { accountId, subjectId })).entries.map((card) => ({
      key: card.key,
      sessionId: card.sessionId,
    }));
  return {
    accountId,
    workspaceId,
    owner,
    other,
    source,
    task,
    makeTask,
    dispatch,
    notifier,
    inbox,
    stack,
    settings,
    activities,
  };
}

test("default tools remain live on generated reusable chats; accepted occurrences stay frozen", async () => {
  const f = await fixture({ runMode: "reusable_session" });
  const first = await f.dispatch();
  expect(first.accepted.resolvedFirstPartyMcpTools).toContain("notify_user");
  expect(first.session.toolPolicy.firstPartyMode).toBe("workspace_default");
  expect(first.session.firstPartyMcpPermissions).toEqual(["sessions:read", "sessions:control"]);
  await owned.admin`update workspaces set settings = settings || '{"sessionToolDefaults":{"firstPartyMcpTools":["set_session_title"]}}'::jsonb where id = ${f.workspaceId}`;
  const second = await f.dispatch();
  expect(second.session.id).toBe(first.session.id);
  expect(second.accepted.targetSessionExecution?.effectiveFirstPartyMcpTools).toEqual([
    "set_session_title",
  ]);
  expect(
    (
      await getScheduledTaskRunAcceptedExecution(client.db, {
        workspaceId: f.workspaceId,
        runId: first.run.id,
      })
    )?.resolvedFirstPartyMcpTools,
  ).toEqual(first.accepted.resolvedFirstPartyMcpTools);
});

test.each([
  { tools: ["set_session_title"] as FirstPartyMcpToolName[] },
  { tools: [] as FirstPartyMcpToolName[] },
])("explicit tools stay fixed: %j", async ({ tools }) => {
  const f = await fixture({ tools, intent: "explicit" });
  const run = await f.dispatch();
  expect(run.accepted.resolvedFirstPartyMcpTools).toEqual(tools);
  expect(run.session.toolPolicy.firstPartyMode).not.toBe("workspace_default");
});

async function registerPhone(subjectId: string) {
  const userId = subjectId.slice(5);
  await owned.admin`insert into auth_users (id,name,email,email_verified)
    values (${userId},'Owner',${`${userId}@example.test`},true)`;
  await owned.admin`insert into auth_identities (id,user_id,account_id,provider_id,created_at,updated_at)
    values (${crypto.randomUUID()},${userId},${userId},'credential',now(),now())`;
  await ensureCanonicalHumanIdentityForAuthUser(client.db, userId);
  await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  const projection = await getCanonicalHumanIdentityProjection(client.db, userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(client.db, {
    authUserId: userId,
    providerId: "credential",
  });
  const authSessionId = crypto.randomUUID();
  await owned.admin`insert into auth_sessions
    (id,user_id,token,expires_at,user_agent,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision)
    values (${authSessionId},${userId},${crypto.randomUUID()},now()+interval '1 day','OpenGeni app (iOS)',
      ${projection.activeIdentity.id},${projection.activeIdentity.identityRevision},${projection.activeIdentity.authRevision},${binding.id},${binding.revision})`;
  await registerNativePushDevice(client.db, {
    authSessionId,
    platform: "ios",
    appId: "ai.opengeni.app",
    environment: "development",
    token: crypto.randomUUID().replaceAll("-", "").repeat(2),
    rules: ["agent"],
  });
  return authSessionId;
}

test("ordinary notify_user in another person's chat reaches the scheduled turn initiator once", async () => {
  const f = await fixture({ runMode: "existing_session" });
  const run = await f.dispatch();
  const { call, claim } = await f.notifier(run.result);
  const phone = await registerPhone(f.owner);
  expect(claim.turn.initiatingHumanSubjectId).toBe(f.owner);
  expect(
    await getSessionInboxRecipient(client.db, f.workspaceId, run.session.id, claim.turn.id),
  ).toMatchObject({ subjectId: f.owner });
  expect(await call("notify_user", { title: "Blocked", key: "blocked" })).toMatchObject({
    delivered: true,
    updatedInPlace: false,
  });
  expect(await call("notify_user", { title: "Still blocked", key: "blocked" })).toMatchObject({
    delivered: true,
    updatedInPlace: true,
  });
  expect((await f.inbox(f.owner)).filter((i) => i.kind === "notification")).toHaveLength(1);
  expect(await f.inbox(f.other)).toEqual([]);
  const deliveries =
    await owned.admin`select payload from opengeni_private.native_push_deliveries where auth_session_id=${phone}`;
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]!.payload).toMatchObject({
    subjectId: f.owner,
    sessionId: run.session.id,
    rule: "agent",
  });
  await call("notification_withdraw", { key: "blocked" });
  expect((await f.inbox(f.owner)).filter((i) => i.kind === "notification")).toEqual([]);
});

test("a turn without a human does not fall back to the destination chat creator", async () => {
  const f = await fixture({ ownerless: true, runMode: "existing_session" });
  const run = await f.dispatch();
  const { call } = await f.notifier(run.result);
  expect(await call("notify_user", { title: "Ready" })).toMatchObject({
    delivered: false,
    undeliveredReason: "no_human_recipient",
  });
  expect(await f.inbox(f.other)).toEqual([]);
});

test("tool intent does not grant notification permission", async () => {
  const f = await fixture({ permissions: ["sessions:read"] });
  const { call } = await f.notifier((await f.dispatch()).result);
  await expect(call("notify_user", { title: "Ready" })).rejects.toThrow();
});

const question = (title: string) => ({ title, ifYouWait: "Nothing is ordered" });

test("a run's cards go to the schedule's owner, whether it posts a card or still notifies", async () => {
  const f = await fixture({ cards: true });
  const run = await f.dispatch();
  const { call } = await f.notifier(run.result);
  await call("decision_card", { action: "post", key: "order", card: question("Order more?") });
  expect(await call("notify_user", { title: "Stock is low", key: "stock" })).toMatchObject({
    delivered: true,
  });
  const sessionId = run.session.id;
  expect(await f.stack(f.owner)).toEqual([
    { key: "order", sessionId },
    { key: "stock", sessionId },
  ]);
  expect(await f.stack(f.other)).toEqual([]);
  expect((await f.inbox(f.owner)).filter((item) => item.kind === "notification")).toEqual([]);
});

test("a daily note is one card: a newer run's takes the place of the unread one", async () => {
  const f = await fixture({ cards: true });
  const runs = [await f.dispatch(), await f.dispatch()];
  const [monday, tuesday] = [await f.notifier(runs[0]!.result), await f.notifier(runs[1]!.result)];
  const [mondayChat, tuesdayChat] = runs.map((run) => run.session.id);
  expect(mondayChat).not.toBe(tuesdayChat);
  const note = (title: string, key = "report") => ({
    action: "post",
    key,
    card: { kind: "fyi", title },
  });
  await monday!.call("decision_card", { action: "post", key: "ask", card: question("Order?") });
  await monday!.call("decision_card", note("Monday"));
  await monday!.call("decision_card", note("Something else", "other"));
  await tuesday!.call("notify_user", { title: "Tuesday", key: "report" });
  const now = [
    { key: "ask", sessionId: mondayChat },
    { key: "other", sessionId: mondayChat },
    { key: "report", sessionId: tuesdayChat },
  ];
  expect(await f.stack(f.owner)).toEqual(now as never);
  const withdrawn = await owned.admin`select payload from session_events
    where session_id = ${mondayChat!} and type = 'session.card.withdrawn'`;
  expect(withdrawn).toHaveLength(1);
  // A run that reports late doesn't take a newer one's place.
  await monday!.call("decision_card", note("Monday, late"));
  expect(await f.stack(f.owner)).toContainEqual({ key: "report", sessionId: tuesdayChat! });
});

test("a newer run takes back only its own schedule's unread news for the same person", async () => {
  const f = await fixture({ cards: true });
  await setMemberNotificationsAllowed(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: f.other,
    allowed: true,
  });
  const news = (key: string) => ({ action: "post", key, card: { kind: "fyi", title: key } });
  const post = async (run: Awaited<ReturnType<typeof f.dispatch>>, cards: object[]) => {
    const { call } = await f.notifier(run.result);
    for (const card of cards) await call("decision_card", { ...card });
    return run.session.id;
  };
  const deciders = [f.owner, f.other];
  const monday = await post(await f.dispatch(), [
    { action: "post", key: "question", card: question("Order?") },
    { ...news("for-both"), deciders },
    news("now-a-question"),
    news("plain"),
  ]);
  const elsewhere = await post(await f.dispatch((await f.makeTask()).id), [news("other-schedule")]);
  const event = await f.dispatch();
  await owned.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update scheduled_task_runs set trigger_type = 'event' where id = ${event.run.id}`;
  });
  const triggered = await post(event, [news("from-an-event")]);
  const tuesday = await post(await f.dispatch(), [
    ...["question", "for-both", "other-schedule", "from-an-event", "plain"].map(news),
    { action: "post", key: "now-a-question", card: question("Order now?") },
  ]);
  const names = new Map([
    [monday, "monday"],
    [elsewhere, "elsewhere"],
    [triggered, "triggered"],
    [tuesday, "tuesday"],
  ]);
  const waiting: Record<string, (string | undefined)[]> = {};
  for (const { key, sessionId } of await f.stack(f.owner))
    waiting[key] = [...(waiting[key] ?? []), names.get(sessionId)].sort();
  expect(waiting).toEqual({
    question: ["monday", "tuesday"],
    "for-both": ["monday", "tuesday"],
    "now-a-question": ["monday", "tuesday"],
    "other-schedule": ["elsewhere", "tuesday"],
    "from-an-event": ["triggered", "tuesday"],
    plain: ["tuesday"],
  });
});

test("a question of an earlier run still waits when a newer run asks it again", async () => {
  const f = await fixture({ cards: true });
  for (const run of [await f.dispatch(), await f.dispatch()]) {
    const { call } = await f.notifier(run.result);
    await call("decision_card", { action: "post", key: "order", card: question("Order more?") });
  }
  expect((await f.stack(f.owner)).map((card) => card.key)).toEqual(["order", "order"]);
});

test("a run in another person's chat asks the schedule's owner, not that person", async () => {
  const f = await fixture({ cards: true, runMode: "existing_session" });
  const run = await f.dispatch();
  const { call } = await f.notifier(run.result);
  await call("decision_card", { action: "post", key: "order", card: question("Order more?") });
  expect((await f.stack(f.owner)).map((card) => card.key)).toEqual(["order"]);
  expect(await f.stack(f.other)).toEqual([]);
});

test("a turn that works for no person refuses a card, and its notification says nobody got it", async () => {
  const f = await fixture({ cards: true, ownerless: true, runMode: "existing_session" });
  const { call } = await f.notifier((await f.dispatch()).result);
  await expect(
    call("decision_card", { action: "post", key: "order", card: question("Order more?") }),
  ).rejects.toThrow("This chat works for no person, so there is nobody to ask.");
  expect(await call("notify_user", { title: "Ready" })).toMatchObject({
    delivered: false,
    undeliveredReason: "no_human_recipient",
  });
  expect(await f.stack(f.other)).toEqual([]);
});

test("a chat of its own for a schedule nobody owns has neither cards nor notifications", async () => {
  const f = await fixture({ cards: true, ownerless: true });
  const run = await f.dispatch();
  for (const tool of ["decision_card", "notify_user", "notification_withdraw"] as const)
    expect(run.accepted.resolvedFirstPartyMcpTools).not.toContain(tool);
});
