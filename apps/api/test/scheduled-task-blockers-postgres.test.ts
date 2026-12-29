import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  appendScheduledTaskBlockerNotice,
  createSession,
  getPendingScheduledTaskBlockerNotice,
  getScheduledTask,
  getScheduledTaskBlockers,
  listScheduledTaskBlockerReviews,
  listSessionEvents,
  recordScheduledTaskAdmissionRefusal,
  reviewScheduledTaskBlockers,
  updateScheduledTask,
  withWorkspaceRls,
  type DbClient,
  type ScheduledTaskAdmissionRefusalReason,
} from "@opengeni/db";
import type { ScheduledTask } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { chatsBarredFromNotices } from "../../../packages/db/src/scheduled-task-notice-chats";
import { reconcileExhaustedScheduledTasks } from "../src/scheduled-task-lifecycle";
import {
  decideScheduledTaskBlocker,
  deliverScheduledTaskBlockerNotice,
  scheduledTaskBlockerNoticeKey,
} from "../src/scheduled-task-blockers";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase;
let client: DbClient;
let workspace: { accountId: string; workspaceId: string; subjectId: string };
const bus = new MemoryEventBus();

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("schedule-blockers-api");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Schedule blockers",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Schedule blockers",
    subjectId: crypto.randomUUID(),
  });
  workspace = access.workspaceGrants[0]!;
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const hourly: ScheduledTask["schedule"] = {
  type: "interval",
  everySeconds: 3_600,
};

/** A schedule (daily unless given) that keeps reusing one chat. */
async function scheduleInChat(
  schedule: ScheduledTask["schedule"] = {
    type: "calendar",
    hour: 7,
    minute: 0,
    timeZone: "UTC",
  },
): Promise<{ task: ScheduledTask; sessionId: string }> {
  const session = await createSession(client.db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    initialMessage: "Daily review",
    resources: [],
    tools: [],
    metadata: {},
    model: testSettings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: workspace.subjectId, label: "Owner" },
    createdByContext: {},
  });
  const created = await createScheduledTask(client.db, {
    ...workspace,
    name: "Daily review",
    status: "active",
    schedule,
    temporalScheduleId: `schedule-${crypto.randomUUID()}`,
    runMode: "reusable_session",
    overlapPolicy: "skip",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: workspace.subjectId },
  });
  const task = await updateScheduledTask(client.db, workspace.workspaceId, created.id, {
    reusableSessionId: session.id,
  });
  return { task, sessionId: session.id };
}

async function refuse(
  task: ScheduledTask,
  reason: ScheduledTaskAdmissionRefusalReason,
  retryable: boolean,
) {
  await recordScheduledTaskAdmissionRefusal(client.db, {
    workspaceId: task.workspaceId,
    taskId: task.id,
    taskAuthorityRevision: task.authorityRevision,
    taskExecutionDigest: task.executionDigest,
    triggerType: "scheduled",
    producerKey: `occurrence-${crypto.randomUUID()}`,
    scheduledAt: new Date(),
    reason,
    retryable,
  });
}

const synced: string[] = [];
async function review() {
  await reconcileExhaustedScheduledTasks({
    db: client.db,
    sync: async (task) => {
      synced.push(task.id);
    },
    bus,
  });
}

async function notices(sessionId: string) {
  const events = await listSessionEvents(client.db, workspace.workspaceId, sessionId);
  return events
    .filter(
      (event) =>
        event.type === "session.notification.posted" ||
        event.type === "session.notification.withdrawn",
    )
    .map((event) => ({ type: event.type, payload: event.payload as Record<string, unknown> }));
}

