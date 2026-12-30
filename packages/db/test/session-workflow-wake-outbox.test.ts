// opengeni:test-bounds-tolerate-load: a 60 s delay may be set 5 s late
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, DrizzleQueryError, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  readTurnExecutionPolicyV1,
  TurnExecutionPolicyV1,
  TURN_EXECUTION_POLICY_METADATA_KEY,
} from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { waitFor } from "@opengeni/testing/process";
import { createSessionStateActivities } from "../../../apps/worker/src/activities/session-state";
import { postClaimDatabaseRecoveryFailure } from "../../../apps/worker/src/activities/agent-turn/errors/database";
import type { PostClaimDatabaseRecoveryDetail } from "../../../apps/worker/src/activities/types";
import postgres from "postgres";
import {
  bootstrapWorkspace,
  blockSessionWorkBeforeAttemptClaim,
  peekSessionWork,
  isSessionEventPersistenceError,
  lockSessionEventWriteRows,
  nestedPostgresSqlState,
  addSessionSystemUpdate,
  appendSessionEvents,
  type AppendEventInput,
  evaluateSessionControl,
  listOutstandingSessionSystemUpdates,
  claimPendingSessionWorkflowWakes,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  enqueueSessionWorkflowWake,
  getSessionTurn,
  getSession,
  initializeSessionStartAtomically,
  installOrReadTurnExecutionPolicyForAttempt,
  listSessionEvents,
  listSessionTurns,
  markSessionWorkflowWakeDelivered,
  markSessionWorkflowWakeFailed,
  markSessionAttemptQuiesced,
  reconcileSessionAttemptQuiescence,
  mutateSessionControlInTransaction,
  mutateWorkspaceControlInTransaction,
  requestSessionCompaction,
  requestSessionTurnRecovery,
  recordCapacityReleaseRefusal,
  SANDBOX_CAPACITY_WAIT_METADATA_KEY,
  sandboxCapacityLine,
  sandboxCapacityWaitFromMetadata,
  recoverSessionDispatch,
  settleSessionAttemptInterruptions,
  setSessionGoalStatus,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls as withWorkspaceSubjectRls,
} from "../src/index";
import * as schema from "../src/schema";

let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase(
    "session-workflow-wake-outbox",
    "public",
  );
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "wake-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Wake outbox test",
    workspaceExternalSource: "wake-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Wake outbox test",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return { grant, session };
}

type WakeFixture = Awaited<ReturnType<typeof fixture>>;

async function send(
  wakeFixture: WakeFixture,
  text: string,
  delivery: "send" | "steer" = "send",
  clientEventId = crypto.randomUUID(),
) {
  return await withWorkspaceSubjectRls(
    client.db,
    wakeFixture.grant.workspaceId!,
    wakeFixture.grant.subjectId,
    (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: wakeFixture.grant.accountId,
          workspaceId: wakeFixture.grant.workspaceId!,
          sessionId: wakeFixture.session.id,
          subjectId: wakeFixture.grant.subjectId,
          actor: { type: "human", subjectId: wakeFixture.grant.subjectId },
          operationKey: clientEventId,
          delivery,
          text,
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
  );
}

async function pauseWorkspace(ctx: WakeFixture) {
  return await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
    db.transaction((tx) =>
      mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        actor: { type: "human", subjectId: ctx.grant.subjectId },
        operationKey: crypto.randomUUID(),
        action: "pause",
        reason: "test",
      }),
    ),
  );
}

