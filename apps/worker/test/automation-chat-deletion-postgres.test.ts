import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Model } from "@openai/agents";
import { CreateScheduledTaskRequest, type AccessGrant } from "@opengeni/contracts";
import { createValidatedScheduledTask } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  createWorkspace,
  deleteSessionTreeIfQuiescent,
  deleteWorkspaceIfQuiescent,
  getOrganizationPrivateSessionSettings,
  listScheduledTaskRuns,
  listScheduledTasks,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
  updateScheduledTask,
  withSessionRlsActorContext,
} from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, assistantMessage } from "@opengeni/testing/scripted-model";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { createActivityTestHarness } from "../src/activities";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

// Deleting a chat an automation worked in. The run, its update and its turn
// come from the real scheduled dispatch and worker turn: rows inserted by hand
// miss the update and the turn, and those are what used to refuse the delete.
// Real PostgreSQL in the production RLS posture; an offline ScriptedModel.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
const bus = new MemoryEventBus();

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("automation-chat-deletion");
  if (!acquired) throw new Error("Native PostgreSQL required for automation chat deletion tests");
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

async function fixture(
  runMode: "new_session_per_run" | "reusable_session" = "new_session_per_run",
) {
  const subjectId = `user:automation-chat-deletion:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "automation-chat-deletion",
    accountExternalId: crypto.randomUUID(),
    accountName: "Automation chat deletion",
    workspaceExternalSource: "automation-chat-deletion",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Automation chat deletion",
    subjectId,
  });
  const grant: AccessGrant = access.workspaceGrants[0]!;
  // A scheduled run acts as its owner, who needs current organization membership.
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id, role)
    values (${grant.accountId}, ${subjectId}, 'active', ${personal!.id}, 'owner')`;
  return await automation(grant, runMode);
}

async function automation(
  grant: AccessGrant,
  runMode: "new_session_per_run" | "reusable_session" | "existing_session",
  targetSessionId?: string,
) {
  const task = await createValidatedScheduledTask({
    settings: settings(),
    db: app.db,
    objectStorage: null,
    grant,
    payload: CreateScheduledTaskRequest.parse({
      name: "Check the deploys",
      schedule: { type: "manual" },
      agentConfig: { prompt: "Check the deploys", resources: [], tools: [], metadata: {} },
      runMode,
      ...(targetSessionId ? { targetSessionId } : {}),
      overlapPolicy: runMode === "new_session_per_run" ? "allow_concurrent" : "buffer_one",
    }),
  });
  return { grant, workspaceId: grant.workspaceId!, taskId: task.id };
}
type Ctx = Awaited<ReturnType<typeof fixture>>;

/** The automation runs: its run, chat and update exist, and nothing has worked yet. */
async function fire(ctx: Ctx) {
  const known = new Set((await runs(ctx)).map((run) => run.id));
  await createScheduledTaskActivities(
    async () =>
      ({
        settings: settings(),
        db: app.db,
        bus,
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: ctx.workspaceId,
    taskId: ctx.taskId,
    triggerType: "scheduled",
    producerKey: `automation-chat-deletion:${crypto.randomUUID()}`,
  });
  const run = (await runs(ctx)).find((candidate) => !known.has(candidate.id))!;
  expect(run).toMatchObject({ status: "dispatched", error: null });
  return { runId: run.id, sessionId: run.sessionId! };
}

async function runs(ctx: Ctx) {
  return await listScheduledTaskRuns(app.db, ctx.workspaceId, ctx.taskId);
}

function offlineRuntime(model: Model): OpenGeniRuntime {
  return {
    ...createProductionAgentRuntime({ model }),
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model,
      configured: {
        id: "scripted-model",
        label: "Offline",
        providerId: "test-chat",
        providerLabel: "Offline",
        api: "chat",
        contextWindowTokens: 250_000,
        effectiveContextWindowTokens: 250_000,
        autoCompactTokenLimit: 225_000,
        reasoningEffort: false,
        hostedWebSearch: false,
      },
    }),
  };
}