test("a run no later run can get past pauses the schedule and tells its owner once", async () => {
  const { task, sessionId } = await scheduleInChat();
  await refuse(task, "machine_target_unavailable", false);
  await review();

  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "paused",
  );
  // The same pass stops Temporal from firing it.
  expect(synced.filter((id) => id === task.id)).toHaveLength(1);
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.type).toBe("session.notification.posted");
  expect(posted[0]?.payload).toMatchObject({
    key: scheduledTaskBlockerNoticeKey(task.id),
    title: "Schedule paused itself",
    subtitle: "Daily review",
  });
  expect(String(posted[0]?.payload.body)).toContain("machine it runs on");
  const pausedOrigin = {
    kind: "platform",
    type: "schedule_paused",
    facts: { taskId: task.id, taskName: "Daily review", reason: "machine_target_unavailable" },
  };
  expect(posted[0]?.payload.origin).toEqual(pausedOrigin);
  const blocker = (await getScheduledTaskBlockers(client.db, workspace.workspaceId, [task.id])).get(
    task.id,
  );
  expect(blocker).toMatchObject({ state: "paused", reason: "machine_target_unavailable" });

  // Reviewing again neither repeats the notice nor changes anything.
  await review();
  expect(await notices(sessionId)).toHaveLength(1);

  // The owner fixes it and resumes: the notice is withdrawn and the blocker cleared.
  await updateScheduledTask(client.db, workspace.workspaceId, task.id, { status: "active" });
  await review();
  const after = await notices(sessionId);
  expect(after.map((event) => event.type)).toEqual([
    "session.notification.posted",
    "session.notification.withdrawn",
  ]);
  // The withdrawal names the origin of the notice it withdrew.
  expect(after[1]?.payload).toEqual({
    key: scheduledTaskBlockerNoticeKey(task.id),
    origin: pausedOrigin,
  });
  expect((await getScheduledTaskBlockers(client.db, workspace.workspaceId, [task.id])).size).toBe(
    0,
  );
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "active",
  );
});

test("an hourly schedule's runs refused for a reason that may clear tell the owner after a streak, once, without pausing", async () => {
  const { task, sessionId } = await scheduleInChat(hourly);
  await refuse(task, "insufficient_credits", true);
  await review();
  await refuse(task, "insufficient_credits", true);
  await review();
  expect(await notices(sessionId)).toEqual([]);

  await refuse(task, "insufficient_credits", true);
  await review();
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.payload).toMatchObject({ title: "Schedule needs attention" });
  expect(String(posted[0]?.payload.body)).toContain("out of credits");
  expect(posted[0]?.payload.origin).toEqual({
    kind: "platform",
    type: "schedule_blocked",
    facts: { taskId: task.id, taskName: "Daily review", reason: "insufficient_credits" },
  });
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "active",
  );
  expect(
    (await getScheduledTaskBlockers(client.db, workspace.workspaceId, [task.id])).get(task.id),
  ).toMatchObject({ state: "notified", reason: "insufficient_credits" });

  // The streak continues: still one notice.
  await refuse(task, "insufficient_credits", true);
  await review();
  expect(await notices(sessionId)).toHaveLength(1);
});

test("a daily schedule tells its owner on the first refused run, once, without pausing", async () => {
  const { task, sessionId } = await scheduleInChat();
  await refuse(task, "insufficient_credits", true);
  await review();
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.payload).toMatchObject({
    title: "Schedule needs attention",
  });
  expect(String(posted[0]?.payload.body)).toContain(
    "The last scheduled run was skipped because the workspace is out of credits.",
  );
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "active",
  );
  await refuse(task, "insufficient_credits", true);
  await review();
  expect(await notices(sessionId)).toHaveLength(1);
});

test("a schedule skipped because no model provider is ready stays active and its owner is told", async () => {
  const { task, sessionId } = await scheduleInChat();
  await refuse(task, "scheduled_model_unavailable", true);
  await review();
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.payload).toMatchObject({ title: "Schedule needs attention" });
  expect(String(posted[0]?.payload.body)).toContain(
    "The last scheduled run was skipped because no model provider is ready to use. Runs start again once that clears.",
  );
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "active",
  );
  // A task whose own model is gone still pauses: it needs an edit.
  await refuse(task, "scheduled_model_unavailable", false);
  await review();
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "paused",
  );
});

/** A run whose turn failed, settled as the turn's settlement records it (2074). */
async function turnFailed(task: ScheduledTask, turnFailure: Record<string, unknown>) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`
      insert into scheduled_task_runs (id, account_id, workspace_id, task_id, status, trigger_type,
        action_kind, fired_at, completed_at, error, turn_failure)
      values (${crypto.randomUUID()}, ${task.accountId}, ${task.workspaceId}, ${task.id}, 'failed',
        'scheduled', 'agent_turn', now(), now(), 'scheduled_turn_failed', ${sql.json(turnFailure as never)})`;
  });
}