async function wakeRow(workspaceId: string, sessionId: string) {
  return await withWorkspaceRls(client.db, workspaceId, async (db) => {
    const [row] = await db
      .select()
      .from(schema.sessionWorkflowWakeOutbox)
      .where(
        and(
          eq(schema.sessionWorkflowWakeOutbox.workspaceId, workspaceId),
          eq(schema.sessionWorkflowWakeOutbox.sessionId, sessionId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

describe("transactional session workflow wake outbox", () => {
  test.each([
    { paused: false, outage: "server-sqlstate" },
    { paused: true, outage: "server-sqlstate" },
    { paused: false, outage: "physical-close" },
    { paused: true, outage: "physical-close" },
  ])(
    "a restricted own-client outage recovers the same turn; authoritative Pause wins (%j)",
    async ({ paused, outage }) => {
      const ctx = await fixture();
      const workspaceId = ctx.grant.workspaceId!;
      const sessionId = ctx.session.id;
      await send(ctx, "retain the accepted turn across database failover");
      const attemptId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const workflowRunId = crypto.randomUUID();
      const dispatchId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId,
        workflowRunId,
        dispatchId,
        attemptId,
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error("Missing original owner");
      await installOrReadTurnExecutionPolicyForAttempt(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId,
        sessionId,
        turnId: claim.turn.id,
        attemptId,
        executionGeneration: claim.turn.executionGeneration,
        policyForAbsent: TurnExecutionPolicyV1.parse({
          schemaVersion: 1,
          productModelId: "scripted-model",
          requestedModelId: null,
          modelSource: "deployment",
          reasoningEffort: "low",
          reasoningSource: "deployment",
          providerId: "scripted-provider",
          upstreamModelId: "scripted-upstream",
          wireApi: "responses",
          credentialSource: { kind: "deployment", mechanism: "api_key" },
          billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
          definitionVersion: `sha256:${"a".repeat(64)}`,
        }),
      });
      const beforeWake = await wakeRow(workspaceId, sessionId);
      const [beforeAuthority] = await shared.admin`
        select initiating_human_subject_id, trigger_event_id, metadata
        from session_turns where id = ${claim.turn.id} and workspace_id = ${workspaceId}
      `;
      if (!beforeAuthority) throw new Error("Missing accepted authority");

      // PostgreSQL supplies the real failure through a dedicated restricted
      // ORM client. Physical termination must not be renamed to a SQLSTATE.
      const applicationName = `outage-fixture-${crypto.randomUUID()}`;
      const isolated = postgres(shared.appUrl, {
        max: 1,
        connection: { application_name: applicationName },
      });
      let error: unknown;
      try {
        if (outage === "physical-close") {
          const [owner] = await isolated`select pg_backend_pid() as pid`;
          if (!owner) throw new Error("Missing dedicated fixture connection");
          const pending = drizzle(isolated)
            .execute(sql`select pg_sleep(5)`)
            .catch((cause) => {
              error = cause;
            });
          await waitFor(
            async () => {
              const [active] = await shared.admin`
              select state from pg_stat_activity where pid = ${owner.pid}
                and application_name = ${applicationName} and datname = current_database()
            `;
              return active?.state === "active";
            },
            { timeoutMs: 1000, intervalMs: 5 },
          );
          const [terminated] = await shared.admin`
            select pg_terminate_backend(pid) as terminated from pg_stat_activity
            where pid = ${owner.pid} and application_name = ${applicationName}
              and datname = current_database() and usename = ${new URL(shared.appUrl).username}
          `;
          expect(terminated?.terminated).toBe(true);
          await pending;
        } else
          await drizzle(isolated)
            .execute(sql`do $$ begin
            raise exception using errcode = '57P01', message = 'own-client outage fixture';
          end $$`)
            .catch((cause) => {
              error = cause;
            });
      } finally {
        await isolated.end({ timeout: 1 });
      }
      expect(error).toBeInstanceOf(DrizzleQueryError);
      expect((error as DrizzleQueryError).cause).toMatchObject({
        code: outage === "physical-close" ? "CONNECTION_CLOSED" : "57P01",
      });
      const failure = postClaimDatabaseRecoveryFailure({
        error,
        turnId: claim.turn.id,
        triggerEventId: claim.turn.triggerEventId,
        executionGeneration: claim.turn.executionGeneration,
        requireDatabaseProvenance: true,
      });
      expect(failure?.type).toBe("OpenGeniPostClaimDatabaseRecovery");
      if (!failure) throw new Error("Missing structured database outage handoff");
      if (paused) await pauseWorkspace(ctx);
      const activities = createSessionStateActivities(
        async () => ({ db: client.db, bus: {}, settings: {}, observability: {} }) as any,
        {
          publishDurableSessionEvents: async () => undefined,
          countQueuedTurns: async () => 0,
          recordTurnsQueuedGauge: () => undefined,
        },
      );
      const input = {
        accountId: ctx.grant.accountId,
        workspaceId,
        sessionId,
        workflowId,
        attemptId,
        retryDelayMs: 1000,
        postClaimDatabaseRecovery: failure.details?.[0] as PostClaimDatabaseRecoveryDetail,
      };
      expect(await activities.failSessionAttempt(input)).toEqual({
        action: paused ? "stale" : "recovering",
      });
      expect(
        (await listSessionEvents(client.db, workspaceId, sessionId)).some(
          (event) => event.type === "turn.failed",
        ),
      ).toBe(false);
      if (paused) {
        expect((await getSessionTurn(client.db, workspaceId, claim.turn.id))?.activeAttemptId).toBe(
          attemptId,
        );
        return;
      }
      expect(await activities.failSessionAttempt(input)).toEqual({ action: "stale" });
      expect((await wakeRow(workspaceId, sessionId))!.wakeRevision).toBeGreaterThan(
        beforeWake!.wakeRevision,
      );
      expect(await peekSessionWork(client.db, workspaceId, sessionId)).toMatchObject({
        kind: "cancellation-wait",
        attemptId,
      });
      expect(
        await reconcileSessionAttemptQuiescence(client.db, {
          accountId: ctx.grant.accountId,
          workspaceId,
          sessionId,
          attemptId,
          temporalWorkflowId: workflowId,
          temporalWorkflowRunId: workflowRunId,
          temporalActivityId: dispatchId,
          activitySettled: true,
        }),
      ).toMatchObject({ action: "quiesced" });
      const successor = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId,
        workflowRunId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      expect(successor).toMatchObject({
        action: "claimed",
        turn: {
          id: claim.turn.id,
          triggerEventId: claim.turn.triggerEventId,
          executionGeneration: claim.turn.executionGeneration + 1,
        },
      });
      const [afterAuthority] = await shared.admin`
        select initiating_human_subject_id, trigger_event_id, metadata
        from session_turns where id = ${claim.turn.id} and workspace_id = ${workspaceId}
      `;
      if (!afterAuthority) throw new Error("Missing successor authority");
      expect(afterAuthority.initiating_human_subject_id).toBe(
        beforeAuthority.initiating_human_subject_id,
      );
      expect(afterAuthority.trigger_event_id).toBe(beforeAuthority.trigger_event_id);
      expect(afterAuthority.metadata[TURN_EXECUTION_POLICY_METADATA_KEY]).toEqual(
        beforeAuthority.metadata[TURN_EXECUTION_POLICY_METADATA_KEY],
      );
      expect(await activities.failSessionAttempt(input)).toEqual({ action: "stale" });
    },
    30_000,
  );

  test("a real restricted connection termination enters the running-turn recovery lane", async () => {
    // Kill only this exact dedicated fixture connection. postgres.js reports
    // CONNECTION_CLOSED here; never rename it to another code or infer a
    // server SQLSTATE/exit proof that was not actually returned.
    const applicationName = `excluded-outage-fixture-${crypto.randomUUID()}`;
    const isolated = postgres(shared.appUrl, {
      max: 1,
      connection: { application_name: applicationName },
    });
    let error: unknown;
    try {
      const [owner] = await isolated`select pg_backend_pid() as pid`;
      if (!owner) throw new Error("Missing dedicated fixture connection");
      const pending = drizzle(isolated)
        .execute(sql`select pg_sleep(5)`)
        .catch((cause) => {
          error = cause;
        });
      await waitFor(
        async () => {
          const [active] = await shared.admin`
            select state from pg_stat_activity where pid = ${owner.pid}
              and application_name = ${applicationName} and datname = current_database()
          `;
          return active?.state === "active";
        },
        { timeoutMs: 1000, intervalMs: 5 },
      );
      const [terminated] = await shared.admin`
        select pg_terminate_backend(pid) as terminated from pg_stat_activity
        where pid = ${owner.pid} and application_name = ${applicationName}
          and datname = current_database() and usename = ${new URL(shared.appUrl).username}
      `;
      expect(terminated?.terminated).toBe(true);
      await pending;
    } finally {
      await isolated.end({ timeout: 1 });
    }
    expect(error).toBeInstanceOf(DrizzleQueryError);
    expect((error as DrizzleQueryError).cause).toMatchObject({ code: "CONNECTION_CLOSED" });
    const identity = {
      error,
      turnId: crypto.randomUUID(),
      triggerEventId: crypto.randomUUID(),
      executionGeneration: 1,
    };
    expect(
      postClaimDatabaseRecoveryFailure({ ...identity, requireDatabaseProvenance: true })?.type,
    ).toBe("OpenGeniPostClaimDatabaseRecovery");
    expect(postClaimDatabaseRecoveryFailure(identity)?.type).toBe(
      "OpenGeniPostClaimDatabaseRecovery",
    );
  }, 30_000);

  test.each([
    "client-only",
    "unrelated-producer",
    "wrong-sequence",
    "wrong-type",
    "wrong-attempt",
    "invalid-timeout",
    "missing-attempt",
    "extra-payload",
    "client-associated",
    "turn-associated",
  ] as const)("%s event is not server dispatch-expiry authority", async (variant) => {
    const ctx = await fixture();
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const attemptId = crypto.randomUUID();
    const accepted = await send(ctx, "unrelated receipts cannot cancel accepted work");
    const receipt: AppendEventInput = {
      type: "turn.dispatch.expired",
      producerId: `opengeni:dispatch-retired:${attemptId}`,
      producerSeq: 1,
      payload: { attemptId, timeoutType: "HEARTBEAT" },
    };
    switch (variant) {
      case "client-only":
        delete receipt.producerId;
        delete receipt.producerSeq;
        receipt.clientEventId = `opengeni:dispatch-expired:${attemptId}`;
        break;
      case "unrelated-producer":
        receipt.producerId = `caller:${attemptId}`;
        break;
      case "wrong-sequence":
        receipt.producerSeq = 2;
        break;
      case "wrong-type":
        receipt.type = "turn.recovery.requested";
        break;
      case "wrong-attempt":
        receipt.payload = { attemptId: crypto.randomUUID(), timeoutType: "HEARTBEAT" };
        break;
      case "invalid-timeout":
        receipt.payload = { attemptId, timeoutType: "START_TO_CLOSE" };
        break;
      case "missing-attempt":
        receipt.payload = { timeoutType: "HEARTBEAT" };
        break;
      case "extra-payload":
        receipt.payload = {
          attemptId,
          timeoutType: "HEARTBEAT",
          anotherAttempt: crypto.randomUUID(),
        };
        break;
      case "client-associated":
        receipt.clientEventId = crypto.randomUUID();
        break;
      case "turn-associated":
        receipt.turnId = accepted.turn.id;
        receipt.turnAssociation = "current";
        break;
    }
    await appendSessionEvents(client.db, workspaceId, sessionId, [receipt]);
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error(`${variant} incorrectly fenced accepted work`);
    expect(claim.turn.id).toBe(accepted.turn.id);
  });

  test.each(["session", "workspace"] as const)(
    "expiry in another %s cannot fence this claim",
    async (scope) => {
      const ctx = await fixture();
      const workspaceId = ctx.grant.workspaceId!;
      const sessionId = ctx.session.id;
      const attemptId = crypto.randomUUID();
      const accepted = await send(ctx, "another scope does not own this dispatch");
      const other =
        scope === "workspace"
          ? await fixture()
          : {
              grant: ctx.grant,
              session: await createSession(client.db, {
                accountId: ctx.grant.accountId,
                workspaceId,
                initialMessage: "other",
                resources: [],
                metadata: {},
                model: "scripted-model",
                reasoningEffort: "medium",
                latencyMode: "standard",
                sandboxBackend: "none",
              }),
            };
      await appendSessionEvents(client.db, other.grant.workspaceId!, other.session.id, [
        {
          type: "turn.dispatch.expired",
          producerId: `opengeni:dispatch-retired:${attemptId}`,
          producerSeq: 1,
          payload: { attemptId, timeoutType: "HEARTBEAT" },
        },
      ]);
      const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed")
        throw new Error("another scope incorrectly fenced this dispatch");
      expect(claim.turn.id).toBe(accepted.turn.id);
    },
  );

  test("a conflicting server producer tuple cannot masquerade as an idempotent expiry", async () => {
    const ctx = await fixture();
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const attemptId = crypto.randomUUID();
    await send(ctx, "preserve accepted work on a malformed server receipt");
    await appendSessionEvents(client.db, workspaceId, sessionId, [
      {
        type: "turn.dispatch.expired",
        producerId: `opengeni:dispatch-retired:${attemptId}`,
        producerSeq: 1,
        payload: { attemptId: crypto.randomUUID(), timeoutType: "HEARTBEAT" },
      },
    ]);
    const events = await listSessionEvents(client.db, workspaceId, sessionId);
    const turns = await listSessionTurns(client.db, workspaceId, sessionId);
    await expect(
      recoverSessionDispatch(client.db, workspaceId, {
        sessionId,
        attemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      }),
    ).rejects.toThrow("Conflicting session dispatch expiry receipt");
    expect(await listSessionEvents(client.db, workspaceId, sessionId)).toEqual(events);
    expect(await listSessionTurns(client.db, workspaceId, sessionId)).toEqual(turns);
  });

  test("concurrent repeated timeout recovery writes one server receipt without advancing its cursor twice", async () => {
    const ctx = await fixture();
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const attemptId = crypto.randomUUID();
    await send(ctx, "duplicate timeout recovery preserves accepted input");
    const recover = () =>
      recoverSessionDispatch(client.db, workspaceId, {
        sessionId,
        attemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      });
    await Promise.all(Array.from({ length: 6 }, recover));
    const events = await listSessionEvents(client.db, workspaceId, sessionId);
    expect(events.filter((event) => event.type === "turn.dispatch.expired")).toHaveLength(1);
    const cursor = (await getSession(client.db, workspaceId, sessionId))!.lastSequence;
    await recover();
    expect(await listSessionEvents(client.db, workspaceId, sessionId)).toEqual(events);
    expect((await getSession(client.db, workspaceId, sessionId))!.lastSequence).toBe(cursor);
  });

  test("caller-controlled event keys cannot collide with a server dispatch expiry receipt", async () => {
    const ctx = await fixture();
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const attemptId = crypto.randomUUID();
    const accepted = await send(
      ctx,
      "caller occupies the old key",
      "send",
      `opengeni:dispatch-expired:${attemptId}`,
    );
    await send(
      ctx,
      "caller occupies the new producer spelling",
      "send",
      `opengeni:dispatch-retired:${attemptId}`,
    );
    await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      sessionId,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: crypto.randomUUID(),
      summary: "preserve immediate input during expiry",
      payload: {
        type: "agent_message",
        text: "preserve immediate input during expiry",
        operationId: crypto.randomUUID(),
      },
    });
    const turnsBefore = await listSessionTurns(client.db, workspaceId, sessionId);
    const updatesBefore = await listOutstandingSessionSystemUpdates(
      client.db,
      workspaceId,
      sessionId,
    );
    const recover = (timeoutType: "HEARTBEAT" | "SCHEDULE_TO_START" = "HEARTBEAT") =>
      recoverSessionDispatch(client.db, workspaceId, {
        sessionId,
        attemptId,
        timeoutType,
        maxRedispatches: 3,
      });
    await recover();
    const receipts = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .select()
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, workspaceId),
            eq(schema.sessionEvents.sessionId, sessionId),
            eq(schema.sessionEvents.producerId, `opengeni:dispatch-retired:${attemptId}`),
            eq(schema.sessionEvents.producerSeq, 1),
          ),
        ),
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: "turn.dispatch.expired",
      clientEventId: null,
      payload: { attemptId, timeoutType: "HEARTBEAT" },
    });
    const eventsBefore = await listSessionEvents(client.db, workspaceId, sessionId);
    await recover("SCHEDULE_TO_START");
    expect(await listSessionEvents(client.db, workspaceId, sessionId)).toEqual(eventsBefore);
    const claim = (id: string) =>
      claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: id,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
    expect(await claim(attemptId)).toEqual({ action: "unclaimed", reason: "dispatch-expired" });
    expect(await listSessionTurns(client.db, workspaceId, sessionId)).toEqual(turnsBefore);
    expect(await listOutstandingSessionSystemUpdates(client.db, workspaceId, sessionId)).toEqual(
      updatesBefore,
    );
    const successor = await claim(crypto.randomUUID());
    if (successor.action !== "claimed") throw new Error("the caller's accepted work was stranded");
    expect(successor.turn.id).toBe(accepted.turn.id);
  });

  test.each(["HEARTBEAT", "SCHEDULE_TO_START"] as const)(
    "a %s timeout before durable claim fences the late dispatch without consuming input",
    async (timeoutType) => {
      const ctx = await fixture();
      const workspaceId = ctx.grant.workspaceId!;
      const sessionId = ctx.session.id;
      const workflowId = `session-${sessionId}`;
      const attemptId = crypto.randomUUID();
      await addSessionSystemUpdate(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId,
        sessionId,
        kind: "agent_message",
        classification: "info",
        sourceId: crypto.randomUUID(),
        dedupeKey: crypto.randomUUID(),
        summary: "pending before admission",
        payload: {
          type: "agent_message",
          text: "pending before admission",
          operationId: crypto.randomUUID(),
        },
      });
      const pending = await listOutstandingSessionSystemUpdates(client.db, workspaceId, sessionId);
      const recover = () =>
        recoverSessionDispatch(client.db, workspaceId, {
          sessionId,
          attemptId,
          timeoutType,
          maxRedispatches: 3,
        });
      // Match the incidents: Temporal timeout/recovery completes before the
      // worker's delayed transaction materializes its system turn and owner.
      await recover();
      const late = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      expect(late).toEqual({ action: "unclaimed", reason: "dispatch-expired" });
      expect(await listSessionTurns(client.db, workspaceId, sessionId)).toEqual([]);
      expect(await listOutstandingSessionSystemUpdates(client.db, workspaceId, sessionId)).toEqual(
        pending,
      );
      const expiredEvents = await listSessionEvents(client.db, workspaceId, sessionId);
      await recover();
      expect(await listSessionEvents(client.db, workspaceId, sessionId)).toEqual(expiredEvents);

      const subjectId = `api_key:${crypto.randomUUID()}`;
      const accepted = await withWorkspaceSubjectRls(client.db, workspaceId, subjectId, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId,
            sessionId,
            subjectId,
            actor: { type: "service", subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "service prompt behind the delayed dispatch",
            resources: [],
            reasoningEffortFallback: "low",
            source: "api",
          }),
        ),
      );
      expect(await peekSessionWork(client.db, workspaceId, sessionId)).toEqual({
        kind: "runnable",
      });
      const next = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (next.action !== "claimed") throw new Error("service prompt was stranded");
      expect(next.turn.id).toBe(accepted.turn.id);
      expect(next.turn.source).toBe("api");
    },
  );

  test("claim and timeout serialize: no running owner survives the recovery decision", async () => {
    for (let iteration = 0; iteration < 8; iteration += 1) {
      const ctx = await fixture();
      await send(ctx, "preserve accepted work across the race");
      const workspaceId = ctx.grant.workspaceId!;
      const sessionId = ctx.session.id;
      const attemptId = crypto.randomUUID();
      const claim = () =>
        claimSessionWorkForAttempt(client.db, workspaceId, {
          sessionId,
          workflowId: `session-${sessionId}`,
          workflowRunId: crypto.randomUUID(),
          attemptId,
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
      const recover = () =>
        recoverSessionDispatch(client.db, workspaceId, {
          sessionId,
          attemptId,
          timeoutType: "HEARTBEAT",
          maxRedispatches: 3,
        });
      // Force both orders once, then race independent DB connections.
      const [claimed, recovered] =
        iteration === 0
          ? [await claim(), await recover()]
          : iteration === 1
            ? await (async () => {
                const recovery = await recover();
                return [await claim(), recovery] as const;
              })()
            : await Promise.all([claim(), recover()]);
      if (claimed.action === "claimed") {
        expect(recovered.action).toBe("recovering");
        expect(await getSessionTurn(client.db, workspaceId, claimed.turn.id)).toMatchObject({
          status: "recovering",
          activeAttemptId: null,
        });
      } else {
        expect(claimed.reason).toBe("dispatch-expired");
        expect((await listSessionTurns(client.db, workspaceId, sessionId))[0]).toMatchObject({
          status: "queued",
          activeAttemptId: null,
        });
      }
      expect(await peekSessionWork(client.db, workspaceId, sessionId)).toEqual({
        kind: "runnable",
      });
    }
  });

  test("safe observer preserves unavailable work and reports an exact live owner without dispatch", async () => {
    const ctx = await fixture();
    await send(ctx, "preserve this accepted input");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const observe = (accountId = ctx.grant.accountId) =>
      peekSessionWork(client.db, workspaceId, sessionId, false, accountId);
    const before = await listSessionTurns(client.db, workspaceId, sessionId);
    expect(await observe(crypto.randomUUID())).toEqual({ kind: "unavailable" });
    expect(
      await peekSessionWork(
        client.db,
        workspaceId,
        crypto.randomUUID(),
        false,
        ctx.grant.accountId,
      ),
    ).toEqual({ kind: "unavailable" });
    expect(await observe()).toEqual({ kind: "runnable" });
    expect(await listSessionTurns(client.db, workspaceId, sessionId)).toEqual(before);
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${sessionId}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId,
      workflowRunId,
      dispatchId,
      attemptId,
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("Missing owner");
    expect(await observe()).toEqual({
      kind: "attempt-owned",
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
      activityRef: { workflowId, workflowRunId, activityId: dispatchId, quiesced: false },
    });
    expect((await getSessionTurn(client.db, workspaceId, claim.turn.id))?.activeAttemptId).toBe(
      attemptId,
    );
    const wake = await wakeRow(workspaceId, sessionId);
    if (!wake) throw new Error("Missing accepted wake");
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId,
        sessionId: crypto.randomUUID(),
        temporalWorkflowId: workflowId,
        wakeRevision: wake.wakeRevision,
      }),
    ).toEqual({ action: "pending_admission", blocker: "session_unavailable" });
    expect(await wakeRow(workspaceId, sessionId)).toEqual(wake);
    // Run the actual activity factory and real DB peeks. Only the external
    // Temporal metadata service is a barrier; it does not mutate database state.
    const startInspection = (expectedActivityId: string) => {
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const activities = createSessionStateActivities(
        async () =>
          ({
            db: client.db,
            inspectSessionAttemptActivity: async (ref: { activityId: string }) => {
              expect(ref.activityId).toBe(expectedActivityId);
              entered();
              await released;
              return "settled" as const;
            },
          }) as any,
      );
      const result = activities.peekSessionWork({
        workspaceId,
        sessionId,
        observerAccountId: ctx.grant.accountId,
      });
      return { started, release, result };
    };
    const originalInspection = startInspection(dispatchId);
    await originalInspection.started;
    await requestSessionTurnRecovery(client.db, workspaceId, {
      sessionId,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });
    await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      sessionId,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    const nextAttemptId = crypto.randomUUID();
    const nextDispatchId = crypto.randomUUID();
    const successor = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId,
      workflowRunId: crypto.randomUUID(),
      dispatchId: nextDispatchId,
      attemptId: nextAttemptId,
      trigger: { kind: "next" },
    });
    if (successor.action !== "claimed") throw new Error("Missing successor");
    const replacementEvents = await listSessionEvents(client.db, workspaceId, sessionId);
    originalInspection.release();
    const replacedObservation = await originalInspection.result;
    expect(replacedObservation).toMatchObject({
      kind: "attempt-owned",
      attemptId: nextAttemptId,
      turnId: claim.turn.id,
      executionGeneration: claim.turn.executionGeneration + 1,
    });
    expect(replacedObservation).not.toHaveProperty("ownerActivityState");
    expect(await listSessionEvents(client.db, workspaceId, sessionId)).toEqual(replacementEvents);
    const currentInspection = startInspection(nextDispatchId);
    await currentInspection.started;
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId,
          sessionId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    const pausedEvents = await listSessionEvents(client.db, workspaceId, sessionId);
    currentInspection.release();
    expect(await currentInspection.result).toEqual({
      kind: "interruption-pending",
      attemptId: nextAttemptId,
    });
    expect(await listSessionEvents(client.db, workspaceId, sessionId)).toEqual(pausedEvents);
    expect((await getSessionTurn(client.db, workspaceId, claim.turn.id))?.activeAttemptId).toBe(
      nextAttemptId,
    );
  });

  test("blocked recovery retains its active logical turn on Send but explicit Steer supersedes it", async () => {
    for (const delivery of ["send", "steer"] as const) {
      const ctx = await fixture();
      await send(ctx, "original logical turn");
      const workspaceId = ctx.grant.workspaceId!;
      const sessionId = ctx.session.id;
      const workflowId = `session-${sessionId}`;
      const workflowRunId = crypto.randomUUID();
      const dispatchId = crypto.randomUUID();
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId,
        workflowRunId,
        dispatchId,
        attemptId,
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error("Missing active turn");
      await requestSessionTurnRecovery(client.db, workspaceId, {
        sessionId,
        turnId: claim.turn.id,
        triggerEventId: claim.turn.triggerEventId,
        attemptId,
        reason: "worker_shutdown",
      });
      await markSessionAttemptQuiesced(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId,
        sessionId,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
      });
      const peek = await peekSessionWork(client.db, workspaceId, sessionId, true);
      if (peek.kind !== "runnable" || !peek.admissionFence)
        throw new Error("Missing recovery fence");
      expect((await getSession(client.db, workspaceId, sessionId))?.activeTurnId).toBe(
        claim.turn.id,
      );
      expect(
        (
          await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
            accountId: ctx.grant.accountId,
            sessionId,
            workflowId,
            attemptId: crypto.randomUUID(),
            fence: peek.admissionFence,
            reason: "database_claim_rejected",
            sqlState: "42501",
          })
        ).action,
      ).toBe("blocked");
      await send(ctx, "new explicit direction", delivery);
      const rechecked = await getSession(client.db, workspaceId, sessionId);
      expect(rechecked?.admissionBlock).toBeNull();
      const prior = await getSessionTurn(client.db, workspaceId, claim.turn.id);
      if (delivery === "send") {
        expect(prior).toMatchObject({
          status: "recovering",
          activeAttemptId: null,
          cancelReason: null,
          finishedAt: null,
        });
        expect(rechecked).toMatchObject({ status: "recovering", activeTurnId: claim.turn.id });
      } else {
        expect(prior).toMatchObject({
          status: "superseded",
          cancelReason: "steer",
          activeAttemptId: null,
        });
        expect(prior?.finishedAt).toBeString();
        expect(rechecked).toMatchObject({ status: "queued", activeTurnId: null });
      }
    }
  });

  test("a recovery backoff holds against the session's own wakes and ends on new input", async () => {
    const ctx = await fixture();
    await send(ctx, "turn that will need a retry");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const workflowId = `session-${sessionId}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId,
      workflowRunId,
      dispatchId,
      attemptId,
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("Missing active turn");
    // Every earlier wake is delivered, so the recovery's own wake is the
    // only pending obligation and must carry the backoff deadline.
    const prior = await wakeRow(workspaceId, sessionId);
    if (prior) {
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: workflowId,
        wakeRevision: prior.wakeRevision,
      });
    }
    const before = Date.now();
    await requestSessionTurnRecovery(client.db, workspaceId, {
      sessionId,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      reason: "mcp_transport_unavailable",
      providerRecoveryCount: 1,
      retryAfterMs: 60_000,
    });
    const delayedWake = await wakeRow(workspaceId, sessionId);
    expect(delayedWake?.reason).toBe("turn_recovery_requested");
    expect(delayedWake!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 55_000);

    // The attempt's own quiescence receipt wakes the workflow immediately.
    // That wake must not end the backoff: the turn stays parked.
    await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      sessionId,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    const parked = await peekSessionWork(client.db, workspaceId, sessionId, true);
    expect(parked).toMatchObject({ kind: "admission-blocked", reason: "recovery_backoff" });
    if (parked.kind !== "admission-blocked" || !parked.ref || !("notBefore" in parked.ref)) {
      throw new Error("Missing recovery backoff deadline");
    }
    expect(Date.parse(parked.ref.notBefore)).toBeGreaterThanOrEqual(before + 55_000);
    expect(Date.parse(parked.ref.notBefore)).toBeLessThanOrEqual(Date.now() + 65_000);

    // A person's new message is real input: the same turn retries now.
    await send(ctx, "are you still there?");
    const resumed = await peekSessionWork(client.db, workspaceId, sessionId, true);
    expect(resumed.kind).toBe("runnable");
    expect((await getSession(client.db, workspaceId, sessionId))?.activeTurnId).toBe(claim.turn.id);
  });

  test("an elapsed recovery backoff no longer holds the turn", async () => {
    const ctx = await fixture();
    await send(ctx, "turn with a short retry");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const workflowId = `session-${sessionId}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId,
      workflowRunId,
      dispatchId,
      attemptId,
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("Missing active turn");
    await requestSessionTurnRecovery(client.db, workspaceId, {
      sessionId,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      reason: "provider_unavailable",
      providerRecoveryCount: 1,
      retryAfterMs: 50,
    });
    await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      sessionId,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    await Bun.sleep(100);
    expect((await peekSessionWork(client.db, workspaceId, sessionId, true)).kind).toBe("runnable");
  });

  test("a turn in the sandbox capacity line is held until the line admits it", async () => {
    const ctx = await fixture();
    await send(ctx, "turn that finds the sandbox fleet full");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const workflowId = `session-${sessionId}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId,
      workflowRunId,
      dispatchId,
      attemptId,
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("Missing active turn");
    // Its own line: a sandbox line is deployment-wide per backend.
    const backend = `test-${crypto.randomUUID().slice(0, 8)}`;
    // An earlier refusal paused the line; this turn's ticket is behind it.
    await recordCapacityReleaseRefusal(client.db, { line: sandboxCapacityLine(backend) });
    const place = await recordCapacityReleaseRefusal(client.db, {
      line: sandboxCapacityLine(backend),
    });
    expect(place.holdMs).toBeGreaterThan(10_000);
    // The backoff itself is short; the line is what holds the turn.
    await requestSessionTurnRecovery(client.db, workspaceId, {
      sessionId,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      reason: "sandbox_capacity_unavailable",
      retryAfterMs: 50,
      sandboxCapacityWait: { backend, ticket: place.ticket, slowedAt: 1_700_000_000_000, slows: 3 },
      detail: { code: "sandbox_capacity_unavailable", retryable: true },
    });
    const [parkedTurn] = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .select({
          metadata: schema.sessionTurns.metadata,
          executionGeneration: schema.sessionTurns.executionGeneration,
        })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.id, claim.turn.id)),
    );
    expect(sandboxCapacityWaitFromMetadata(parkedTurn!.metadata)).toEqual({
      version: 1,
      backend,
      ticket: place.ticket,
      executionGeneration: parkedTurn!.executionGeneration,
      slowedAt: 1_700_000_000_000,
      slows: 3,
    });
    // The place carries a deployment-wide ticket: API callers never see it.
    const listed = (await listSessionTurns(client.db, workspaceId, sessionId)).find(
      (turn) => turn.id === claim.turn.id,
    );
    expect(listed).toBeDefined();
    expect(listed!.metadata).not.toHaveProperty(SANDBOX_CAPACITY_WAIT_METADATA_KEY);
    // The dependency wait spends no retry budget.
    expect(parkedTurn!.metadata).not.toHaveProperty("providerRecoveryCount");
    await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      sessionId,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    await Bun.sleep(100);
    const held = await peekSessionWork(client.db, workspaceId, sessionId, true);
    expect(held).toMatchObject({ kind: "admission-blocked", reason: "recovery_backoff" });
    if (held.kind !== "admission-blocked" || !held.ref || !("notBefore" in held.ref)) {
      throw new Error("Missing capacity hold");
    }
    // The same wire shape every workflow release already waits on.
    expect(Object.keys(held.ref).sort()).toEqual(["afterSequence", "notBefore", "version"]);
    expect(Date.parse(held.ref.notBefore)).toBeGreaterThan(Date.now() + 5_000);

    // Room returned and the line moved on: the turn runs.
    await client.db.execute(
      sql`update capacity_release_lines set advance_from = now() - interval '1 hour'
        where line = ${sandboxCapacityLine(backend)}`,
    );
    expect((await peekSessionWork(client.db, workspaceId, sessionId, true)).kind).toBe("runnable");
  });

  test("a person's message ends a sandbox capacity wait at once", async () => {
    const ctx = await fixture();
    await send(ctx, "turn waiting for a sandbox");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const workflowId = `session-${sessionId}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId,
      workflowRunId,
      dispatchId,
      attemptId,
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("Missing active turn");
    const backend = `test-${crypto.randomUUID().slice(0, 8)}`;
    await recordCapacityReleaseRefusal(client.db, { line: sandboxCapacityLine(backend) });
    const place = await recordCapacityReleaseRefusal(client.db, {
      line: sandboxCapacityLine(backend),
    });
    await requestSessionTurnRecovery(client.db, workspaceId, {
      sessionId,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      reason: "sandbox_capacity_unavailable",
      retryAfterMs: 50,
      sandboxCapacityWait: { backend, ticket: place.ticket },
    });
    await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      sessionId,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    await Bun.sleep(100);
    expect((await peekSessionWork(client.db, workspaceId, sessionId, true)).kind).toBe(
      "admission-blocked",
    );
    await send(ctx, "are you still there?");
    expect((await peekSessionWork(client.db, workspaceId, sessionId, true)).kind).toBe("runnable");
  });

  test("admission fencing uses the event cursor and rejects events appended after the peek", async () => {
    const ctx = await fixture();
    await send(ctx, "preserved accepted input");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    // A plain append: allocate from the event cursor, the only sequence
    // authority (the wide session row carries no sequence since 2113).
    const append = () =>
      withWorkspaceRls(client.db, workspaceId, (db) =>
        db.transaction(async (tx) => {
          const locks = await lockSessionEventWriteRows(tx as unknown as typeof db, {
            workspaceId,
            controlLock: "none",
            sessionIds: [sessionId],
          });
          await tx.insert(schema.sessionEvents).values({
            accountId: ctx.grant.accountId,
            workspaceId,
            sessionId,
            sequence: locks.sessions[0]!.lastSequence + 1,
            type: "agent.message.delta",
            payload: { text: "admission cursor regression" },
            occurredAt: new Date(),
          });
        }),
      );
    await append();
    const [sequences] = await shared.admin<{ cursor: number; max: number }[]>`
      select c.last_sequence as cursor,
        (select max(e.sequence) from session_events e
          where e.workspace_id = c.workspace_id and e.session_id = c.session_id) as max
      from session_event_cursors c where c.session_id = ${sessionId}
    `;
    expect(sequences!.cursor).toBe(sequences!.max);
    const peek = await peekSessionWork(client.db, workspaceId, sessionId, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Missing fence");
    expect(peek.admissionFence.lastSequence).toBe(sequences!.cursor);
    await append();
    const input = {
      accountId: ctx.grant.accountId,
      sessionId,
      workflowId: `session-${sessionId}`,
      attemptId: crypto.randomUUID(),
      fence: peek.admissionFence,
      reason: "database_claim_rejected" as const,
      sqlState: "42501",
    };
    expect((await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, input)).action).toBe(
      "stale",
    );
    const fresh = await peekSessionWork(client.db, workspaceId, sessionId, true);
    if (fresh.kind !== "runnable" || !fresh.admissionFence) throw new Error("Missing fresh fence");
    expect(
      (
        await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
          ...input,
          fence: fresh.admissionFence,
        })
      ).action,
    ).toBe("blocked");
  });

  test("active blocked Resume honors its control fence and replay cannot clear a later denial", async () => {
    const ctx = await fixture();
    await send(ctx, "accepted before denial");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const park = async () => {
      const peek = await peekSessionWork(client.db, workspaceId, sessionId, true);
      if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Missing fence");
      expect(
        (
          await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
            accountId: ctx.grant.accountId,
            sessionId,
            workflowId: `session-${sessionId}`,
            attemptId: crypto.randomUUID(),
            fence: peek.admissionFence,
            reason: "initiator_membership_required",
            sqlState: "OG001",
          })
        ).action,
      ).toBe("blocked");
    };
    await park();
    const before = await withWorkspaceRls(client.db, workspaceId, (db) =>
      evaluateSessionControl(db, workspaceId, sessionId),
    );
    expect(before.state).toBe("active");
    const operationKey = crypto.randomUUID();
    const resume = () =>
      withWorkspaceRls(client.db, workspaceId, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId,
            sessionId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey,
            action: "resume",
            expectedControlEtag: before.controlEtag,
          }),
        ),
      );
    expect((await resume()).replay).toBe(false);
    expect((await getSession(client.db, workspaceId, sessionId))?.admissionBlock).toBeNull();
    await park();
    const blocked = await getSession(client.db, workspaceId, sessionId);
    const wakeBefore = await wakeRow(workspaceId, sessionId);
    expect((await resume()).replay).toBe(true);
    expect((await getSession(client.db, workspaceId, sessionId))?.admissionBlock).toEqual(
      blocked?.admissionBlock,
    );
    expect(await wakeRow(workspaceId, sessionId)).toEqual(wakeBefore);
  });

  test("Send clears admission blocking without overriding explicit Pause", async () => {
    const ctx = await fixture();
    await send(ctx, "accepted before pause");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    const peek = await peekSessionWork(client.db, workspaceId, sessionId, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Missing fence");
    await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
      accountId: ctx.grant.accountId,
      sessionId,
      workflowId: `session-${sessionId}`,
      attemptId: crypto.randomUUID(),
      fence: peek.admissionFence,
      reason: "database_claim_rejected",
      sqlState: "42501",
    });
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId,
          sessionId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    await send(ctx, "accepted while explicitly paused");
    expect((await getSession(client.db, workspaceId, sessionId))?.admissionBlock).toBeNull();
    expect(
      await withWorkspaceRls(client.db, workspaceId, (db) =>
        evaluateSessionControl(db, workspaceId, sessionId),
      ),
    ).toMatchObject({ state: "paused" });
    expect(await peekSessionWork(client.db, workspaceId, sessionId)).toEqual({ kind: "idle" });
    expect(
      (await listSessionTurns(client.db, workspaceId, sessionId)).filter(
        (turn) => turn.status === "queued",
      ),
    ).toHaveLength(2);
  });

  test("rejected preclaim parks accepted work, acknowledges wakes, and explicit Resume retries the same turn", async () => {
    const ctx = await fixture();
    const queued = await send(ctx, "preserve this exact accepted input");
    const workspaceId = ctx.grant.workspaceId!;
    const sessionId = ctx.session.id;
    // A real Agent message carries its exact sender attempt. The same human's
    // informational message joins the receiving human turn's request context.
    const senderSession = await createSession(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      initialMessage: "sender",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    await send({ grant: ctx.grant, session: senderSession }, "send a result");
    const senderAttemptId = crypto.randomUUID();
    const senderClaim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: senderSession.id,
      workflowId: `session-${senderSession.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: senderAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (senderClaim.action !== "claimed") throw new Error("Expected sender claim");
    const update = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId,
      sessionId,
      kind: "agent_message",
      classification: "info",
      sourceId: senderSession.id,
      dedupeKey: crypto.randomUUID(),
      summary: "preserved machine input",
      payload: {
        type: "agent_message",
        text: "preserved machine input",
        operationId: crypto.randomUUID(),
      },
      lineage: {
        callerSessionId: senderSession.id,
        callerTurnId: senderClaim.turn.id,
        callerAttemptId: senderAttemptId,
        callerExecutionGeneration: senderClaim.turn.executionGeneration,
      },
    });
    if (!update.added) throw new Error("Machine input not accepted");
    const peek = await peekSessionWork(client.db, workspaceId, sessionId, true);
    if (peek.kind !== "runnable" || !peek.admissionFence)
      throw new Error("Missing admission fence");
    const attemptId = crypto.randomUUID();
    const acceptedTurns = await listSessionTurns(client.db, workspaceId, sessionId);
    const claimInput = {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" as const },
    };
    // Failure injection is confined to this test database and exact session.
    await shared.admin
      .unsafe(`CREATE FUNCTION test_preclaim_denial() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.session_id = '${sessionId}'::uuid THEN
        RAISE EXCEPTION 'test authorization rejection' USING ERRCODE = '42501';
      END IF; RETURN NEW; END $$;
      CREATE TRIGGER zz_test_preclaim_denial BEFORE INSERT ON session_turn_attempts
      FOR EACH ROW EXECUTE FUNCTION test_preclaim_denial();`);
    try {
      let failure: unknown;
      try {
        await claimSessionWorkForAttempt(client.db, workspaceId, claimInput);
      } catch (error) {
        failure = error;
      }
      expect(isSessionEventPersistenceError(failure)).toBe(true);
      if (!isSessionEventPersistenceError(failure)) throw failure;
      expect(failure.details).toMatchObject({ sqlState: "42501", stage: "session_attempts.claim" });
      const blockInput = {
        accountId: ctx.grant.accountId,
        sessionId,
        workflowId: claimInput.workflowId,
        attemptId,
        fence: peek.admissionFence,
        reason: "database_claim_rejected" as const,
        sqlState: "42501",
      };
      expect(
        (await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, blockInput)).action,
      ).toBe("blocked");
      expect(
        (await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, blockInput)).events,
      ).toEqual([]);
      for (let index = 0; index < 3; index++) {
        expect(await peekSessionWork(client.db, workspaceId, sessionId)).toEqual({
          kind: "admission-blocked",
        });
        expect(await claimSessionWorkForAttempt(client.db, workspaceId, claimInput)).toEqual({
          action: "unclaimed",
          reason: "gate-closed",
        });
      }
      const turns = await listSessionTurns(client.db, workspaceId, sessionId);
      expect(turns).toEqual(acceptedTurns);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ status: "queued", executionGeneration: 0 });
      // A pre-upgrade writer ignores the TypeScript admission field. The
      // installed DB trigger still rejects its INSERT before any claim commits.
      let legacyFailure: unknown;
      try {
        await withWorkspaceRls(client.db, workspaceId, (db) =>
          db.transaction(async (tx) => {
            await lockSessionEventWriteRows(tx as unknown as typeof db, {
              workspaceId,
              controlLock: "share",
              sessionIds: [sessionId],
            });
            await tx.insert(schema.sessionTurnAttempts).values({
              id: crypto.randomUUID(),
              accountId: ctx.grant.accountId,
              workspaceId,
              sessionId,
              turnId: turns[0]!.id,
              executionGeneration: 1,
              temporalWorkflowId: claimInput.workflowId,
              temporalWorkflowRunId: crypto.randomUUID(),
              temporalActivityId: crypto.randomUUID(),
              verifiedControlRevision: peek.admissionFence!.controlVersion,
              authorityEpoch: 1,
              authorityVisibility: "workspace_shared",
              mcpApprovalPolicies: {},
            });
          }),
        );
      } catch (error) {
        legacyFailure = error;
      }
      expect(nestedPostgresSqlState(legacyFailure)).toBe("OG003");
      expect(
        await shared.admin`select id from session_turn_attempts where session_id = ${sessionId}`,
      ).toHaveLength(0);
      expect(
        await shared.admin`select id from session_history_items where session_id = ${sessionId}`,
      ).toHaveLength(0);
      expect(
        (await listOutstandingSessionSystemUpdates(client.db, workspaceId, sessionId)).map(
          (u) => u.id,
        ),
      ).toContain(update.update.id);
      const parkedWake = await wakeRow(workspaceId, sessionId);
      // No caller lineage: an unresolved origin keeps exact-turn isolation, so
      // it stays pending for its own claim instead of joining the human turn.
      const laterUpdate = await addSessionSystemUpdate(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId,
        sessionId,
        kind: "agent_message",
        classification: "info",
        sourceId: crypto.randomUUID(),
        dedupeKey: crypto.randomUUID(),
        summary: "later machine input",
        payload: {
          type: "agent_message",
          text: "later machine input",
          operationId: crypto.randomUUID(),
        },
      });
      expect(laterUpdate).toMatchObject({ added: true, shouldWake: false });
      expect((await wakeRow(workspaceId, sessionId))!.wakeRevision).toBe(parkedWake!.wakeRevision);
      expect((await getSession(client.db, workspaceId, sessionId))?.status).toBe("requires_action");
      expect((await getSession(client.db, workspaceId, sessionId))?.admissionBlock).toMatchObject({
        reason: "database_claim_rejected",
        sqlState: "42501",
        retryPolicy: "explicit_recheck",
      });
      expect(
        await markSessionWorkflowWakeDelivered(client.db, {
          accountId: ctx.grant.accountId,
          workspaceId,
          sessionId,
          temporalWorkflowId: claimInput.workflowId,
          wakeRevision: (await wakeRow(workspaceId, sessionId))!.wakeRevision,
        }),
      ).toEqual({ action: "acknowledged" });
      await shared.admin.unsafe(
        "DROP TRIGGER zz_test_preclaim_denial ON session_turn_attempts; DROP FUNCTION test_preclaim_denial();",
      );
      await withWorkspaceRls(client.db, workspaceId, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId,
            sessionId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            action: "resume",
          }),
        ),
      );
      expect((await wakeRow(workspaceId, sessionId))!.wakeRevision).toBeGreaterThan(
        queued.wakeRevision,
      );
      expect((await getSession(client.db, workspaceId, sessionId))?.admissionBlock).toBeNull();
      const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
        ...claimInput,
        attemptId: crypto.randomUUID(),
      });
      expect(claimed.action).toBe("claimed");
      if (claimed.action !== "claimed") throw new Error("Expected same accepted turn");
      expect(claimed.turn.id).toBe(turns[0]!.id);
      expect(
        await listOutstandingSessionSystemUpdates(client.db, workspaceId, sessionId),
      ).toMatchObject([
        { id: laterUpdate.added ? laterUpdate.update.id : "missing", state: "pending" },
      ]);
    } finally {
      await shared.admin.unsafe(
        "DROP TRIGGER IF EXISTS zz_test_preclaim_denial ON session_turn_attempts; DROP FUNCTION IF EXISTS test_preclaim_denial();",
      );
    }
  });

  test("real deadlock and serialization retries recover without blocking or duplicate input", async () => {
    for (const sqlState of ["40P01", "40001"] as const) {
      const ctx = await fixture();
      await send(ctx, `transient ${sqlState}`);
      const sessionId = ctx.session.id;
      await shared.admin.unsafe(`CREATE SEQUENCE test_preclaim_counter;
        CREATE FUNCTION test_preclaim_transient() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
        BEGIN IF NEW.session_id = '${sessionId}'::uuid AND nextval('test_preclaim_counter') = 1 THEN
          RAISE EXCEPTION 'transient test failure' USING ERRCODE = '${sqlState}';
        END IF; RETURN NEW; END $$;
        CREATE TRIGGER zz_test_preclaim_transient BEFORE INSERT ON session_turn_attempts
        FOR EACH ROW EXECUTE FUNCTION test_preclaim_transient();`);
      try {
        const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
          sessionId,
          workflowId: `session-${sessionId}`,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
        expect(claimed.action).toBe("claimed");
        expect(
          await shared.admin`select id from session_turn_attempts where session_id = ${sessionId}`,
        ).toHaveLength(1);
        expect(
          (await getSession(client.db, ctx.grant.workspaceId!, sessionId))?.admissionBlock,
        ).toBeNull();
        expect(await shared.admin`select last_value from test_preclaim_counter`).toMatchObject([
          { last_value: "2" },
        ]);
      } finally {
        await shared.admin.unsafe(
          "DROP TRIGGER zz_test_preclaim_transient ON session_turn_attempts; DROP FUNCTION test_preclaim_transient(); DROP SEQUENCE test_preclaim_counter;",
        );
      }
    }
  });

  test("new Send and Steer recheck a block, stale failures cannot reblock, and cancellation wins", async () => {
    for (const action of ["send", "steer", "cancel", "pause"] as const) {
      const ctx = await fixture();
      await send(ctx, "original accepted input");
      const workspaceId = ctx.grant.workspaceId!;
      const sessionId = ctx.session.id;
      const peek = await peekSessionWork(client.db, workspaceId, sessionId, true);
      if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Missing fence");
      const input = {
        accountId: ctx.grant.accountId,
        sessionId,
        workflowId: `session-${sessionId}`,
        attemptId: crypto.randomUUID(),
        fence: peek.admissionFence,
        reason: "database_claim_rejected" as const,
        sqlState: "P0002",
      };
      expect((await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, input)).action).toBe(
        "blocked",
      );
      if (action === "cancel" || action === "pause") {
        await withWorkspaceRls(client.db, workspaceId, (db) =>
          db.transaction((tx) =>
            mutateSessionControlInTransaction(tx as unknown as typeof db, {
              accountId: ctx.grant.accountId,
              workspaceId,
              sessionId,
              actor: { type: "human", subjectId: ctx.grant.subjectId },
              operationKey: crypto.randomUUID(),
              action,
            }),
          ),
        );
        if (action === "cancel")
          expect(
            (await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, input)).action,
          ).toBe("terminal");
        expect(await peekSessionWork(client.db, workspaceId, sessionId)).toEqual({ kind: "idle" });
        if (action === "pause") {
          expect(
            (await getSession(client.db, workspaceId, sessionId))?.admissionBlock,
          ).not.toBeNull();
          await withWorkspaceRls(client.db, workspaceId, (db) =>
            db.transaction((tx) =>
              mutateSessionControlInTransaction(tx as unknown as typeof db, {
                accountId: ctx.grant.accountId,
                workspaceId,
                sessionId,
                actor: { type: "human", subjectId: ctx.grant.subjectId },
                operationKey: crypto.randomUUID(),
                action: "resume",
              }),
            ),
          );
          expect((await getSession(client.db, workspaceId, sessionId))?.admissionBlock).toBeNull();
          expect(await peekSessionWork(client.db, workspaceId, sessionId)).toEqual({
            kind: "runnable",
          });
        }
      } else {
        await send(ctx, "new authorized input", action);
        expect(
          (await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, input)).action,
        ).toBe("stale");
        expect((await getSession(client.db, workspaceId, sessionId))?.admissionBlock).toBeNull();
        expect(await peekSessionWork(client.db, workspaceId, sessionId)).toEqual({
          kind: "runnable",
        });
        if (action === "send")
          expect(
            (await listSessionTurns(client.db, workspaceId, sessionId)).filter(
              (t) => t.status === "queued",
            ),
          ).toHaveLength(2);
      }
    }
  });

  test("initial session state, first turn, and wake commit once under concurrent retries", async () => {
    const ctx = await fixture();
    const turnExecutionPolicy = TurnExecutionPolicyV1.parse({
      schemaVersion: 1,
      productModelId: "scripted-model",
      requestedModelId: null,
      modelSource: "deployment",
      reasoningEffort: "low",
      reasoningSource: "deployment",
      providerId: "scripted-provider",
      upstreamModelId: "scripted-upstream",
      wireApi: "responses",
      credentialSource: { kind: "deployment", mechanism: "api_key" },
      billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
      definitionVersion: `sha256:${"a".repeat(64)}`,
    });
    const initialize = () =>
      initializeSessionStartAtomically(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        clientEventId: `initial:${ctx.session.id}`,
        reasoningEffortFallback: "low",
        turnExecutionPolicy,
        createdEventPayload: {},
        goal: { text: "Finish exactly once" },
      });
    const results = await Promise.all([initialize(), initialize()]);
    expect(results.map((result) => result.turn?.id).filter(Boolean)).toEqual([
      results[0]!.turn!.id,
      results[0]!.turn!.id,
    ]);
    expect(results.flatMap((result) => result.events)).toHaveLength(5);
    expect(results.map((result) => result.workflowWakeRevision).sort()).toEqual([1, 2]);
    // Both concurrent callers own a committed wake revision, so neither may
    // describe itself as a mutation-free replay.
    expect(results.map((result) => result.changed).sort()).toEqual([true, true]);

    const events = await listSessionEvents(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      0,
      20,
    );
    expect(events.map((event) => event.type)).toEqual([
      "session.created",
      "goal.set",
      "user.message",
      "session.status.changed",
      "turn.queued",
    ]);
    expect(await listSessionTurns(client.db, ctx.grant.workspaceId!, ctx.session.id)).toHaveLength(
      1,
    );
    expect(readTurnExecutionPolicyV1(results[0]!.turn!.metadata)).toEqual({
      kind: "valid",
      policy: turnExecutionPolicy,
    });
    expect(readTurnExecutionPolicyV1(results[1]!.turn!.metadata)).toEqual({
      kind: "valid",
      policy: turnExecutionPolicy,
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: 2,
      deliveredRevision: 0,
    });
  });

  test("initial session remains durably queued without a wake while its workspace is paused", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "wake-test",
      accountExternalId: `paused-account-${suffix}`,
      accountName: "Paused wake outbox test",
      workspaceExternalSource: "wake-test",
      workspaceExternalId: `paused-workspace-${suffix}`,
      workspaceName: "Paused wake outbox test",
      subjectId: `paused-subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: `pause:${suffix}`,
          action: "pause",
          reason: "test",
        }),
      ),
    );
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "wait until resumed",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });

    const result = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });

    expect(result.workflowWakeRevision).toBeNull();
    expect(result.turn?.status).toBe("queued");
    expect(result.events.find((event) => event.type === "session.created")?.payload).toMatchObject({
      status: "queued",
    });
    expect(
      result.events.find((event) => event.type === "session.status.changed")?.payload,
    ).toMatchObject({ status: "queued" });
    expect(await wakeRow(grant.workspaceId!, session.id)).toBeNull();
  });

  test("resuming a goal behind a closed workspace gate remains durable and does not manufacture a wake", async () => {
    const ctx = await fixture();
    const started = await initializeSessionStartAtomically(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: { text: "Resume only when admitted" },
    });
    await setSessionGoalStatus(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "paused",
      rationale: "test hold",
    });
    await pauseWorkspace(ctx);
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: started.temporalWorkflowId,
      wakeRevision: started.workflowWakeRevision!,
    });
    const afterPause = await wakeRow(ctx.grant.workspaceId!, ctx.session.id);

    const resumed = await setSessionGoalStatus(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "active",
    });

    expect(resumed.changed).toBe(true);
    expect(resumed.workflowWakeRevision).toBeNull();
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: afterPause!.wakeRevision,
      deliveredRevision: afterPause!.deliveredRevision,
    });
  });

  test("initial session advances an already-delivered wake before committing its first turn", async () => {
    const ctx = await fixture();
    const deliveredRevision = await enqueueSessionWorkflowWake(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      reason: "preexisting",
    });
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: deliveredRevision,
    });

    const result = await initializeSessionStartAtomically(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });

    expect(result.workflowWakeRevision).toBe(deliveredRevision + 1);
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: deliveredRevision + 1,
      deliveredRevision,
    });
  });

  test("initial session advances a pending wake so a stale acknowledgement cannot hide its first turn", async () => {
    const ctx = await fixture();
    const pendingRevision = await enqueueSessionWorkflowWake(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      reason: "preexisting",
    });

    const result = await initializeSessionStartAtomically(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: pendingRevision,
    });

    expect(result.workflowWakeRevision).toBe(pendingRevision + 1);
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: pendingRevision + 1,
      deliveredRevision: pendingRevision,
    });
  });

  test("coalesces revisions and stale acknowledgements cannot hide newer work", async () => {
    const ctx = await fixture();
    const first = await send(ctx, "first");
    const second = await send(ctx, "second");

    expect(first.wakeRevision).toBe(1);
    expect(second.wakeRevision).toBe(2);
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: 2,
      deliveredRevision: 0,
      attempts: 0,
    });

    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: first.wakeRevision,
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: 2,
      deliveredRevision: 1,
    });

    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        temporalWorkflowId: `session-${ctx.session.id}`,
        wakeRevision: second.wakeRevision,
      }),
    ).toEqual({ action: "pending_admission", blocker: "pending_prompt_turn" });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: 2,
      deliveredRevision: 1,
      attempts: 0,
    });
  });

  test("a closing workflow cannot acknowledge an unclaimed compaction request", async () => {
    const ctx = await fixture();
    const requested = await requestSessionCompaction(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    const claimed = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(claimed?.wakeRevision).toBe(requested.wakeRevision);
    expect(await markSessionWorkflowWakeDelivered(client.db, claimed!)).toEqual({
      action: "pending_admission",
      blocker: "pending_compaction",
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: requested.wakeRevision,
      deliveredRevision: 0,
    });
  });

  test("accepted Send and human Steer wakes remain pending until their prompt turns are claimed", async () => {
    for (const delivery of ["send", "steer"] as const) {
      const ctx = await fixture();
      const queued = await send(ctx, `admit ${delivery}`, delivery);
      const claimedWake = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
        (entry) => entry.sessionId === ctx.session.id,
      );
      expect(claimedWake?.wakeRevision).toBe(queued.wakeRevision);

      expect(await markSessionWorkflowWakeDelivered(client.db, claimedWake!)).toEqual({
        action: "pending_admission",
        blocker: "pending_prompt_turn",
      });
      expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
        wakeRevision: queued.wakeRevision,
        deliveredRevision: 0,
      });
      const waiting = await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id);
      expect(waiting).toMatchObject({
        status: "queued",
        activeTurnId: null,
        dispatchWait: { state: "pending", attempts: 1, lastError: null },
      });
      expect(waiting?.dispatchWait?.nextAttemptAt).toBeTruthy();
      await markSessionWorkflowWakeFailed(client.db, claimedWake!, "Control worker unavailable");
      expect(
        (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.dispatchWait
          ?.lastError,
      ).toBe("Control worker unavailable");

      const claimedTurn = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
        sessionId: ctx.session.id,
        workflowId: `session-${ctx.session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      expect(claimedTurn.action).toBe("claimed");
      if (claimedTurn.action !== "claimed") throw new Error(`${delivery} turn was not claimed`);
      expect(
        (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.dispatchWait,
      ).toBeNull();

      expect(await markSessionWorkflowWakeDelivered(client.db, claimedWake!)).toEqual({
        action: "acknowledged",
      });
      expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
        wakeRevision: queued.wakeRevision,
        deliveredRevision: queued.wakeRevision,
      });
    }
  });

  test("starts a delivered row at the new deadline while preserving an earlier pending wake", async () => {
    const ctx = await fixture();
    const alreadyDue = new Date(Date.now() - 60_000);
    const deliveredRevision = await enqueueSessionWorkflowWake(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      reason: "already-delivered",
      notBefore: alreadyDue,
    });
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: deliveredRevision,
    });

    const firstDeadline = new Date(Date.now() + 60_000);
    const pendingRevision = await enqueueSessionWorkflowWake(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      reason: "delayed-recovery",
      notBefore: firstDeadline,
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: pendingRevision,
      deliveredRevision,
      nextAttemptAt: firstDeadline,
    });

    const laterDeadline = new Date(firstDeadline.getTime() + 60_000);
    const coalescedRevision = await enqueueSessionWorkflowWake(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      reason: "later-recovery",
      notBefore: laterDeadline,
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: coalescedRevision,
      deliveredRevision,
      nextAttemptAt: firstDeadline,
    });
  });

  test("a stale acknowledgement cannot clear retry state owned by a newer revision", async () => {
    const ctx = await fixture();
    const first = await send(ctx, "first");
    const second = await send(ctx, "second");
    const claimed = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(claimed?.wakeRevision).toBe(second.wakeRevision);
    await markSessionWorkflowWakeFailed(client.db, claimed!, "newer delivery failed");

    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: first.wakeRevision,
    });

    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: second.wakeRevision,
      deliveredRevision: first.wakeRevision,
      attempts: 1,
      lastError: "newer delivery failed",
    });
  });

  test("a late duplicate failure cannot poison an already-delivered revision", async () => {
    const ctx = await fixture();
    const queued = await send(ctx, "deliver once");
    const claimed = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(claimed?.wakeRevision).toBe(queued.wakeRevision);

    const turnClaim = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(turnClaim.action).toBe("claimed");

    await markSessionWorkflowWakeDelivered(client.db, claimed!);
    expect(await markSessionWorkflowWakeFailed(client.db, claimed!, "late duplicate failure")).toBe(
      false,
    );
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: queued.wakeRevision,
      deliveredRevision: queued.wakeRevision,
      attempts: 0,
      lastError: null,
    });
  });

  test("concurrent producers serialize into distinct monotonically increasing revisions", async () => {
    const ctx = await fixture();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => send(ctx, `prompt-${index}`)),
    );
    expect(
      results.map((result) => result.wakeRevision).sort((left, right) => left - right),
    ).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: 12,
      deliveredRevision: 0,
    });
  });

  test("claim is bounded by due time and records failure without losing the revision", async () => {
    const ctx = await fixture();
    const result = await send(ctx, "repair me");
    const claimed = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(claimed).toMatchObject({
      wakeRevision: result.wakeRevision,
      interruptionRequested: false,
    });
    expect(
      (await claimPendingSessionWorkflowWakes(client.db, 1000)).some(
        (entry) => entry.sessionId === ctx.session.id,
      ),
    ).toBe(false);
    await markSessionWorkflowWakeFailed(client.db, claimed!, "temporal unavailable");
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: 1,
      deliveredRevision: 0,
      attempts: 1,
      lastError: "temporal unavailable",
    });
  });

  test("repair claims derive cancellation from the durable interruption ledger", async () => {
    const ctx = await fixture();
    const queued = await send(ctx, "run");
    const attemptId = crypto.randomUUID();
    await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: queued.wakeRevision,
    });
    const paused = await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    expect(paused.interruptionCount).toBe(1);
    expect(paused.workflowWake).toMatchObject({
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
    });
    const claimed = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(claimed).toMatchObject({
      interruptionRequested: true,
    });
  });

  test("recoverable activity shutdown retains a durable wake until quiescence", async () => {
    const ctx = await fixture();
    const started = await initializeSessionStartAtomically(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const workflowRunId = crypto.randomUUID();
    const activityId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: started.temporalWorkflowId,
      workflowRunId,
      attemptId,
      dispatchId: activityId,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("turn was not claimed");
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: started.temporalWorkflowId,
      wakeRevision: started.workflowWakeRevision!,
    });

    expect(
      await requestSessionTurnRecovery(client.db, ctx.grant.workspaceId!, {
        sessionId: ctx.session.id,
        turnId: claimed.turn.id,
        triggerEventId: claimed.turn.triggerEventId,
        attemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "recovering" });
    const recoveryWake = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(recoveryWake).toMatchObject({
      wakeRevision: started.workflowWakeRevision! + 1,
      interruptionRequested: false,
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      reason: "turn_recovery_requested",
      deliveredRevision: started.workflowWakeRevision,
    });

    expect(await markSessionWorkflowWakeDelivered(client.db, recoveryWake!)).toEqual({
      action: "pending_admission",
      blocker: "pending_quiescence",
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: recoveryWake!.wakeRevision,
      deliveredRevision: started.workflowWakeRevision,
    });

    await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      attemptId,
      temporalWorkflowId: started.temporalWorkflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: activityId,
    });
    const settledWake = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(settledWake!.wakeRevision).toBe(recoveryWake!.wakeRevision + 1);
    expect(await markSessionWorkflowWakeDelivered(client.db, settledWake!)).toEqual({
      action: "pending_admission",
      blocker: "pending_prompt_turn",
    });
    const resumed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: started.temporalWorkflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(resumed.action).toBe("claimed");
    if (resumed.action !== "claimed") throw new Error("recovery was not reclaimed");
    expect(resumed.turn.id).toBe(claimed.turn.id);
    expect(await markSessionWorkflowWakeDelivered(client.db, settledWake!)).toEqual({
      action: "acknowledged",
    });
  });

  test("historical recovery-only debt cannot hold successor wakes unacknowledged", async () => {
    const ctx = await fixture();
    const started = await initializeSessionStartAtomically(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const predecessorAttemptId = crypto.randomUUID();
    const predecessorRunId = crypto.randomUUID();
    const predecessorActivityId = crypto.randomUUID();
    const predecessor = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: started.temporalWorkflowId,
      workflowRunId: predecessorRunId,
      attemptId: predecessorAttemptId,
      dispatchId: predecessorActivityId,
      trigger: { kind: "next" },
    });
    expect(predecessor.action).toBe("claimed");
    if (predecessor.action !== "claimed") throw new Error("predecessor was not claimed");
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: started.temporalWorkflowId,
      wakeRevision: started.workflowWakeRevision!,
    });
    expect(
      await requestSessionTurnRecovery(client.db, ctx.grant.workspaceId!, {
        sessionId: ctx.session.id,
        turnId: predecessor.turn.id,
        triggerEventId: predecessor.turn.triggerEventId,
        attemptId: predecessorAttemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "recovering" });
    await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      attemptId: predecessorAttemptId,
      temporalWorkflowId: started.temporalWorkflowId,
      temporalWorkflowRunId: predecessorRunId,
      temporalActivityId: predecessorActivityId,
    });
    const recoveredWake = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(await markSessionWorkflowWakeDelivered(client.db, recoveredWake!)).toEqual({
      action: "pending_admission",
      blocker: "pending_prompt_turn",
    });

    const successor = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: started.temporalWorkflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(successor.action).toBe("claimed");

    // Model the durable pre-fix state: a successor was admitted even though the
    // historical recovery-only predecessor has no physical receipt.
    await withWorkspaceRls(client.db, ctx.grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurnAttempts)
        .set({ quiescedAt: null })
        .where(eq(schema.sessionTurnAttempts.id, predecessorAttemptId));
    });
    const ordinaryRevision = await enqueueSessionWorkflowWake(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: started.temporalWorkflowId,
      reason: "successor_work",
    });
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        temporalWorkflowId: started.temporalWorkflowId,
        wakeRevision: ordinaryRevision,
      }),
    ).toEqual({ action: "acknowledged" });
  });

  test("fully quiesced historical interruptions do not upgrade ordinary wakes to control", async () => {
    const ctx = await fixture();
    const queued = await send(ctx, "run");
    const attemptId = crypto.randomUUID();
    const workflowRunId = crypto.randomUUID();
    const activityId = crypto.randomUUID();
    await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId,
      attemptId,
      dispatchId: activityId,
      trigger: { kind: "next" },
    });
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: queued.wakeRevision,
    });
    const paused = await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    expect(paused.interruptionCount).toBe(1);
    const pauseWake = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(pauseWake).toMatchObject({ interruptionRequested: true });
    await markSessionWorkflowWakeDelivered(client.db, pauseWake!);
    expect(
      await settleSessionAttemptInterruptions(
        client.db,
        ctx.grant.workspaceId!,
        ctx.session.id,
        attemptId,
      ),
    ).toMatchObject({ action: "paused" });
    const settlementWake = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(settlementWake).toMatchObject({ interruptionRequested: true });
    await markSessionWorkflowWakeDelivered(client.db, settlementWake!);
    const quiescenceEvents = await markSessionAttemptQuiesced(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      attemptId,
      temporalWorkflowId: `session-${ctx.session.id}`,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: activityId,
    });
    expect(quiescenceEvents).toEqual([
      expect.objectContaining({
        type: "session.queue.changed",
        clientEventId: `opengeni:attempt-quiesced:${attemptId}`,
        payload: expect.objectContaining({ operation: "attempt_quiesced", attemptId }),
      }),
      expect.objectContaining({
        type: "session.status.changed",
        clientEventId: `opengeni:paused-recovery-settled:${attemptId}`,
        payload: expect.objectContaining({ status: "idle", reason: "paused_recovery_settled" }),
      }),
    ]);
    const resumed = await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "resume",
        }),
      ),
    );
    expect(resumed.workflowWake).toMatchObject({
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
    });

    const [attempt] = await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db
        .select({ quiescedAt: schema.sessionTurnAttempts.quiescedAt })
        .from(schema.sessionTurnAttempts)
        .where(eq(schema.sessionTurnAttempts.id, attemptId)),
    );
    expect(attempt?.quiescedAt).not.toBeNull();
    const resumeWake = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(resumeWake).toMatchObject({ interruptionRequested: false });
    await markSessionWorkflowWakeDelivered(client.db, resumeWake!);
    const ordinary = await send(ctx, "ordinary follow-up");

    expect(
      (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
        (entry) => entry.sessionId === ctx.session.id,
      ),
    ).toMatchObject({
      wakeRevision: ordinary.wakeRevision,
      interruptionRequested: false,
    });
  });

  test("an ownerless Steer keeps control priority when a later Send coalesces", async () => {
    const ctx = await fixture();
    const queued = await send(ctx, "run");
    const attemptId = crypto.randomUUID();
    const predecessor = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(predecessor.action).toBe("claimed");
    if (predecessor.action !== "claimed") throw new Error("predecessor was not claimed");
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: queued.wakeRevision,
    });
    expect(
      await requestSessionTurnRecovery(client.db, ctx.grant.workspaceId!, {
        sessionId: ctx.session.id,
        turnId: predecessor.turn.id,
        triggerEventId: predecessor.turn.triggerEventId,
        attemptId,
        reason: "provider_unavailable",
        providerRecoveryCount: 1,
        detail: { continueDelayMs: 2_000 },
      }),
    ).toMatchObject({ action: "recovering" });
    expect(
      (await getSessionTurn(client.db, ctx.grant.workspaceId!, predecessor.turn.id))?.metadata,
    ).toMatchObject({ providerRecoveryCount: 1 });

    const steered = await send(ctx, "change direction", "steer");
    expect(steered.interruptionCount).toBe(0);
    const laterSend = await send(ctx, "also remember this");
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: laterSend.wakeRevision,
      controlRevision: steered.wakeRevision,
    });
    const claimed = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(claimed).toMatchObject({
      wakeRevision: laterSend.wakeRevision,
      interruptionRequested: true,
    });

    expect(await markSessionWorkflowWakeDelivered(client.db, claimed!)).toEqual({
      action: "pending_admission",
      blocker: "pending_quiescence",
    });
    const ordinary = await send(ctx, "ordinary follow-up");
    const ordinaryClaim = (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
      (entry) => entry.sessionId === ctx.session.id,
    );
    expect(ordinaryClaim).toMatchObject({
      wakeRevision: ordinary.wakeRevision,
      // The closed recoverable predecessor still lacks physical quiescence, so
      // the older control revision cannot be acknowledged away yet.
      interruptionRequested: true,
    });
  });

  test("the rolling trigger preserves control priority for old writers", async () => {
    const ctx = await fixture();
    await withWorkspaceRls(client.db, ctx.grant.workspaceId!, async (db) => {
      await db.execute(sql`
        insert into ${schema.sessionWorkflowWakeOutbox} (
          session_id, account_id, workspace_id, temporal_workflow_id, reason
        ) values (
          ${ctx.session.id}, ${ctx.grant.accountId}, ${ctx.grant.workspaceId!},
          ${`session-${ctx.session.id}`}, 'prompt_steer'
        )
        on conflict (session_id) do update set
          wake_revision = ${schema.sessionWorkflowWakeOutbox}.wake_revision + 1,
          reason = excluded.reason,
          updated_at = now()
      `);
      await db.execute(sql`
        insert into ${schema.sessionWorkflowWakeOutbox} (
          session_id, account_id, workspace_id, temporal_workflow_id, reason
        ) values (
          ${ctx.session.id}, ${ctx.grant.accountId}, ${ctx.grant.workspaceId!},
          ${`session-${ctx.session.id}`}, 'prompt_send'
        )
        on conflict (session_id) do update set
          wake_revision = ${schema.sessionWorkflowWakeOutbox}.wake_revision + 1,
          reason = excluded.reason,
          updated_at = now()
      `);
    });
    expect(await wakeRow(ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      wakeRevision: 2,
      deliveredRevision: 0,
      controlRevision: 1,
      reason: "prompt_send",
    });
    expect(
      (await claimPendingSessionWorkflowWakes(client.db, 1000)).find(
        (entry) => entry.sessionId === ctx.session.id,
      ),
    ).toMatchObject({ interruptionRequested: true });
  });
});