/** The worker takes the chat's next turn and answers, or the model fails for good. */
async function work(ctx: Ctx, sessionId: string, failure?: Error) {
  return await createActivityTestHarness({
    settings: settings(),
    db: app.db,
    bus,
    runtime: offlineRuntime(
      new ScriptedModel([
        failure
          ? { error: failure }
          : { id: `answer-${crypto.randomUUID()}`, output: [assistantMessage("All good.")] },
      ]),
    ),
  }).runAgentTurn({
    accountId: ctx.grant.accountId,
    workspaceId: ctx.workspaceId,
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
}

async function remove(ctx: Ctx, sessionId: string) {
  return await deleteSessionTreeIfQuiescent(app.db, {
    workspaceId: ctx.workspaceId,
    subjectId: ctx.grant.subjectId,
    sessionId,
  });
}

async function runRow(runId: string) {
  const [row] = await shared.admin`select * from scheduled_task_runs where id = ${runId}`;
  return row;
}

async function evidence(runId: string) {
  const [row] = await shared.admin<Array<{ updates: number; turns: number }>>`
    select (select count(*)::int from session_system_updates
        where scheduled_task_run_id = ${runId}) as updates,
      (select count(*)::int from session_turns
        where scheduled_task_run_id = ${runId}) as turns`;
  return row!;
}

async function refusal(statement: PromiseLike<unknown>) {
  try {
    await statement;
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  return undefined;
}

test("a chat whose automation run has finished deletes, and the run stays as it was", async () => {
  const ctx = await fixture();
  const { runId, sessionId } = await fire(ctx);
  expect((await work(ctx, sessionId)).status).toBe("idle");
  const before = await runRow(runId);
  expect(before).toMatchObject({ status: "succeeded", session_id: sessionId });
  expect(await evidence(runId)).toEqual({ updates: 1, turns: 1 });

  expect(await remove(ctx, sessionId)).toEqual({ status: "deleted", deletedSessionCount: 1 });
  expect(await runRow(runId)).toEqual({
    ...before,
    session_id: null,
    deleted_session_id: sessionId,
  });
  expect(await evidence(runId)).toEqual({ updates: 0, turns: 0 });
  expect(await runs(ctx)).toMatchObject([
    { id: runId, status: "succeeded", sessionId: null, sessionDeleted: true },
  ]);
});

test("deleting one chat leaves the automation's other runs and chats alone", async () => {
  const ctx = await fixture();
  const first = await fire(ctx);
  const second = await fire(ctx);
  await work(ctx, first.sessionId);
  await work(ctx, second.sessionId);
  const kept = await runRow(second.runId);
  expect((await remove(ctx, first.sessionId)).status).toBe("deleted");
  expect(await runRow(second.runId)).toEqual(kept);
  expect(await evidence(second.runId)).toEqual({ updates: 1, turns: 1 });
  const remaining = await runs(ctx);
  expect(remaining.find((run) => run.id === second.runId)?.sessionDeleted).toBeUndefined();
  // The automation still runs afterwards.
  expect((await fire(ctx)).sessionId).toBeString();
});

test("a chat several runs shared deletes, and the next run gets a new chat", async () => {
  const ctx = await fixture("reusable_session");
  const first = await fire(ctx);
  await work(ctx, first.sessionId);
  const second = await fire(ctx);
  expect(second.sessionId).toBe(first.sessionId);
  // One finished run doesn't free a chat another run is still open in.
  expect((await remove(ctx, first.sessionId)).status).not.toBe("deleted");
  await work(ctx, first.sessionId);
  expect((await remove(ctx, first.sessionId)).status).toBe("deleted");
  for (const { runId } of [first, second])
    expect(await runRow(runId)).toMatchObject({ status: "succeeded", session_id: null });
  const third = await fire(ctx);
  expect(third.sessionId).not.toBe(first.sessionId);
  expect((await work(ctx, third.sessionId)).status).toBe("idle");
});

test("an update or a turn of a run isn't deleted on its own", async () => {
  const ctx = await fixture();
  const { runId, sessionId } = await fire(ctx);
  await work(ctx, sessionId);
  for (const table of ["session_system_updates", "session_turns"]) {
    const attempt = shared.admin.begin(async (sql) => {
      // As this version's processes identify themselves; another guard refuses the rest.
      await sql`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
      await sql`delete from ${sql(table)} where scheduled_task_run_id = ${runId}`;
    });
    expect(await refusal(attempt)).toMatchObject({
      code: "42501",
      message: "scheduled occurrence evidence cannot be deleted",
    });
  }
  expect(await evidence(runId)).toEqual({ updates: 1, turns: 1 });
});

test("a chat whose automation run is still open isn't deleted, and says so", async () => {
  const ctx = await fixture();
  const { runId, sessionId } = await fire(ctx);
  // The new chat is queued for its run; an idle chat can be waiting for one too.
  expect(await remove(ctx, sessionId)).toEqual({ status: "active_sessions" });
  await shared.admin`update sessions set status = 'idle' where id = ${sessionId}`;
  expect(await remove(ctx, sessionId)).toEqual({ status: "unfinished_automation_run" });
  // The database refuses it too, whoever asks.
  expect(await refusal(shared.admin`delete from sessions where id = ${sessionId}`)).toMatchObject({
    code: "42501",
  });
  expect(await runRow(runId)).toMatchObject({ status: "dispatched", session_id: sessionId });
  expect((await evidence(runId)).updates).toBe(1);
});

test("a deletion while the run is finishing is refused, or finds it finished", async () => {
  const ctx = await fixture();
  const { runId, sessionId } = await fire(ctx);
  const seen = new Set<string>();
  const turn = { working: true };
  const finishing = work(ctx, sessionId).finally(() => {
    turn.working = false;
  });
  let deleted = false;
  while (turn.working && !deleted) {
    const { status } = await remove(ctx, sessionId);
    seen.add(status);
    deleted = status === "deleted";
  }
  await finishing;
  if (!deleted) expect((await remove(ctx, sessionId)).status).toBe("deleted");
  // Never the misleading "something else depends on it".
  expect([...seen].filter((status) => status === "externally_referenced")).toEqual([]);
  expect(await runRow(runId)).toMatchObject({ status: "succeeded", session_id: null });
});

test("a workspace with finished and open automation runs deletes as a whole", async () => {
  const ctx = await fixture();
  const finished = await fire(ctx);
  await work(ctx, finished.sessionId);
  const open = await fire(ctx);
  await shared.admin`update sessions set status = 'idle' where id = ${open.sessionId}`;
  // Deleting a workspace requires another one in the same organization.
  await createWorkspace(app.db, { accountId: ctx.grant.accountId, name: "Surviving workspace" });
  expect(
    await deleteWorkspaceIfQuiescent(app.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.workspaceId,
    }),
  ).toMatchObject({ status: "deleted" });
  expect(await runRow(finished.runId)).toBeUndefined();
  expect(await runRow(open.runId)).toBeUndefined();
});

test("a chat whose run failed or was skipped deletes too, and the run keeps why", async () => {
  const ctx = await fixture();
  const failed = await fire(ctx);
  await work(ctx, failed.sessionId, Object.assign(new Error("Bad request"), { status: 400 }));
  expect(await runRow(failed.runId)).toMatchObject({ status: "failed" });
  // Paused before anything claimed the run: its update stays, and no turn exists.
  const skipped = await fire(ctx);
  await updateScheduledTask(app.db, ctx.workspaceId, ctx.taskId, { status: "paused" });
  expect(await runRow(skipped.runId)).toMatchObject({
    status: "skipped",
    error: "scheduled_task_paused_before_claim",
  });
  for (const { runId, sessionId } of [failed, skipped]) {
    expect((await evidence(runId)).updates).toBe(1);
    const before = await runRow(runId);
    await shared.admin`update sessions set status = 'idle' where id = ${sessionId}`;
    expect((await remove(ctx, sessionId)).status).toBe("deleted");
    expect(await runRow(runId)).toEqual({
      ...before,
      session_id: null,
      deleted_session_id: sessionId,
    });
  }
  // Each says its chat was deleted, whatever its status or error.
  expect((await runs(ctx)).map((run) => run.sessionDeleted)).toEqual([true, true]);
});

test("a run that never had a chat doesn't say its chat was deleted", async () => {
  const ctx = await fixture();
  const { runId, sessionId } = await fire(ctx);
  await work(ctx, sessionId);
  const other = crypto.randomUUID();
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`insert into scheduled_task_runs
        (id, account_id, workspace_id, task_id, status, trigger_type, action_kind)
      select ${other}, account_id, workspace_id, task_id, 'succeeded', trigger_type, action_kind
      from scheduled_task_runs where id = ${runId}`;
  });
  const run = (await runs(ctx)).find((candidate) => candidate.id === other);
  expect(run).toMatchObject({ status: "succeeded", sessionId: null });
  expect(run?.sessionDeleted).toBeUndefined();
});

test("deleting a chat takes only the receipt that bound runs to that chat", async () => {
  const ctx = await fixture("reusable_session");
  const first = await fire(ctx);
  await work(ctx, first.sessionId);
  // Another automation in the workspace, with a chat of its own.
  const other = await automation(ctx.grant, "reusable_session");
  const kept = await fire(other);
  await work(other, kept.sessionId);
  const receipts = async () =>
    (
      await shared.admin<Array<{ session_id: string }>>`
        select session_id from scheduled_task_reusable_connection_materializations
        where workspace_id = ${ctx.workspaceId}`
    )
      .map((row) => row.session_id)
      .sort();
  expect(await receipts()).toEqual([first.sessionId, kept.sessionId].sort());
  expect((await remove(ctx, first.sessionId)).status).toBe("deleted");
  expect(await receipts()).toEqual([kept.sessionId]);
});

test("another trigger can't delete a run's evidence as if its chat were deleted", async () => {
  const ctx = await fixture();
  const finished = await fire(ctx);
  await work(ctx, finished.sessionId);
  const open = await fire(ctx);
  // As deep as a foreign key's delete, by an owner without row security.
  // The fence itself is owned by the role bound by row security, or by one exempt from it.
  const nested = async (
    run: { runId: string; sessionId: string },
    chat: "kept" | "gone",
    fenceOwner: "bound" | "exempt",
    by: "trigger" | "statement" = "trigger",
  ) =>
    await refusal(
      shared.admin.begin(async (sql) => {
        if (fenceOwner === "exempt") {
          await sql`alter function fence_scheduled_occurrence_evidence_delete() owner to current_user`;
          await sql`alter table session_system_updates owner to current_user`;
        }
        await sql`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
        await sql.unsafe("create temporary table nested_delete (run_id uuid) on commit drop");
        await sql.unsafe(`create function pg_temp.nested_delete() returns trigger language plpgsql
          as $$ begin
            delete from session_system_updates where scheduled_task_run_id = new.run_id;
            return null;
          end $$`);
        await sql.unsafe(`create trigger nested_delete after insert on nested_delete
          for each row execute function pg_temp.nested_delete()`);
        if (chat === "gone") {
          await sql`set local session_replication_role = replica`;
          await sql`delete from sessions where id = ${run.sessionId}`;
          await sql`set local session_replication_role = origin`;
        }
        if (by === "trigger") await sql`insert into nested_delete values (${run.runId})`;
        else
          await sql`delete from session_system_updates where scheduled_task_run_id = ${run.runId}`;
      }),
    );
  const refused = { code: "42501", message: "scheduled occurrence evidence cannot be deleted" };
  for (const fenceOwner of ["bound", "exempt"] as const) {
    expect(await nested(finished, "kept", fenceOwner)).toMatchObject(refused);
    expect(await nested(open, "gone", fenceOwner)).toMatchObject(refused);
    expect(await nested(finished, "gone", fenceOwner, "statement")).toMatchObject(refused);
  }
  expect((await evidence(finished.runId)).updates).toBe(1);
  expect((await evidence(open.runId)).updates).toBe(1);
});

test("an owner bound by row security can't hide the chat to delete a run's evidence", async () => {
  const ctx = await fixture();
  const open = await fire(ctx);
  const attempt = shared.admin.begin(async (sql) => {
    await sql`select 1 from workspace_inference_controls
      where workspace_id = ${ctx.workspaceId} for update`;
    await sql.unsafe(`set local role "${shared.ownerRole}"`);
    await sql`select set_config('opengeni.session_variable_set_attachments_v1', '1', true),
      set_config('opengeni.account_id', ${ctx.grant.accountId}, true),
      set_config('opengeni.workspace_id', ${ctx.workspaceId}, true)`;
    await sql.unsafe("create temporary table nested_delete (run_id uuid) on commit drop");
    await sql.unsafe(`create function pg_temp.nested_delete() returns trigger language plpgsql
      as $$ begin
        delete from session_system_updates where scheduled_task_run_id = new.run_id;
        if not found then raise exception 'the update was not found'; end if;
        return null;
      end $$`);
    await sql.unsafe(`create trigger nested_delete after insert on nested_delete
      for each row execute function pg_temp.nested_delete()`);
    // Runs before the fence, and leaves it a scope where the chat can't be seen.
    await sql.unsafe(`create function pg_temp.hide_chat() returns trigger language plpgsql
      as $$ begin
        perform set_config('opengeni.account_id', gen_random_uuid()::text, true);
        return old;
      end $$`);
    await sql.unsafe(`create trigger a_hide_chat before delete on session_system_updates
      for each row execute function pg_temp.hide_chat()`);
    await sql`insert into nested_delete values (${open.runId})`;
  });
  expect(await refusal(attempt)).toMatchObject({
    code: "42501",
    message: "scheduled occurrence evidence cannot be deleted",
  });
  expect((await evidence(open.runId)).updates).toBe(1);
});

/** The automation's runs as one member of the workspace sees them. */
async function runsAs(ctx: Ctx, subjectId: string) {
  const seen = await withSessionRlsActorContext({ subjectId }, async () => await runs(ctx));
  return seen.map((run) => run.id).sort();
}

/** Another member of the workspace and organization. */
async function colleague(ctx: Ctx) {
  const subjectId = `user:automation-chat-deletion:${crypto.randomUUID()}`;
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name)
    values (${ctx.grant.accountId}, 'Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id)
    values (${ctx.grant.accountId}, ${subjectId}, 'active', ${personal!.id})`;
  await shared.admin`insert into workspace_memberships
    (account_id, workspace_id, subject_id, role)
    values (${ctx.grant.accountId}, ${ctx.workspaceId}, ${subjectId}, 'member')`;
  return subjectId;
}

async function makeOnlyMe(ctx: Ctx, sessionId: string) {
  const actorSubjectId = ctx.grant.subjectId;
  const setting = await getOrganizationPrivateSessionSettings(app.db, {
    organizationId: ctx.grant.accountId,
    actorSubjectId,
  });
  if (!setting.enabled)
    await updateOrganizationPrivateSessionSettings(app.db, {
      organizationId: ctx.grant.accountId,
      actorSubjectId,
      enabled: true,
      expectedVersion: setting.version,
      operationId: crypto.randomUUID(),
    });
  const [session] = await shared.admin<Array<{ authority_epoch: number }>>`
    select authority_epoch from sessions where id = ${sessionId}`;
  await transitionSessionVisibility(app.db, {
    workspaceId: ctx.workspaceId,
    sessionId,
    actorSubjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: session!.authority_epoch,
    operationKey: crypto.randomUUID(),
  });
}

test("a run of a chat made Only me stays hidden from others when the chat is deleted", async () => {
  const { grant } = await fixture();
  // An automation that continues its owner's own chat, which was shared at first.
  const chat = async () =>
    await createSession(app.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      visibility: "workspace_shared",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      subjectId: grant.subjectId,
      initialMessage: "",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const madePrivate = await automation(grant, "existing_session", (await chat()).id);
  const stillShared = await automation(grant, "existing_session", (await chat()).id);
  const other = await colleague(madePrivate);
  const hidden = await fire(madePrivate);
  await work(madePrivate, hidden.sessionId);
  const open = await fire(stillShared);
  await work(stillShared, open.sessionId);
  expect(await runsAs(madePrivate, other)).toEqual([hidden.runId]);
  expect(await runsAs(stillShared, other)).toEqual([open.runId]);

  await makeOnlyMe(madePrivate, hidden.sessionId);
  expect(await runsAs(madePrivate, other)).toEqual([]);
  for (const { sessionId } of [hidden, open])
    expect((await remove(madePrivate, sessionId)).status).toBe("deleted");
  // The colleague sees what they saw before; the owner and the system see both.
  expect(await runsAs(madePrivate, other)).toEqual([]);
  expect(await runsAs(stillShared, other)).toEqual([open.runId]);
  for (const ctx of [madePrivate, stillShared]) {
    expect(await runsAs(ctx, grant.subjectId)).toHaveLength(1);
    expect(await runs(ctx)).toHaveLength(1);
  }

  // Without the chat's deletion record nobody can tell whose it was: only the system sees the run.
  await shared.admin`delete from deleted_sessions where session_id = ${open.sessionId}`;
  expect(await runsAs(stillShared, other)).toEqual([]);
  expect(await runsAs(stillShared, grant.subjectId)).toEqual([]);
  expect(await runs(stillShared)).toHaveLength(1);
});

test("only the deletion of its chat sets which chat a run lost", async () => {
  const ctx = await fixture();
  const { runId, sessionId } = await fire(ctx);
  await work(ctx, sessionId);
  const set = (value: string | null) =>
    refusal(
      shared.admin`update scheduled_task_runs set deleted_session_id = ${value} where id = ${runId}`,
    );
  expect(await set(sessionId)).toMatchObject({ code: "42501" });
  expect((await remove(ctx, sessionId)).status).toBe("deleted");
  expect(await set(null)).toMatchObject({ code: "42501" });
  expect(await set(crypto.randomUUID())).toMatchObject({ code: "42501" });
  expect(await runRow(runId)).toMatchObject({ deleted_session_id: sessionId });
});

/** An automation as another member or, with null, a service would have made it. */
async function setOwner(ctx: Ctx, ownerSubjectId: string | null) {
  await shared.admin.begin(async (tx) => {
    // An owner never changes afterwards; this skips the trigger that says so.
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_tasks set owner_subject_id = ${ownerSubjectId}
      where id = ${ctx.taskId}`;
  });
}

/** The automations a person's list shows, by the API's own viewer filter. */
async function tasksAs(ctx: Ctx, subjectId: string) {
  const tasks = await withSessionRlsActorContext(
    { subjectId, initiatingHumanSubjectId: null },
    async () => await listScheduledTasks(app.db, ctx.workspaceId, 100, 0, undefined, subjectId),
  );
  return tasks.map((task) => task.id).sort();
}

test("the automation of a deleted Only me chat stays hidden from colleagues", async () => {
  const { grant } = await fixture();
  const chat = async (parentSessionId?: string) =>
    await createSession(app.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      visibility: "workspace_shared",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      subjectId: grant.subjectId,
      initialMessage: "",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      ...(parentSessionId ? { parentSessionId } : {}),
    });
  const secret = await chat();
  const child = await chat(secret.id);
  const open = await chat();
  const own = await automation(grant, "existing_session", secret.id);
  const inChild = await automation(grant, "existing_session", child.id);
  const others = await automation(grant, "existing_session", secret.id);
  const ownerless = await automation(grant, "existing_session", secret.id);
  const stillOpen = await automation(grant, "existing_session", open.id);
  const member = await colleague(own);
  const third = await colleague(own);
  // Another member's automation, and one a service made, in the then shared chat.
  await setOwner(others, member);
  await setOwner(ownerless, null);
  const hidden = [own, inChild, others, ownerless].map((ctx) => ctx.taskId);
  const visible = async (subjectId: string) =>
    (await tasksAs(own, subjectId)).filter((id) => [...hidden, stillOpen.taskId].includes(id));
  expect(await visible(third)).toEqual([...hidden, stillOpen.taskId].sort());

  for (const session of [secret, child]) await makeOnlyMe(own, session.id);
  expect(await visible(third)).toEqual([stillOpen.taskId]);
  expect(await visible(member)).toEqual([stillOpen.taskId]);

  // The shared chat goes first: its record says nothing about the other's.
  for (const session of [open, secret])
    expect((await remove(own, session.id)).status).toBe("deleted");
  expect(await visible(third)).toEqual([stillOpen.taskId]);
  // Each owner still has their own, and nobody has the one without an owner.
  expect(await visible(member)).toEqual([others.taskId, stillOpen.taskId].sort());
  expect(await visible(grant.subjectId)).toEqual(
    [own.taskId, inChild.taskId, stillOpen.taskId].sort(),
  );
  const rows = await shared.admin<Array<{ id: string; visibility: string; status: string }>>`
    select id, visibility, status from scheduled_tasks
     where id = any(${[...hidden, stillOpen.taskId]}::uuid[]) and reusable_session_id is null`;
  expect(rows).toHaveLength(5);
  for (const row of rows)
    expect(row).toEqual({
      id: row.id,
      visibility: row.id === stillOpen.taskId ? "workspace_shared" : "user_private",
      status: "active",
    });
});