test("a daily schedule already told about failures pauses once a run says no plan can run its model", async () => {
  const { task, sessionId } = await scheduleInChat();
  // A quota that resets by itself: told once, keeps running.
  await turnFailed(task, { code: "codex_usage_limit_reached" });
  await review();
  expect(await notices(sessionId)).toHaveLength(1);
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "active",
  );
  // The production case: every later run is refused the same way until a person acts.
  await turnFailed(task, {
    code: "subscription_account_refused",
    recoveryHint: "user",
    refusal: "entitlement",
    model: "gpt-5.5",
  });
  await review();
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "paused",
  );
  const posted = await notices(sessionId);
  expect(posted.at(-1)?.type).toBe("session.notification.posted");
  expect(posted.at(-1)?.payload).toMatchObject({ title: "Schedule paused itself" });
  expect(String(posted.at(-1)?.payload.body)).toContain(
    "Its model isn't in the plan of any subscription it can use. Choose another model or connect a subscription whose plan includes it, then resume the schedule.",
  );
  expect(
    (await getScheduledTaskBlockers(client.db, workspace.workspaceId, [task.id])).get(task.id),
  ).toMatchObject({ state: "paused", reason: "subscription_plan_excludes_model" });
});

test("a daily schedule whose run needs a verified card tells its owner that, without pausing", async () => {
  const { task, sessionId } = await scheduleInChat();
  await turnFailed(task, { code: "sandbox_card_required", recoveryHint: "user" });
  await review();
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.payload).toMatchObject({ title: "Schedule needs attention" });
  expect(String(posted[0]?.payload.body)).toContain(
    "because the organization needs a verified card to use sandboxes. The organization's owner can verify one on the web, under Billing in the organization settings.",
  );
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "active",
  );
});

test("a daily schedule whose tool server refused access tells its owner that, without pausing", async () => {
  const { task, sessionId } = await scheduleInChat();
  await turnFailed(task, { code: "mcp_server_access_refused", recoveryHint: "user" });
  await review();
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.payload).toMatchObject({ title: "Schedule needs attention" });
  expect(String(posted[0]?.payload.body)).toContain(
    "because a tool server it needs refused access. Check the sign-in or permissions for that server.",
  );
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "active",
  );
});

/** Runs settled one after another, written without the admission triggers. */
async function settleRuns(task: ScheduledTask, ...errors: string[]) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    for (const error of errors) {
      await sql`
        insert into scheduled_task_runs (id, account_id, workspace_id, task_id, status,
          trigger_type, action_kind, fired_at, completed_at, created_at, error)
        values (${crypto.randomUUID()}, ${task.accountId}, ${task.workspaceId}, ${task.id},
          ${error === FAILED ? "failed" : "skipped"}, 'scheduled', 'agent_turn', now(), now(),
          clock_timestamp(), ${error})`;
    }
  });
}
const FAILED = "scheduled_turn_failed";
const REPLACED = "scheduled_replaced_by_newer_run";

/**
 * How an API from before the replacement existed reviews a schedule: it sees
 * the replaced runs as ordinary skipped ones and counts them.
 */
async function reviewAsEarlierApi(task: ScheduledTask) {
  await reviewScheduledTaskBlockers(client.db, workspace.workspaceId, task.id, (facts) =>
    decideScheduledTaskBlocker({
      ...facts,
      runs: facts.runs.map((run) =>
        run.error === REPLACED ? { ...run, error: "scheduled_session_not_idle" } : run,
      ),
    }),
  );
  await deliverScheduledTaskBlockerNotice({ db: client.db, bus }, workspace.workspaceId, task.id);
}

