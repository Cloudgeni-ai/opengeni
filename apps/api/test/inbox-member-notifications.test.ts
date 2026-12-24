import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createWorkspaceWebhook,
  getMemberNotificationsAllowed,
  grantWorkspaceAccess,
  initializeSessionStartAtomically,
  listInboxItems,
  listSessionEvents,
  setMemberNotificationsAllowed,
  updateInboxItemAttention,
  type DbClient,
  type InboxItemRow,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";

import { registerNotificationTools } from "../src/mcp/notification-tools";
import { itemsWithUnavailableSession, presentInboxItem } from "../src/routes/inbox";

/* Notifying another member of the workspace: it reaches them only while they
   allow other members' agents to, shows who it came from, keeps per-person
   copies of one key, and never reaches non-members or speaks for nobody. */

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("inbox-member-notifications");
  if (!shared) {
    if (requireRealDatabase) throw new Error("PostgreSQL test database unavailable");
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

type Handler = (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;

async function setup(options: { creator?: string } = {}) {
  const db = client.db;
  const ada = `user:${crypto.randomUUID()}`;
  const bea = `user:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "inbox-member-notifications",
    accountExternalId: `account:${crypto.randomUUID()}`,
    accountName: "Team",
    workspaceExternalSource: "inbox-member-notifications",
    workspaceExternalId: `workspace:${crypto.randomUUID()}`,
    workspaceName: "Team",
    subjectId: ada,
    subjectLabel: "Ada",
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  await grantWorkspaceAccess(db, {
    ...scope,
    subjectId: bea,
    subjectLabel: "Bea",
    permissions: ["sessions:read"],
  });
  const creator = options.creator ?? ada;
  const session = await createSession(db, {
    ...scope,
    initialMessage: "Work",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: creator, label: "Creator" },
    createdByContext: { label: "Creator" },
  });
  await initializeSessionStartAtomically(db, {
    ...scope,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(db, scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`expected a claim, got ${claimed.action}`);
  const handlers = new Map<string, Handler>();
  registerNotificationTools({
    server: {
      registerTool: (name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
      },
    } as never,
    deps: { db, bus: new MemoryEventBus() } as never,
    grant: grant as never,
    sessionId: session.id,
    authorize: async () => undefined,
    attempt: () => ({
      callerTurnId: claimed.turn.id,
      callerExecutionGeneration: claimed.turn.executionGeneration,
      callerAttemptId: attemptId,
    }),
    json: (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] }),
  });
  const call = async (name: string, input: Record<string, unknown>) =>
    JSON.parse((await handlers.get(name)!(input)).content[0]!.text) as Record<string, any>;
  const notify = (input: Record<string, unknown>) =>
    call("notify_user", { message: "", urgency: "normal", ...input });
  const inboxOf = async (subjectId: string) =>
    (await listInboxItems(db, { accountId: scope.accountId, subjectId })).filter(
      (item) => item.sessionId === session.id && item.kind === "notification",
    );
  return { db, scope, ada, bea, session, notify, call, inboxOf };
}

describe("notifying another member of the workspace", () => {
  test("is off by default: the agent is told and nothing reaches the member", async () => {
    if (!shared) return;
    const { scope, bea, notify, inboxOf } = await setup();
    expect(await getMemberNotificationsAllowed(client.db, { ...scope, subjectId: bea })).toBe(
      false,
    );
    await expect(
      notify({ title: "Review ready", key: "review", recipient: "Bea" }),
    ).rejects.toThrow("Bea hasn't allowed other people's agents to notify them in this workspace");
    expect(await inboxOf(bea)).toEqual([]);
  });

  test("never reaches someone outside the workspace", async () => {
    if (!shared) return;
    const { notify } = await setup();
    const outsider = `user:${crypto.randomUUID()}`;
    await expect(notify({ title: "Hi", recipient: outsider })).rejects.toThrow(
      "is not a member of this workspace",
    );
    await expect(notify({ title: "Hi", recipient: "Nobody" })).rejects.toThrow(
      "is not a member of this workspace",
    );
  });

  test("a session that works for no person cannot notify members", async () => {
    if (!shared) return;
    const { scope, bea, session, notify } = await setup({ creator: "service:nightly" });
    await setMemberNotificationsAllowed(client.db, { ...scope, subjectId: bea, allowed: true });
    await expect(notify({ title: "Hi", recipient: "Bea" })).rejects.toThrow(
      "This session works for no person",
    );
    // Owner-less notifications are still recorded, saying why nobody was notified.
    expect(await notify({ title: "Ready", key: "ready" })).toMatchObject({
      ok: true,
      delivered: false,
      undeliveredReason: "no_human_recipient",
    });
    const posted = (await listSessionEvents(client.db, scope.workspaceId, session.id)).filter(
      (event) => event.type === "session.notification.posted",
    );
    expect(posted.map((event) => event.payload)).toEqual([
      expect.objectContaining({ key: "ready", undeliveredReason: "no_human_recipient" }),
    ]);
  });

  test("an agent's notice records an agent origin, whatever its key looks like", async () => {
    if (!shared) return;
    const { scope, session, notify, call } = await setup();
    // Shaped like one of the platform's own keys: the origin comes from who
    // wrote it, never from its key.
    const key = `call:${crypto.randomUUID()}`;
    await notify({ title: "Deploy finished", key });
    await call("notification_withdraw", { key });
    const events = (await listSessionEvents(client.db, scope.workspaceId, session.id)).filter(
      (event) => event.type.startsWith("session.notification."),
    );
    expect(
      events.map((event) => [event.type, (event.payload as { origin?: unknown }).origin]),
    ).toEqual([
      ["session.notification.posted", { kind: "agent" }],
      ["session.notification.withdrawn", { kind: "agent" }],
    ]);
  });

  test("an owner-less notification an integration webhook receives is reported as handed to it", async () => {
    if (!shared) return;
    const { scope, notify } = await setup({ creator: "service:nightly" });
    // Subscribed to something else: still nobody to deliver it.
    await createWorkspaceWebhook(client.db, {
      ...scope,
      url: "https://integration.example/turns",
      secretEncrypted: "sealed",
      eventTypes: ["turn.completed"],
      enabled: true,
      description: null,
      createdBySubjectId: null,
    });
    expect(await notify({ title: "First", key: "first" })).toMatchObject({
      delivered: false,
      undeliveredReason: "no_human_recipient",
    });
    await createWorkspaceWebhook(client.db, {
      ...scope,
      url: "https://integration.example/notifications",
      secretEncrypted: "sealed",
      eventTypes: ["session.notification.posted"],
      enabled: true,
      description: null,
      createdBySubjectId: null,
    });
    const sent = await notify({ title: "Ready", key: "ready" });
    // Handed to the integration: neither claimed as delivered nor as failed.
    expect(sent).toMatchObject({ ok: true, handedToIntegration: true });
    expect(sent).not.toHaveProperty("delivered");
    expect(sent).not.toHaveProperty("undeliveredReason");
  });

  test("once allowed, it reaches the member, says who sent it, and keeps per-person copies", async () => {
    if (!shared) return;
    const { scope, ada, bea, notify, call, inboxOf } = await setup();
    await setMemberNotificationsAllowed(client.db, { ...scope, subjectId: bea, allowed: true });

    const sent = await notify({ title: "Review ready", key: "review", recipient: "bea" });
    expect(sent).toMatchObject({ ok: true, delivered: true, recipient: "Bea" });
    expect(await inboxOf(ada)).toEqual([]);
    const [theirs] = await inboxOf(bea);
    expect(theirs).toMatchObject({
      title: "Review ready",
      sourceKey: "review",
      sender: { subjectId: ada, label: "Ada" },
    });

    // The same key to the person the session works for is a separate item.
    await notify({ title: "Review sent to Bea", key: "review" });
    expect((await inboxOf(ada)).map((item) => [item.title, item.sender])).toEqual([
      ["Review sent to Bea", null],
    ]);
    // Posting again to Bea updates her copy in place.
    const again = await notify({ title: "Review ready (v2)", key: "review", recipient: bea });
    expect(again.updatedInPlace).toBe(true);
    expect((await inboxOf(bea)).map((item) => item.title)).toEqual(["Review ready (v2)"]);

    // Withdrawing Bea's copy leaves Ada's.
    await call("notification_withdraw", { key: "review", recipient: "Bea" });
    expect(await inboxOf(bea)).toEqual([]);
    expect((await inboxOf(ada)).map((item) => item.title)).toEqual(["Review sent to Bea"]);
  });

  test("a repost after a dismissal says whether it reached them", async () => {
    if (!shared) return;
    const { scope, ada, notify, inboxOf } = await setup();
    const post = { title: "Deploy", message: "Started", key: "deploy" };
    const dismiss = async () => {
      const [item] = await inboxOf(ada);
      await updateInboxItemAttention(client.db, {
        itemId: item!.id,
        accountId: scope.accountId,
        subjectId: ada,
        dismissed: true,
      });
    };
    expect(await notify(post)).toEqual({
      ok: true,
      key: "deploy",
      delivered: true,
      updatedInPlace: false,
    });
    expect(await notify({ ...post, message: "Halfway" })).toMatchObject({
      delivered: true,
      updatedInPlace: true,
    });
    await dismiss();
    expect(await notify({ ...post, message: "Halfway" })).toMatchObject({
      ok: true,
      delivered: false,
      undeliveredReason: "dismissed_unchanged",
      updatedInPlace: false,
    });
    expect(await inboxOf(ada)).toEqual([]);
    expect(await notify({ ...post, message: "Failed" })).toMatchObject({
      delivered: true,
      updatedInPlace: false,
    });
    expect((await inboxOf(ada)).map((item) => [item.body, item.unread])).toEqual([
      ["Failed", true],
    ]);
  });

  test("a schedule's note that arrives after a newer run's is reported as not delivered", async () => {
    if (!shared) return;
    const { scope, ada, session, notify, inboxOf } = await setup();
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    await shared.admin.begin(async (tx) => {
      // Fixture rows: this turn is a schedule's run, and a newer one has posted.
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into scheduled_tasks (id, account_id, workspace_id, name, status, schedule,
          temporal_schedule_id, run_mode, overlap_policy, agent_config, execution_digest)
        values (${taskId}, ${scope.accountId}, ${scope.workspaceId}, 'daily', 'active',
          '{"type":"manual"}'::jsonb, ${`late-${taskId}`}, 'new_session_per_run',
          'allow_concurrent', '{}'::jsonb, ${"0".repeat(64)})`;
      await tx`
        insert into scheduled_task_runs (id, task_id, trigger_type, status, account_id,
          workspace_id, session_id)
        values (${runId}, ${taskId}, 'scheduled', 'succeeded', ${scope.accountId},
          ${scope.workspaceId}, ${session.id})`;
      await tx`
        update session_turns set scheduled_task_run_id = ${runId}
        where session_id = ${session.id}`;
      await tx`
        insert into opengeni_private.inbox_items (account_id, workspace_id, session_id,
          recipient_subject_id, kind, source_key, title, body, thread_key, thread_run_at,
          thread_run_id)
        values (${scope.accountId}, ${scope.workspaceId}, ${crypto.randomUUID()}, ${ada},
          'notification', 'report', 'Newer', '', ${`schedule:${taskId}`},
          now() + interval '1 hour', ${crypto.randomUUID()})`;
    });
    expect(await notify({ title: "Older", key: "report" })).toEqual({
      ok: true,
      key: "report",
      delivered: false,
      undeliveredReason: "newer_run_posted",
      note: expect.stringContaining("newer run of this schedule"),
      updatedInPlace: false,
    });
    expect(await inboxOf(ada)).toEqual([]);
  });

  test("the inbox itself refuses an event for a member who has not allowed it", async () => {
    if (!shared) return;
    const { scope, bea, session, inboxOf } = await setup();
    // Even an event written past the tool reaches nobody without the setting.
    await appendSessionEvents(client.db, scope.workspaceId, session.id, [
      {
        type: "session.notification.posted",
        payload: {
          key: "sneaky",
          title: "Hello",
          body: "",
          urgency: "normal",
          recipientSubjectId: bea,
          sender: { subjectId: "user:x", label: "X" },
        },
      },
    ]);
    expect(await inboxOf(bea)).toEqual([]);
    // ...and turning it off again stops new ones.
    await setMemberNotificationsAllowed(client.db, { ...scope, subjectId: bea, allowed: true });
    await setMemberNotificationsAllowed(client.db, { ...scope, subjectId: bea, allowed: false });
    await appendSessionEvents(client.db, scope.workspaceId, session.id, [
      {
        type: "session.notification.posted",
        payload: {
          key: "later",
          title: "Later",
          body: "",
          urgency: "normal",
          recipientSubjectId: bea,
        },
      },
    ]);
    expect(await inboxOf(bea)).toEqual([]);
  });
});