test("an automation whose chat left no deletion record becomes Only me", async () => {
  const { grant } = await fixture();
  const ctx = await automation(grant, "reusable_session");
  const chat = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    visibility: "workspace_shared",
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    subjectId: grant.subjectId,
    initialMessage: "",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await shared.admin`update scheduled_tasks set reusable_session_id = ${chat.id} where id = ${ctx.taskId}`;
  // Not through the app, which always writes the record.
  await shared.admin`delete from sessions where id = ${chat.id}`;
  const [row] = await shared.admin`select visibility, reusable_session_id,
    (select count(*)::int from deleted_sessions where session_id = ${chat.id}) as records
    from scheduled_tasks where id = ${ctx.taskId}`;
  expect(row).toEqual({ visibility: "user_private", reusable_session_id: null, records: 0 });
});

test("an automation that leaves its chat keeps its audience, and Only me with a chat needs an owner", async () => {
  const { grant } = await fixture();
  const ctx = await automation(grant, "reusable_session");
  const { sessionId } = await fire(ctx);
  await work(ctx, sessionId);
  await shared.admin`update scheduled_tasks set reusable_session_id = null where id = ${ctx.taskId}`;
  const [row] = await shared.admin`select visibility from scheduled_tasks where id = ${ctx.taskId}`;
  expect(row).toEqual({ visibility: "workspace_shared" });
  await setOwner(ctx, null);
  const onlyMe = async (chat: string | null) =>
    await refusal(
      shared.admin`update scheduled_tasks set visibility = 'user_private',
        reusable_session_id = ${chat} where id = ${ctx.taskId}`,
    );
  expect(await onlyMe(sessionId)).toMatchObject({ code: "23514" });
  expect(await onlyMe(null)).toBeUndefined();
});