async function reviewRow(task: ScheduledTask) {
  const [row] = await shared.admin`
    select review.state, review.reason, review.message, review.blocked_run_id, review.blocked_since,
      review.notice_session_id, review.notice_key, review.notice_pending, review.notice_payload,
      review.reviewed_run_id = (select id from scheduled_task_runs run
        where run.task_id = review.task_id order by created_at desc, id desc limit 1) as latest
    from scheduled_task_blocker_reviews review where review.task_id = ${task.id}`;
  return row;
}
const CLEAR = {
  state: "clear",
  reason: null,
  message: null,
  blocked_run_id: null,
  blocked_since: null,
  notice_session_id: null,
  notice_key: null,
  notice_pending: null,
  notice_payload: null,
  latest: true,
};

test("an earlier API doesn't tell the owner about runs that newer ones replaced", async () => {
  const { task, sessionId } = await scheduleInChat(hourly);
  // After an API rollback: two runs replaced earlier, then one real failure.
  await settleRuns(task, REPLACED, REPLACED, FAILED);
  await reviewAsEarlierApi(task);
  expect(await reviewRow(task)).toEqual(CLEAR);
  // The review row now exists: the same holds for an update of it.
  await settleRuns(task, REPLACED, FAILED, REPLACED);
  await reviewAsEarlierApi(task);
  expect(await reviewRow(task)).toEqual(CLEAR);
  expect(await notices(sessionId)).toEqual([]);
  // The third real failure among them tells the owner.
  await settleRuns(task, FAILED);
  await reviewAsEarlierApi(task);
  expect(await notices(sessionId)).toHaveLength(1);
  expect(await reviewRow(task)).toMatchObject({ state: "notified", latest: true });
  // More replaced runs leave the open notice as it is.
  await settleRuns(task, REPLACED);
  await reviewAsEarlierApi(task);
  expect(await notices(sessionId)).toHaveLength(1);
  expect(await reviewRow(task)).toMatchObject({ state: "notified", latest: true });
});

test("an earlier API still tells a daily schedule's owner of its first real failure", async () => {
  for (const schedule of [
    undefined,
    // Hourly, but this was its last run.
    { ...hourly, endAt: new Date(Date.now() + 60_000).toISOString() },
  ]) {
    const { task, sessionId } = await scheduleInChat(schedule);
    await settleRuns(task, REPLACED);
    await reviewAsEarlierApi(task);
    expect(await reviewRow(task)).toEqual(CLEAR);
    expect(await notices(sessionId)).toEqual([]);
    await settleRuns(task, FAILED);
    await reviewAsEarlierApi(task);
    expect(await notices(sessionId)).toHaveLength(1);
    expect(await reviewRow(task)).toMatchObject({ state: "notified", latest: true });
  }
});

test("replaced runs between real failures don't change when this API tells the owner", async () => {
  const { task, sessionId } = await scheduleInChat(hourly);
  await settleRuns(task, FAILED, REPLACED, FAILED, REPLACED);
  await review();
  expect(await notices(sessionId)).toEqual([]);
  await settleRuns(task, FAILED);
  await review();
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(String(posted[0]?.payload.body)).toContain("The last 3 scheduled runs");
  // A paused previous run is told at once, whatever was replaced before it.
  const paused = await scheduleInChat(hourly);
  await settleRuns(paused.task, REPLACED, "scheduled_previous_run_paused");
  await reviewAsEarlierApi(paused.task);
  expect(await notices(paused.sessionId)).toHaveLength(1);
});

test("a one-time schedule whose only run fails tells its owner before it retires", async () => {
  const { task, sessionId } = await scheduleInChat({
    type: "once",
    runAt: new Date(Date.now() - 60_000).toISOString(),
    timeZone: "UTC",
  });
  await refuse(task, "insufficient_credits", true);
  await review();

  // Reviewed first, then retired in the same pass; the notice stays.
  const posted = await notices(sessionId);
  expect(posted.map((event) => event.type)).toEqual(["session.notification.posted"]);
  expect(String(posted[0]?.payload.body)).toContain("It has no more runs scheduled.");
  expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status).toBe(
    "paused",
  );
  expect(
    (await getScheduledTaskBlockers(client.db, workspace.workspaceId, [task.id])).get(task.id),
  ).toMatchObject({ state: "paused", reason: "insufficient_credits" });
  await review();
  expect(await notices(sessionId)).toHaveLength(1);

  // Someone resumes it: the notice is withdrawn.
  await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
    status: "active",
  });
  await review();
  expect((await notices(sessionId)).map((event) => event.type)).toEqual([
    "session.notification.posted",
    "session.notification.withdrawn",
  ]);
});

