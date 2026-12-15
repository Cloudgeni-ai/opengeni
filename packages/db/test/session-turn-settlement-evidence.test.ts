import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createSessionGoal,
  getSessionGoal,
  initializeSessionStartAtomically,
  submitHumanPromptInTransaction,
  type ApplySessionTurnSettlementInput,
  withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";
import { fromPostgresLosslessJson } from "../src/lossless-json";
import * as schema from "../src/schema";
import { and, desc, eq } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(30_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-turn-settlement-evidence");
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
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Session settlement evidence test",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Session settlement evidence test",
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
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    attemptId,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`could not claim fixture: ${claim.reason}`);
  return { grant, session, turn: claim.turn, attemptId };
}

async function persistedTurnEvent(
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<Record<string, unknown>> {
  const [event] = await withWorkspaceRls(client.db, workspaceId, (db) =>
    db
      .select({
        payload: schema.sessionEvents.payload,
        payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
      })
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, workspaceId),
          eq(schema.sessionEvents.sessionId, sessionId),
          eq(schema.sessionEvents.turnId, turnId),
          eq(schema.sessionEvents.type, "turn.completed"),
        ),
      )
      .orderBy(desc(schema.sessionEvents.sequence))
      .limit(1),
  );
  const payload = event ? fromPostgresLosslessJson(event.payload, event.payloadCodecVersion) : null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("settled turn event payload is missing");
  }
  return payload as Record<string, unknown>;
}

const largeOutput = "output-😀".repeat(40_000);
// What migration 1497 attaches to a terminal event of a turn that charged nothing.
const ZERO_TURN_USAGE = {
  creditsMicros: 0,
  tokens: { input: 0, output: 0 },
  breakdown: { model: 0, webSearch: 0, imageGeneration: 0, other: 0 },
};

function settlementInput(
  fixtureValue: Awaited<ReturnType<typeof fixture>>,
  event: ApplySessionTurnSettlementInput["events"][number],
): ApplySessionTurnSettlementInput {
  return {
    sessionId: fixtureValue.session.id,
    turnId: fixtureValue.turn.id,
    triggerEventId: fixtureValue.turn.triggerEventId,
    attemptId: fixtureValue.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [event],
  };
}