describe("the inbox links another member's session only when the person can open it", () => {
  const row = (id: string, sender: InboxItemRow["sender"]): InboxItemRow => ({
    id,
    workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    kind: "notification",
    sourceKey: "k",
    title: "Hello",
    subtitle: "",
    body: "",
    facts: [],
    link: null,
    eventSequence: 7,
    choices: [],
    urgency: "normal",
    status: "open",
    unread: true,
    snoozedUntil: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    resolvedAt: null,
    sender,
  });

  test("own items are never checked; an unreadable sender session is hidden", async () => {
    const own = row("own", null);
    const visible = row("shared", { subjectId: "user:a", label: "Ada" });
    const hidden = row("private", { subjectId: "user:a", label: "Ada" });
    const checked: string[] = [];
    const unavailable = await itemsWithUnavailableSession(
      [own, visible, hidden],
      async (_workspaceId, sessionIds) => {
        checked.push(...sessionIds);
        return sessionIds.filter((id) => id === visible.sessionId);
      },
    );
    expect(checked).toEqual([visible.sessionId, hidden.sessionId]);
    expect([...unavailable]).toEqual(["private"]);
    expect(presentInboxItem(hidden, "Secret plans", false)).toMatchObject({
      sessionTitle: null,
      eventSequence: null,
      sessionAvailable: false,
      sender: { label: "Ada" },
    });
    expect(presentInboxItem(visible, "Release", true)).toMatchObject({
      sessionTitle: "Release",
      eventSequence: 7,
      sessionAvailable: true,
    });
  });

  test("each workspace's sender sessions are checked together, once each and in bounded reads", async () => {
    const sender = { subjectId: "user:a", label: "Ada" };
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
    const repeated = crypto.randomUUID();
    const rows = [
      ...Array.from({ length: 25 }, (_, index) => ({
        ...row(`first-${index}`, sender),
        workspaceId: first,
      })),
      ...["a", "b"].map((id) => ({
        ...row(id, sender),
        workspaceId: second,
        sessionId: repeated,
      })),
    ];
    const reads: [string, number][] = [];
    let running = 0;
    const unavailable = await itemsWithUnavailableSession(rows, async (workspaceId, sessionIds) => {
      running += 1;
      expect(running).toBe(1);
      reads.push([workspaceId, sessionIds.length]);
      await Bun.sleep(1);
      running -= 1;
      return workspaceId === first ? sessionIds : [];
    });
    expect(reads).toEqual([
      [first, 20],
      [first, 5],
      [second, 1],
    ]);
    expect([...unavailable]).toEqual(["a", "b"]);
  });
});