test("schedules whose newest run is no blocker never keep a blocked schedule's owner from being told", async () => {
  // More schedules than one review pass takes, each with an older update and
  // a newest run the review leaves out (an event only the owner may see).
  const crowd: ScheduledTask[] = [];
  for (let index = 0; index < 33; index += 1) {
    const { task } = await scheduleInChat(hourly);
    await refuse(task, "owner_only_event", true);
    crowd.push(task);
  }
  await review();
  const { task, sessionId } = await scheduleInChat(hourly);
  for (let index = 0; index < 3; index += 1) {
    await refuse(task, "insufficient_credits", true);
    await review();
  }
  const posted = await notices(sessionId);
  expect(posted).toHaveLength(1);
  expect(posted[0]?.payload).toMatchObject({
    key: scheduledTaskBlockerNoticeKey(task.id),
    title: "Schedule needs attention",
  });
  // Once reviewed, the crowd is not listed again until a new run arrives.
  const listed = new Set(
    (await listScheduledTaskBlockerReviews(client.db, 100)).map((row) => row.id),
  );
  expect(crowd.filter((crowded) => listed.has(crowded.id))).toEqual([]);
});

test("API processes that deliver at the same moment post and withdraw a notice once", async () => {
  const { task, sessionId } = await scheduleInChat();
  await refuse(task, "insufficient_credits", true);
  const reviewOnly = () =>
    reviewScheduledTaskBlockers(
      client.db,
      workspace.workspaceId,
      task.id,
      decideScheduledTaskBlocker,
    );
  await reviewOnly();
  // Both read the pending notice before either writes it.
  const read = () =>
    getPendingScheduledTaskBlockerNotice(client.db, workspace.workspaceId, task.id);
  const [first, second] = await Promise.all([read(), read()]);
  const append = (notice: NonNullable<typeof first>) =>
    appendScheduledTaskBlockerNotice(client.db, workspace.workspaceId, task.id, notice, [
      { type: "session.notification.posted", payload: notice.payload },
    ]);
  const appended = await Promise.all([append(first!), append(second!)]);
  expect(appended.map((events) => events.length).sort()).toEqual([0, 1]);
  expect(await notices(sessionId)).toHaveLength(1);
  expect(await read()).toBeNull();

  await updateScheduledTask(client.db, workspace.workspaceId, task.id, { status: "paused" });
  await reviewOnly();
  await Promise.all(
    Array.from({ length: 4 }, () =>
      deliverScheduledTaskBlockerNotice({ db: client.db, bus }, workspace.workspaceId, task.id),
    ),
  );
  expect((await notices(sessionId)).map((event) => event.type)).toEqual([
    "session.notification.posted",
    "session.notification.withdrawn",
  ]);
});

test("a notice whose text changed before it was written is left for its own delivery", async () => {
  const { task, sessionId } = await scheduleInChat();
  const reviewOnly = () =>
    reviewScheduledTaskBlockers(
      client.db,
      workspace.workspaceId,
      task.id,
      decideScheduledTaskBlocker,
    );
  await refuse(task, "insufficient_credits", true);
  await reviewOnly();
  const stale = await getPendingScheduledTaskBlockerNotice(
    client.db,
    workspace.workspaceId,
    task.id,
  );
  await refuse(task, "machine_target_unavailable", false);
  await reviewOnly();
  expect(
    await appendScheduledTaskBlockerNotice(client.db, workspace.workspaceId, task.id, stale!, [
      { type: "session.notification.posted", payload: stale!.payload },
    ]),
  ).toEqual([]);
  await deliverScheduledTaskBlockerNotice({ db: client.db, bus }, workspace.workspaceId, task.id);
  expect((await notices(sessionId)).map((event) => event.payload.title)).toEqual([
    "Schedule paused itself",
  ]);
});