describe("atomic turn settlement retained-output evidence", () => {
  test("allowance refusal and goal pause commit once without consuming continuation budget", async () => {
    const value = await fixture();
    const goal = await createSessionGoal(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.session.id,
      text: "Finish within the allowance",
      createdBy: "api",
    });
    const refusal = {
      code: "allowance_exhausted",
      scope: "member",
      subjectId: "frozen-human",
      resetsAt: "2026-10-01T00:00:00.000Z",
      message: "The member usage allowance is exhausted.",
    };
    const input = {
      ...settlementInput(value, {
        type: "turn.completed",
        payload: { output: "", segmentLimit: "budget_exhausted", ...refusal },
      }),
      events: [
        { type: "usage.exhausted" as const, payload: refusal },
        {
          type: "turn.completed" as const,
          payload: { output: "", segmentLimit: "budget_exhausted", ...refusal },
        },
        { type: "session.status.changed" as const, payload: { status: "idle" } },
      ],
      allowanceGoalPause: { rationale: refusal.message },
    };
    const settled = await applySessionTurnSettlement(client.db, value.grant.workspaceId!, input);
    expect(settled.action).toBe("settled");
    if (settled.action !== "settled") throw new Error("allowance settlement failed");
    expect(settled.events.map((event) => event.type)).toContain("usage.exhausted");
    expect(settled.events.filter((event) => event.type === "goal.paused")).toHaveLength(1);
    expect(settled.events.find((event) => event.type === "goal.paused")?.payload).toMatchObject({
      reason: "allowance",
    });
    expect(
      await getSessionGoal(client.db, value.grant.workspaceId!, value.session.id),
    ).toMatchObject({
      status: "paused",
      pausedReason: "allowance",
      autoContinuations: goal.autoContinuations,
      version: goal.version + 1,
    });
    expect(
      await persistedTurnEvent(value.grant.workspaceId!, value.session.id, value.turn.id),
    ).toMatchObject(refusal);
    expect(
      (await applySessionTurnSettlement(client.db, value.grant.workspaceId!, input)).action,
    ).toBe("stale");
    expect(
      await getSessionGoal(client.db, value.grant.workspaceId!, value.session.id),
    ).toMatchObject({
      version: goal.version + 1,
    });
  });

  test("preserves exact canonical output while a valid receipt serves bounded projections", async () => {
    const value = await fixture();
    const artifactId = crypto.randomUUID();
    const evidence = {
      available: true as const,
      artifactId,
      kind: "assistant_completion" as const,
      contentType: "text/plain",
      originalBytes: 5_000_000,
      sha256: "a".repeat(64),
      retainedAt: new Date().toISOString(),
      retention: { policy: "workspace_file" as const, expiresAt: null },
      retrieval: {
        method: "GET" as const,
        path: `/v1/workspaces/${value.grant.workspaceId}/artifacts/${artifactId}/content`,
        acceptRanges: "bytes" as const,
        maxRangeBytes: 1024 * 1024,
      },
    };

    const settled = await applySessionTurnSettlement(
      client.db,
      value.grant.workspaceId!,
      settlementInput(value, {
        type: "turn.completed",
        payload: { output: largeOutput },
        retainedOutputEvidence: evidence,
      }),
    );
    expect(settled.action).toBe("settled");

    const payload = await persistedTurnEvent(
      value.grant.workspaceId!,
      value.session.id,
      value.turn.id,
    );
    expect(payload).toEqual({ output: largeOutput, usage: ZERO_TURN_USAGE });
  });

  test("fails closed for malformed retained-output evidence", async () => {
    const value = await fixture();
    const settled = await applySessionTurnSettlement(
      client.db,
      value.grant.workspaceId!,
      settlementInput(value, {
        type: "turn.completed",
        payload: { output: largeOutput },
        retainedOutputEvidence: {
          available: true,
          artifactId: "not-an-artifact-id",
          kind: "assistant_completion",
        },
      }),
    );
    expect(settled.action).toBe("settled");

    const payload = await persistedTurnEvent(
      value.grant.workspaceId!,
      value.session.id,
      value.turn.id,
    );
    expect(payload).toEqual({ output: largeOutput, usage: ZERO_TURN_USAGE });
  });

  test("keeps ordinary no-evidence settlement behavior unchanged", async () => {
    const value = await fixture();
    const settled = await applySessionTurnSettlement(
      client.db,
      value.grant.workspaceId!,
      settlementInput(value, {
        type: "turn.completed",
        payload: { output: largeOutput },
      }),
    );
    expect(settled.action).toBe("settled");

    const payload = await persistedTurnEvent(
      value.grant.workspaceId!,
      value.session.id,
      value.turn.id,
    );
    expect(payload).toEqual({ output: largeOutput, usage: ZERO_TURN_USAGE });
  });

  test("a turn stopped for failing tool calls pauses the goal unless a prompt is already waiting", async () => {
    const notice =
      "Opengeni stopped this turn because the model kept calling the sandbox file publish tool and it failed 10 times in a row.";
    const settle = async (value: Awaited<ReturnType<typeof fixture>>) =>
      await applySessionTurnSettlement(client.db, value.grant.workspaceId!, {
        ...settlementInput(value, { type: "turn.completed", payload: { output: notice } }),
        allowanceGoalPause: { reason: "continuation_failed", rationale: notice },
      });
    const goalOf = async (value: Awaited<ReturnType<typeof fixture>>) => {
      await createSessionGoal(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        text: "Publish the report",
        createdBy: "api",
      });
    };

    const stopped = await fixture();
    await goalOf(stopped);
    const settled = await settle(stopped);
    expect(settled.action).toBe("settled");
    if (settled.action !== "settled") throw new Error("settlement failed");
    expect(settled.events.find((event) => event.type === "goal.paused")?.payload).toMatchObject({
      actor: "system",
      reason: "continuation_failed",
      rationale: notice,
    });
    expect(
      await getSessionGoal(client.db, stopped.grant.workspaceId!, stopped.session.id),
    ).toMatchObject({ status: "paused", pausedReason: "continuation_failed" });

    // A prompt sent during the turn would have resumed the pause; the goal
    // continues under it instead.
    const prompted = await fixture();
    await goalOf(prompted);
    const grant = {
      accountId: prompted.grant.accountId,
      workspaceId: prompted.grant.workspaceId!,
      subjectId: prompted.grant.subjectId,
    };
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      grant.workspaceId,
      grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            ...grant,
            sessionId: prompted.session.id,
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Try a different file.",
            resources: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
        ),
    );
    const settledWithPrompt = await settle(prompted);
    expect(settledWithPrompt.action).toBe("settled");
    if (settledWithPrompt.action !== "settled") throw new Error("settlement failed");
    expect(settledWithPrompt.events.filter((event) => event.type === "goal.paused")).toEqual([]);
    expect(
      await getSessionGoal(client.db, prompted.grant.workspaceId!, prompted.session.id),
    ).toMatchObject({ status: "active" });
  });
});