/** A chat that is Only me for `owner`. */
async function onlyMeChat(owner: string): Promise<string> {
  const { sessionId } = await scheduleInChat();
  await makeOnlyMe(sessionId, owner);
  return sessionId;
}
async function makeOnlyMe(sessionId: string, owner: string) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility = 'user_private', owner_subject_id = ${owner},
        owner_organization_membership_id = gen_random_uuid()
      where id = ${sessionId}`;
  });
}

/** An automation that starts a new chat for each run, after one run in `sessionId`. */
async function scheduleAfterRunIn(sessionId: string, onlyMe: boolean): Promise<ScheduledTask> {
  const created = await createScheduledTask(client.db, {
    ...workspace,
    name: "Salary review",
    status: "active",
    schedule: { type: "calendar", hour: 7, minute: 0, timeZone: "UTC" },
    temporalScheduleId: `schedule-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "skip",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: workspace.subjectId },
    ...(onlyMe ? { visibility: "user_private" as const } : {}),
  });
  // A finished run, recorded directly rather than through run admission.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into scheduled_task_runs
        (task_id, trigger_type, status, account_id, workspace_id, session_id, fired_at, created_at)
      values (${created.id}, 'scheduled', 'succeeded', ${workspace.accountId},
        ${workspace.workspaceId}, ${sessionId}, now(), now() - interval '1 hour')`;
  });
  return created;
}

async function ownerInbox(taskId: string) {
  return await shared.admin<
    { recipient_subject_id: string; title: string; subtitle: string; status: string }[]
  >`select recipient_subject_id, title, subtitle, status from opengeni_private.inbox_items
    where source_key like ${`scheduled-task-blocker:${taskId}:%`}`;
}

test("a notice names an Only me automation only where its owner alone reads it", async () => {
  const { sessionId: sharedChat } = await scheduleInChat();
  const ownChat = await onlyMeChat(workspace.subjectId);
  const colleagueChat = await onlyMeChat(crypto.randomUUID());
  const cases = [
    { chat: sharedChat, onlyMe: false, inChat: true },
    { chat: sharedChat, onlyMe: true, inChat: false },
    { chat: ownChat, onlyMe: true, inChat: true },
    { chat: colleagueChat, onlyMe: true, inChat: false },
  ];
  for (const { chat, onlyMe, inChat } of cases) {
    const task = await scheduleAfterRunIn(chat, onlyMe);
    const before = (await notices(chat)).length;
    await refuse(task, "scheduled_model_unavailable", false);
    await review();
    const posted = (await notices(chat)).slice(before);
    expect(posted.map((event) => event.payload.subtitle)).toEqual(inChat ? ["Salary review"] : []);
    // Otherwise its owner, and nobody else, is told in the inbox.
    expect(await ownerInbox(task.id)).toEqual(
      inChat
        ? []
        : [
            {
              recipient_subject_id: workspace.subjectId,
              title: "Automation paused itself",
              subtitle: "Salary review",
              status: "open",
            },
          ],
    );
    expect(
      (await getScheduledTaskBlockers(client.db, workspace.workspaceId, [task.id])).get(task.id)
        ?.state,
    ).toBe("paused");
  }
});

test("an automation hidden with its Only me chat is named only in that chat", async () => {
  const { task, sessionId } = await scheduleInChat();
  const { sessionId: earlier } = await scheduleInChat();
  await makeOnlyMe(sessionId, workspace.subjectId);
  await refuse(task, "machine_target_unavailable", false);
  // The refused run itself belongs to an earlier, shared chat.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_task_runs set session_id = ${earlier} where task_id = ${task.id}`;
  });
  await review();
  expect(await notices(earlier)).toEqual([]);
  expect((await notices(sessionId)).map((event) => event.payload.title)).toEqual([
    "Schedule paused itself",
  ]);
  expect(await ownerInbox(task.id)).toEqual([]);
});

test("an automation shared by itself is named only to the person whose Only me chat it runs in", async () => {
  const colleague = crypto.randomUUID();
  const { task, sessionId } = await scheduleInChat();
  await makeOnlyMe(sessionId, colleague);
  await refuse(task, "scheduled_model_unavailable", false);
  await review();
  // Its owner can't see it any more, so the chat's person is the one to tell.
  expect((await notices(sessionId)).map((event) => event.payload.title)).toEqual([
    "Schedule paused itself",
  ]);
  expect(await ownerInbox(task.id)).toEqual([]);
});

test("an automation whose own chat can't be read counts as Only me", async () => {
  const { sessionId: sharedChat } = await scheduleInChat();
  const ownChat = await onlyMeChat(workspace.subjectId);
  const barred = (chatId: string | null) =>
    withWorkspaceRls(client.db, workspace.workspaceId, (db) =>
      chatsBarredFromNotices(
        db,
        workspace.workspaceId,
        { visibility: "workspace_shared", ownerSubjectId: workspace.subjectId, chatId },
        [sharedChat, ownChat],
      ),
    );
  // A deleted chat was possibly Only me, and nobody is left to be its reader.
  expect(await barred(crypto.randomUUID())).toEqual([sharedChat, ownChat]);
  expect(await barred(sharedChat)).toEqual([]);
  expect(await barred(null)).toEqual([]);
});

const POSTED = "session.notification.posted";
const WITHDRAWN = "session.notification.withdrawn";
async function noticeTypes(sessionId: string) {
  return (await notices(sessionId)).map((event) => event.type);
}
async function deliver(taskId: string) {
  await deliverScheduledTaskBlockerNotice({ db: client.db, bus }, workspace.workspaceId, taskId);
}

test("a notice in a shared chat goes as soon as the automation is Only me", async () => {
  // It keeps failing, or it already paused: no later run has to withdraw it.
  for (const [reason, retryable, title] of [
    ["insufficient_credits", true, "Automation needs attention"],
    ["scheduled_model_unavailable", false, "Automation paused itself"],
  ] as const) {
    const { sessionId } = await scheduleInChat();
    const task = await scheduleAfterRunIn(sessionId, false);
    await refuse(task, reason, retryable);
    await review();
    expect(await noticeTypes(sessionId)).toEqual([POSTED]);
    expect(await ownerInbox(task.id)).toEqual([]);
    await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
      visibility: "user_private",
    });
    await review();
    expect(await noticeTypes(sessionId)).toEqual([POSTED, WITHDRAWN]);
    expect(await ownerInbox(task.id)).toMatchObject([
      { recipient_subject_id: workspace.subjectId, status: "open", title },
    ]);
  }
});

test("a notice decided while the automation was shared isn't posted once it is Only me", async () => {
  const { sessionId } = await scheduleInChat();
  const task = await scheduleAfterRunIn(sessionId, false);
  await refuse(task, "scheduled_model_unavailable", false);
  await reviewScheduledTaskBlockers(
    client.db,
    workspace.workspaceId,
    task.id,
    decideScheduledTaskBlocker,
  );
  // As an API of the previous release stores it: only the automation changes.
  await shared.admin`update scheduled_tasks set visibility = 'user_private' where id = ${task.id}`;
  await deliver(task.id);
  expect(await noticeTypes(sessionId)).toEqual([WITHDRAWN]);
  expect(await ownerInbox(task.id)).toMatchObject([
    { title: "Automation paused itself", status: "open" },
  ]);
});

test("a later review withdraws a notice its chat may no longer carry", async () => {
  const { sessionId } = await scheduleInChat();
  const task = await scheduleAfterRunIn(sessionId, false);
  await refuse(task, "insufficient_credits", true);
  await review();
  await shared.admin`update scheduled_tasks set visibility = 'user_private' where id = ${task.id}`;
  await refuse(task, "insufficient_credits", true);
  await review();
  expect(await noticeTypes(sessionId)).toEqual([POSTED, WITHDRAWN]);
  expect(await ownerInbox(task.id)).toMatchObject([
    { title: "Automation needs attention", status: "open" },
  ]);
});

test("an automation that left its Only me chat tells its owner when it pauses", async () => {
  const ownChat = await onlyMeChat(workspace.subjectId);
  const task = await scheduleAfterRunIn(ownChat, true);
  await refuse(task, "insufficient_credits", true);
  await review();
  expect(await noticeTypes(ownChat)).toEqual([POSTED]);
  // Moved to a shared chat; by the next review no recent run used the old one.
  const { sessionId: sharedChat } = await scheduleInChat();
  const moved = await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
    runMode: "reusable_session",
    reusableSessionId: sharedChat,
  });
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_task_runs set session_id = null where task_id = ${task.id}`;
  });
  await refuse(moved, "scheduled_model_unavailable", false);
  await review();
  expect(await noticeTypes(sharedChat)).toEqual([]);
  expect(await noticeTypes(ownChat)).toEqual([POSTED, WITHDRAWN]);
  expect(await ownerInbox(task.id)).toMatchObject([
    {
      recipient_subject_id: workspace.subjectId,
      status: "open",
      title: "Automation paused itself",
    },
  ]);
});

test("moving the automation into an Only me chat withdraws its notice in a shared chat", async () => {
  const { sessionId } = await scheduleInChat();
  const task = await scheduleAfterRunIn(sessionId, false);
  await refuse(task, "scheduled_model_unavailable", false);
  await review();
  expect(await noticeTypes(sessionId)).toEqual([POSTED]);
  // It paused itself, so no later run or review would withdraw it.
  await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
    runMode: "reusable_session",
    reusableSessionId: await onlyMeChat(workspace.subjectId),
  });
  await review();
  expect(await noticeTypes(sessionId)).toEqual([POSTED, WITHDRAWN]);
});

test("a notice in a shared chat goes before a new one is posted in another chat", async () => {
  const moves: Record<string, (task: ScheduledTask) => Promise<string>> = {
    "moved to a shared chat that then became Only me": async (task) => {
      const { sessionId } = await scheduleInChat();
      await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
        runMode: "reusable_session",
        reusableSessionId: sessionId,
      });
      await makeOnlyMe(sessionId, workspace.subjectId);
      return sessionId;
    },
    "saved as Only me in the owner's chat, its withdrawal not delivered yet": async (task) => {
      const sessionId = await onlyMeChat(workspace.subjectId);
      await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
        runMode: "reusable_session",
        reusableSessionId: sessionId,
        visibility: "user_private",
      });
      return sessionId;
    },
    // The first chat may carry a notice again, but this one is on its way out.
    "saved as Only me and then shared again in another chat": async (task) => {
      const { sessionId } = await scheduleInChat();
      await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
        visibility: "user_private",
      });
      await updateScheduledTask(client.db, workspace.workspaceId, task.id, {
        runMode: "reusable_session",
        reusableSessionId: sessionId,
        visibility: "workspace_shared",
      });
      return sessionId;
    },
    // Its save leaves the notice alone.
    "saved so by an API of the previous release": async (task) => {
      const sessionId = await onlyMeChat(workspace.subjectId);
      await shared.admin`update scheduled_tasks set run_mode = 'reusable_session',
          reusable_session_id = ${sessionId}, visibility = 'user_private' where id = ${task.id}`;
      return sessionId;
    },
  };
  for (const [name, move] of Object.entries(moves)) {
    const { sessionId: sharedChat } = await scheduleInChat();
    const task = await scheduleAfterRunIn(sharedChat, false);
    await refuse(task, "insufficient_credits", true);
    await review();
    expect([name, await noticeTypes(sharedChat)]).toEqual([name, [POSTED]]);
    const newChat = await move(task);
    const moved = (await getScheduledTask(client.db, workspace.workspaceId, task.id))!;
    await refuse(moved, "scheduled_model_unavailable", false);
    await review();
    expect([name, await noticeTypes(sharedChat)]).toEqual([name, [POSTED, WITHDRAWN]]);
    // The next pass reviews the run.
    await review();
    expect([name, await noticeTypes(sharedChat)]).toEqual([name, [POSTED, WITHDRAWN]]);
    expect([name, await notices(newChat)]).toMatchObject([
      name,
      [{ type: POSTED, payload: { title: "Schedule paused itself" } }],
    ]);
    expect(await getScheduledTask(client.db, workspace.workspaceId, task.id)).toMatchObject({
      status: "paused",
    });
    expect((await ownerInbox(task.id)).filter((item) => item.status === "open")).toEqual([]);
  }
});
