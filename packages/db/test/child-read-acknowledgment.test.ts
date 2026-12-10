import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { MEANINGFUL_SESSION_EVENT_TYPES } from "../src/session-meaningful-events";
import {
  LOSSLESS_CONTENT_WRITER_APPLICATION_NAME,
  toPostgresLosslessJson,
} from "../src/lossless-json";
import * as schema from "../src/schema";
import {
  acknowledgeConsumedChildEvents,
  appendSessionEvents,
  appendSessionHistoryItems,
  reconcileHistoricalChildReadAcknowledgments,
  removeWorkspaceMember,
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  settleRetainedProcess,
  adoptConnectedMachineSessionBackgroundCommand,
  adoptManagedSessionBackgroundCommand,
  settleConnectedMachineSessionBackgroundCommand,
  waitForSessionInputWithEvent,
  settleSessionInputWait,
  childFailedTurnDedupeKey,
  claimPendingSessionSystemUpdateOutbox,
  claimSessionWorkForAttempt,
  configureChildLifecycleNotices,
  createDb,
  createRig,
  createSession,
  ensureManagedAccessForUserWithOrganizationMemberships,
  failSessionWorkBeforeAttemptClaim,
  getSessionForSubject,
  getSessionHistoryItems,
  grantWorkspaceAccess,
  initializeSessionStartAtomically,
  listSessionsForSubject,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  materializeGoalContinuation,
  mutateSessionControlInTransaction,
  recordSessionGoalProgressWithEvent,
  recoverSessionWorkFailedBeforeAttemptClaim,
  recordConsumedChildAnswers,
  registerDbBinding,
  sessionSystemUpdateOutboxKindPayload,
  setSessionAttention,
  settleSessionIdleWithParentOutbox,
  withWorkspaceSessionActivityRls,
} from "../src/index";
import { enqueueSessionTurnForTest } from "../src/session-turn-fixtures";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("child-read-acknowledgment");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  configureChildLifecycleNotices({ enabled: true });
}, 180_000);

afterAll(async () => {
  configureChildLifecycleNotices({ enabled: false });
  await client?.close();
  await shared?.release();
}, 60_000);

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function managedWorkspaceWithPersonalRig(): Promise<{
  grant: Grant;
  rigId: string;
}> {
  const userId = `child-read-personal-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const provisioned = await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Child read personal-resource owner",
  });
  const membership = provisioned.organizationMemberships[0];
  if (!membership?.personalWorkspaceId) {
    throw new Error("managed human provisioned without a personal workspace");
  }
  const sharedGrant = provisioned.accessContext.workspaceGrants.find(
    (candidate) =>
      candidate.accountId === membership.organizationId &&
      candidate.workspaceId !== membership.personalWorkspaceId,
  );
  if (!sharedGrant?.workspaceId) {
    throw new Error("managed human provisioned without a shared workspace");
  }
  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (
      ${membership.organizationId}, 1, ${"e".repeat(64)}, ${"f".repeat(64)},
      'child-read-acknowledgment'
    ) on conflict (account_id) do nothing`;
  const rig = await createRig(client.db, {
    accountId: membership.organizationId,
    workspaceId: membership.personalWorkspaceId,
    scope: "user",
    subjectId,
    name: `child-read-personal-${crypto.randomUUID()}`,
    initialVersion: { setupScript: "echo personal-resource-test" },
  });
  return {
    grant: {
      accountId: membership.organizationId,
      workspaceId: sharedGrant.workspaceId,
      subjectId,
    },
    rigId: rig.id,
  };
}

async function workspace(): Promise<Grant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "child-read-acknowledgment",
    accountExternalId: `account-${suffix}`,
    accountName: "Child read acknowledgment",
    workspaceExternalSource: "child-read-acknowledgment",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Child read acknowledgment",
    subjectId: `user:owner-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

/** A second member of the same workspace, so per-viewer isolation is testable. */
async function member(grant: Grant, control = false): Promise<string> {
  const subjectId = `user:other-${crypto.randomUUID()}`;
  await grantWorkspaceAccess(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId,
    permissions: control ? ["sessions:read", "sessions:control"] : ["sessions:read"],
  });
  return subjectId;
}

async function startSession(
  grant: Grant,
  input: {
    parent?: Started;
    goal?: boolean;
    message: string;
    personalRigId?: string;
    personalMode?: "once" | "session" | "always";
  },
) {
  const [personalRigVersion] = input.personalRigId
    ? await shared.admin<Array<{ id: string }>>`
        select id from rig_versions where account_id = ${grant.accountId}
          and rig_id = ${input.personalRigId} and active`
    : [];
  if (input.personalRigId && !personalRigVersion)
    throw new Error("personal Rig has no active version");
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    ...(input.parent
      ? {
          parentSessionId: input.parent.session.id,
          createdByActor: {
            type: "agent_attempt" as const,
            attemptId: input.parent.attemptId,
            sessionId: input.parent.session.id,
            turnId: input.parent.turn.id,
            executionGeneration: input.parent.turn.executionGeneration,
          },
        }
      : {}),
    initialMessage: input.message,
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    ...(input.personalRigId
      ? {
          subjectId: grant.subjectId,
          rigId: input.personalRigId,
          rigVersionId: personalRigVersion!.id,
          initialPersonalResourceAttachmentIntent: {
            mode: input.personalMode ?? ("session" as const),
            workspaceSharedAcknowledged: true,
            sharedOutputWarningVersion: 1 as const,
          },
        }
      : {}),
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: input.goal
      ? { text: "Orchestrate the workers", mutationPolicy: "preserve_intent" }
      : null,
  });
  const claimed = await claim(grant, session.id);
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  return { session, turn: claimed.turn, attemptId: claimed.attemptId };
}

type Started = Awaited<ReturnType<typeof startSession>>;

async function waitForCommands(grant: Grant, started: Started) {
  await waitForSessionInputWithEvent(client.db, grant.workspaceId, started.session.id, {
    reason: "waiting for commands",
    timeoutSeconds: 600,
    command: {
      accountId: grant.accountId,
      actor: {
        type: "agent_attempt",
        sessionId: started.session.id,
        turnId: started.turn.id,
        attemptId: started.attemptId,
        executionGeneration: started.turn.executionGeneration,
      },
      operationKey: crypto.randomUUID(),
    },
  });
}

async function claim(grant: Grant, sessionId: string) {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  return { ...claimed, attemptId };
}

async function settle(
  grant: Grant,
  started: Started,
  status: "completed" | "failed",
  output = "Test answer",
): Promise<void> {
  const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
    sessionId: started.session.id,
    turnId: started.turn.id,
    triggerEventId: started.turn.triggerEventId,
    attemptId: started.attemptId,
    turnStatus: status,
    sessionStatus: status === "completed" ? "idle" : "failed",
    activeTurnId: null,
    events: [
      status === "completed"
        ? { type: "turn.completed" as const, payload: { output } }
        : { type: "turn.failed" as const, payload: { error: "test failure" } },
    ],
  });
  expect(settled.action).toBe("settled");
  if (status === "completed") {
    // The idle boundary, not turn settlement, is what enqueues this session's
    // `child_terminal_result` for its parent.
    await settleSessionIdleWithParentOutbox(client.db, grant.workspaceId, started.session.id);
  }
}

const settleIdle = (grant: Grant, started: Started) => settle(grant, started, "completed");
const settleFailed = (grant: Grant, started: Started) => settle(grant, started, "failed");

/**
 * What the worker's outbox delivery loop does: claim every committed child
 * lifecycle row and turn the ones aimed at `targetSessionId` into pending
 * machine input on that parent.
 */
async function deliverOutboxTo(targetSessionId: string, db = client.db): Promise<number> {
  const rows = await claimPendingSessionSystemUpdateOutbox(db, 1_000);
  let delivered = 0;
  for (const row of rows) {
    if (row.targetSessionId !== targetSessionId) continue;
    await addSessionSystemUpdateWithSourceMutation(
      db,
      {
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        sessionId: row.targetSessionId,
        ...sessionSystemUpdateOutboxKindPayload(row),
        classification: row.classification,
        sourceId: row.sourceId,
        dedupeKey: row.dedupeKey,
        summary: row.summary,
        lineage: row.lineage,
        personalConnectionDelegations: row.personalConnectionDelegations,
        xaiProviderAccountAuthoritySnapshot: row.xaiProviderAccountAuthoritySnapshot,
      },
      async (tx) => {
        await markSessionSystemUpdateOutboxDeliveredInTransaction(tx, row);
      },
    );
    delivered += 1;
  }
  return delivered;
}

function materialize(grant: Grant, sessionId: string) {
  return materializeGoalContinuation(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    workflowId: `session-${sessionId}`,
    defaultMaxAutoContinuations: null,
    budgetBlocked: null,
    policy: {
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard" as const,
      tools: [],
      sandboxBackend: "none",
    },
    prompt: (goal, count) => `continue ${goal.text} (${count})`,
  });
}

type PinRow = {
  acknowledged_sequence: number;
  attention_version: number;
  pinned: boolean;
  version: number;
  archived: boolean;
};

async function pinRow(subjectId: string, sessionId: string): Promise<PinRow | null> {
  const rows = await shared.admin<PinRow[]>`
    select acknowledged_sequence, attention_version, pinned, version, archived
    from session_pins
    where subject_id = ${subjectId} and session_id = ${sessionId}`;
  return rows[0] ?? null;
}

async function pinRowCount(sessionId: string): Promise<number> {
  const [row] = await shared.admin<Array<{ count: number }>>`
    select count(*)::int as count from session_pins where session_id = ${sessionId}`;
  return row!.count;
}

async function lastSequence(sessionId: string): Promise<number> {
  // Event appends advance only the cursor row; sessions.last_sequence is a
  // compatibility column written by explicit session-state writers.
  const [row] = await shared.admin<Array<{ last_sequence: number }>>`
    select last_sequence from session_event_cursors where session_id = ${sessionId}`;
  return row!.last_sequence;
}

async function lastMeaningfulSequence(sessionId: string): Promise<number> {
  const [row] = await shared.admin<Array<{ sequence: number }>>`
    select coalesce(max(sequence), 0)::int as sequence from session_events
    where session_id = ${sessionId} and type = any(${[...MEANINGFUL_SESSION_EVENT_TYPES]})
      and duplicate_of_event_id is null and (turn_association is null or turn_association = 'current')
      and (type <> 'turn.completed' or not (payload ?| array['maintenance', 'segmentLimit']))`;
  return row!.sequence;
}

/** A direct human pause of one session, which notices its parent. */
async function pauseSession(grant: Grant, sessionId: string): Promise<void> {
  await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        action: "pause",
      }),
    ),
  );
}

/** A queued ordinary human prompt on an idle parent. */
async function enqueueHumanTurn(grant: Grant, sessionId: string): Promise<void> {
  await enqueueSessionTurnForTest(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    triggerEventId: crypto.randomUUID(),
    temporalWorkflowId: `session-${sessionId}`,
    source: "user",
    prompt: "keep going",
    resources: [],
    tools: [],
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    metadata: {},
    initiator: { kind: "subject", subjectId: grant.subjectId },
  });
}

async function recordHistoricalResult(
  grant: Grant,
  parent: Started,
  child: Started,
  answer = "Test answer",
) {
  const sequence = await lastMeaningfulSequence(child.session.id);
  const id = crypto.randomUUID();
  await appendSessionEvents(client.db, grant.workspaceId, parent.session.id, [
    {
      type: "agent.toolCall.created",
      turnId: parent.turn.id,
      turnAssociation: "current",
      payload: {
        id,
        name: "opengeni__session_events",
        arguments: JSON.stringify({ sessionId: child.session.id, view: "results" }),
      },
    },
    {
      type: "agent.toolCall.output",
      turnId: parent.turn.id,
      turnAssociation: "current",
      payload: {
        id,
        output: {
          view: "results",
          sourceExact: true,
          events: [{ sequence, type: "turn.completed", text: answer }],
        },
      },
    },
  ]);
  return { workspaceId: grant.workspaceId, parentSessionId: parent.session.id, apply: true };
}

describe("child read acknowledgment on parent consumption", () => {
  test("Code Mode whole-answer acknowledgment probes only the recorded child event under a generic plan", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "Parent" });
    const child = await startSession(grant, { parent, message: "Child" });
    const output = 'A verified answer with a "quote".';
    await settle(grant, child, "completed", output);
    const [answer] = await shared.admin<{ sequence: number }[]>`
      select sequence from session_events where session_id = ${child.session.id}
        and type = 'turn.completed'`;
    const identity = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: parent.session.id,
      turnId: parent.turn.id,
    };
    expect(
      await recordConsumedChildAnswers(client.db, {
        ...identity,
        attemptId: parent.attemptId,
        executionGeneration: parent.turn.executionGeneration,
        via: "codemode",
        children: [{ sessionId: child.session.id, sequences: [answer!.sequence] }],
      }),
    ).toEqual({ recorded: 1 });
    expect(
      await appendSessionHistoryItems(client.db, {
        ...identity,
        expectedAttemptId: parent.attemptId,
        expectedExecutionGeneration: parent.turn.executionGeneration,
        items: [
          {
            position: 1,
            item: {
              type: "function_call_result",
              callId: "read-child",
              output: JSON.stringify({ output }),
            },
          },
        ],
      }),
    ).toBeTrue();
    await shared.admin`
      insert into session_events (account_id, workspace_id, session_id, sequence, type, payload, occurred_at)
      select ${grant.accountId}, ${grant.workspaceId}, ${child.session.id}, n + cursor.last_sequence,
        'turn.completed', jsonb_build_object('output', 'unrelated answer ' || n), now()
      from generate_series(1, 5000) fixture(n)
      cross join session_event_cursors cursor where cursor.session_id = ${child.session.id}`;
    await shared.admin`analyze session_events`;
    const connection = postgres(shared.appUrl, {
      max: 1,
      connection: { application_name: LOSSLESS_CONTENT_WRITER_APPLICATION_NAME },
    });
    const lookups: string[] = [];
    const generic = drizzle(connection, {
      schema,
      logger: {
        logQuery(query) {
          if (query.startsWith("with turn as (") && query.includes("session_events answer")) {
            lookups.push(query);
          }
        },
      },
    });
    registerDbBinding(generic, { rlsStrategy: "force" });
    try {
      await generic.execute(sql`set plan_cache_mode = force_generic_plan`);
      const [mode] = await generic.execute<{ plan_cache_mode: string }>(sql`show plan_cache_mode`);
      expect(mode?.plan_cache_mode).toBe("force_generic_plan");
      const settled = await applySessionTurnSettlement(generic, grant.workspaceId, {
        ...identity,
        attemptId: parent.attemptId,
        triggerEventId: parent.turn.triggerEventId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: { output: "Parent is done" } }],
      });
      expect(settled.action).toBe("settled");
      expect(await deliverOutboxTo(parent.session.id, generic)).toBe(1);
      const [update] = await shared.admin<{ state: string }[]>`
        select state from session_system_updates where session_id = ${parent.session.id}
          and kind = 'child_terminal_result' and source_id = ${child.session.id}`;
      expect(update?.state).toBe("superseded");
      expect(lookups).toHaveLength(1);
      type Plan = {
        Alias?: string;
        "Relation Name"?: string;
        "Index Cond"?: string;
        Plans?: Plan[];
      };
      const [explain] = await withWorkspaceSessionActivityRls(generic, grant.workspaceId, (tx) =>
        tx.execute<{ "QUERY PLAN": { Plan: Plan }[] }>(
          sql.raw(`explain (generic_plan, format json) ${lookups[0]}`),
        ),
      );
      function findAnswer(plan: Plan): Plan | undefined {
        if (plan.Alias === "answer" && plan["Relation Name"] === "session_events") return plan;
        return plan.Plans?.map(findAnswer).find(Boolean);
      }
      const answerPlan = findAnswer(explain!["QUERY PLAN"][0]!.Plan);
      expect(answerPlan?.["Index Cond"]).toMatch(/session_id\s*=/);
      expect(answerPlan?.["Index Cond"]).toMatch(/sequence\s*=/);
    } finally {
      await connection.end();
    }
  });

  test.each([
    ["NUL", "Answer\u0000tail"],
    ["lone surrogate", "Answer\ud800tail"],
    ["literal marker", toPostgresLosslessJson("literal\u0000marker") as string],
  ])(
    "%s lifecycle evidence delivers logical content and historical reads compare logical rows",
    async (_label, answer) => {
      const grant = await workspace();
      const parent = await startSession(grant, { message: "parent" });
      const child = await startSession(grant, { parent, message: "child" });
      const legacySequence =
        _label === "literal marker" ? (await lastSequence(child.session.id)) + 1 : null;
      if (legacySequence !== null) {
        await shared.admin`insert into session_events(account_id,workspace_id,session_id,sequence,type,payload,payload_codec_version)
        values(${grant.accountId},${grant.workspaceId},${child.session.id},${legacySequence},'agent.message.completed',
          jsonb_build_object('text',${answer}::text),null)`;
      }
      await settle(grant, child, "completed", answer);
      const sequence = await lastMeaningfulSequence(child.session.id);
      await deliverOutboxTo(parent.session.id);
      await settleIdle(grant, parent);
      await enqueueHumanTurn(grant, parent.session.id);
      const parentClaim = await claim(grant, parent.session.id);
      expect(parentClaim.action).toBe("claimed");
      // The untruncated final answer is itself the consumption evidence.
      expect((await pinRow(grant.subjectId, child.session.id))?.acknowledged_sequence).toBe(
        sequence,
      );
      const history = await getSessionHistoryItems(client.db, grant.workspaceId, parent.session.id);
      const batch = history
        .map(({ item }) => item.content)
        .find(
          (content) =>
            typeof content === "string" &&
            content.includes(child.session.id) &&
            content.includes("finalAnswer"),
        );
      if (typeof batch !== "string") throw new Error("claimed lifecycle history missing");
      const updates = JSON.parse(batch.slice(batch.indexOf("{"))).updates as Array<{
        payload: {
          childSessionId?: string;
          childEventEvidence?: unknown;
          finalAnswer?: { sequence: number; text: string; truncated: boolean };
        };
      }>;
      const result = updates.find(
        (update) => update.payload.childSessionId === child.session.id,
      )?.payload;
      expect(result?.finalAnswer).toMatchObject({ sequence, text: answer, truncated: false });
      // No second copy of the answer rides along as lifecycle evidence.
      expect(result).not.toHaveProperty("childEventEvidence");
      if (legacySequence !== null) {
        // The null-version legacy row is older than the answer and was not
        // decoded into it.
        expect(legacySequence).toBeLessThan(sequence);
      }

      // A separate child proves historical reconciliation independently of the
      // already-acknowledged lifecycle child, including each row's own codec.
      if (parentClaim.action !== "claimed") throw new Error("parent was not claimed");
      const currentParent = {
        session: parent.session,
        turn: parentClaim.turn,
        attemptId: parentClaim.attemptId,
      };
      const historicalChild = await startSession(grant, {
        parent: currentParent,
        message: "historical child",
      });
      await settle(grant, historicalChild, "completed", answer);
      const input = await recordHistoricalResult(grant, currentParent, historicalChild, answer);
      expect(await pinRow(grant.subjectId, historicalChild.session.id)).toBeNull();
      expect(
        (await reconcileHistoricalChildReadAcknowledgments(client.db, input)).provenEvents,
      ).toBe(1);
      expect(
        (await pinRow(grant.subjectId, historicalChild.session.id))?.acknowledged_sequence,
      ).toBe(await lastMeaningfulSequence(historicalChild.session.id));
    },
  );

  test("a terminal result without an answer keeps literal legacy lifecycle evidence", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    const literal = toPostgresLosslessJson("literal\u0000marker") as string;
    const legacySequence = (await lastSequence(child.session.id)) + 1;
    await shared.admin`insert into session_events(account_id,workspace_id,session_id,sequence,type,payload,payload_codec_version)
      values(${grant.accountId},${grant.workspaceId},${child.session.id},${legacySequence},'agent.message.completed',
        jsonb_build_object('text',${literal}::text),null)`;
    await settleFailed(grant, child);
    await deliverOutboxTo(parent.session.id);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");
    const history = await getSessionHistoryItems(client.db, grant.workspaceId, parent.session.id);
    const batch = history
      .map(({ item }) => item.content)
      .find(
        (content) =>
          typeof content === "string" &&
          content.includes(child.session.id) &&
          content.includes("childEventEvidence"),
      );
    if (typeof batch !== "string") throw new Error("claimed lifecycle history missing");
    const updates = JSON.parse(batch.slice(batch.indexOf("{"))).updates as Array<{
      payload: {
        childSessionId?: string;
        finalAnswer?: unknown;
        childEventEvidence?: Array<{ sequence: number; payload: { text?: string } }>;
      };
    }>;
    const payload = updates.find(
      (update) => update.payload.childSessionId === child.session.id,
    )?.payload;
    expect(payload).not.toHaveProperty("finalAnswer");
    expect(
      payload?.childEventEvidence?.find((event) => event.sequence === legacySequence)?.payload.text,
    ).toBe(literal);
  });

  test("historical null-version marker literals are never decoded as versioned source content", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "legacy child" });
    const answer = toPostgresLosslessJson("literal\u0000marker") as string;
    // Seed one literal historical event in the disposable database. NULL is
    // deliberate old-writer provenance, not inferred from the marker's shape.
    await shared.admin`insert into session_events(account_id,workspace_id,session_id,sequence,type,payload,payload_codec_version)
      select ${grant.accountId},${grant.workspaceId},${child.session.id},last_sequence+1,'turn.completed',
        jsonb_build_object('output',${answer}::text),null
      from session_event_cursors where session_id=${child.session.id}`;
    const input = await recordHistoricalResult(grant, parent, child, answer);
    expect((await reconcileHistoricalChildReadAcknowledgments(client.db, input)).provenEvents).toBe(
      1,
    );
    expect((await pinRow(grant.subjectId, child.session.id))?.acknowledged_sequence).toBe(
      await lastMeaningfulSequence(child.session.id),
    );
  });

  test("historical replay after membership removal cannot recreate the frozen human's personal rows", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    await settleIdle(grant, child);
    const input = await recordHistoricalResult(grant, parent, child);
    const actorSubjectId = `user:remover-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(client.db, {
      ...grant,
      subjectId: actorSubjectId,
      permissions: ["workspace:admin"],
    });
    expect(
      await removeWorkspaceMember(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        actorSubjectId,
        targetSubjectId: grant.subjectId,
      }),
    ).toBe(true);
    expect((await reconcileHistoricalChildReadAcknowledgments(client.db, input)).provenEvents).toBe(
      1,
    );
    expect(await pinRow(grant.subjectId, child.session.id)).toBeNull();
  });

  test("historical replay yields to concurrent removal's exclusive fence and remains blocked after removal", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    await settleIdle(grant, child);
    const input = await recordHistoricalResult(grant, parent, child);
    const actorSubjectId = `user:remover-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(client.db, {
      ...grant,
      subjectId: actorSubjectId,
      permissions: ["workspace:admin"],
    });
    // Keep the actual canonical removal transaction uncommitted while repair
    // runs. Its exclusive personal-state fence must make repair a clean no-op.
    await client.db.transaction(async (tx) => {
      expect(
        await removeWorkspaceMember(tx as unknown as typeof client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          actorSubjectId,
          targetSubjectId: grant.subjectId,
        }),
      ).toBe(true);
      expect(
        (await reconcileHistoricalChildReadAcknowledgments(client.db, input)).provenEvents,
      ).toBe(1);
      expect(await pinRow(grant.subjectId, child.session.id)).toBeNull();
    });
    await reconcileHistoricalChildReadAcknowledgments(client.db, input);
    expect(await pinRow(grant.subjectId, child.session.id)).toBeNull();
  });

  test("historical replay accepts the still-active exact Personal owner without a workspace membership row", async () => {
    const userId = `personal-history-${crypto.randomUUID()}`;
    const provisioned = await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Personal history owner",
    });
    const membership = provisioned.organizationMemberships[0]!;
    if (!membership.personalWorkspaceId) throw new Error("Personal owner fixture missing pointer");
    const grant: Grant = {
      accountId: membership.organizationId,
      workspaceId: membership.personalWorkspaceId,
      subjectId: `user:${userId}`,
    };
    await shared.admin`insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${grant.accountId}, 1, ${"a".repeat(64)}, ${"b".repeat(64)}, 'historical-read-test')
      on conflict (account_id) do nothing`;
    // An owner whose Personal workspace predates its row (the 1232 backfill has
    // not reached it yet) is still accepted through the pointer.
    await shared.admin`delete from workspace_memberships
      where workspace_id=${grant.workspaceId} and subject_id=${grant.subjectId}`;
    const [row] = await shared.admin`select count(*)::int as count from workspace_memberships
      where workspace_id=${grant.workspaceId} and subject_id=${grant.subjectId}`;
    expect(row!.count).toBe(0);
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    await settleIdle(grant, child);
    const input = await recordHistoricalResult(grant, parent, child);
    expect((await reconcileHistoricalChildReadAcknowledgments(client.db, input)).provenEvents).toBe(
      1,
    );
    expect((await pinRow(grant.subjectId, child.session.id))?.acknowledged_sequence).toBe(
      await lastMeaningfulSequence(child.session.id),
    );
  });

  test("historical exact result receipts reconcile only their frozen human and default to dry-run", async () => {
    const grant = await workspace();
    const other = await member(grant);
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    await settleIdle(grant, child);
    const sequence = await lastMeaningfulSequence(child.session.id);
    const callId = crypto.randomUUID();
    await appendSessionEvents(client.db, grant.workspaceId, parent.session.id, [
      {
        type: "agent.toolCall.created",
        turnId: parent.turn.id,
        turnAssociation: "current",
        payload: {
          id: callId,
          name: "opengeni__session_events",
          arguments: JSON.stringify({ sessionId: child.session.id, view: "results" }),
        },
      },
      {
        type: "agent.toolCall.output",
        turnId: parent.turn.id,
        turnAssociation: "current",
        payload: {
          id: callId,
          output: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  view: "results",
                  sourceExact: true,
                  events: [{ sequence, type: "turn.completed", text: "Test answer" }],
                }),
              },
            ],
          },
        },
      },
    ]);
    const input = { workspaceId: grant.workspaceId, parentSessionId: parent.session.id };
    expect(await reconcileHistoricalChildReadAcknowledgments(client.db, input)).toMatchObject({
      provenEvents: 1,
      applied: false,
    });
    expect(await pinRow(grant.subjectId, child.session.id)).toBeNull();
    expect(
      await reconcileHistoricalChildReadAcknowledgments(client.db, { ...input, apply: true }),
    ).toMatchObject({ provenEvents: 1 });
    expect((await pinRow(grant.subjectId, child.session.id))?.acknowledged_sequence).toBe(sequence);
    expect(await pinRow(other, child.session.id)).toBeNull();
    await setSessionAttention(client.db, {
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      sessionId: child.session.id,
      unread: true,
    });
    await reconcileHistoricalChildReadAcknowledgments(client.db, { ...input, apply: true });
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(true);
  });
  test("completion, parent consumption, capture and late cleanup leave child and ancestors read", async () => {
    const grant = await workspace();
    const root = await startSession(grant, { message: "root" });
    const parent = await startSession(grant, { parent: root, message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "agent.message.completed", payload: { text: "Inspecting the implementation" } },
      { type: "goal.progress", payload: { text: "Validation in progress" } },
      { type: "agent.message.completed", payload: { text: "Tests have finished" } },
    ]);
    await settleIdle(grant, child);
    await deliverOutboxTo(parent.session.id);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");
    const consumed = await pinRow(grant.subjectId, child.session.id);
    expect(consumed?.acknowledged_sequence).toBe(await lastMeaningfulSequence(child.session.id));

    // Incident shape: result through 2141, status/capture/rejected late 2142-46,
    // then cleanup 2147 and 2148. None is new conversational content.
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "session.status.changed", payload: { status: "idle" } },
      { type: "workspace.revision.captured", payload: {} },
      ...Array.from({ length: 3 }, () => ({
        type: "turn.event.rejected_late" as const,
        payload: { originalType: "turn.completed", result: "stale result" },
      })),
      { type: "sandbox.box.terminated", payload: { reason: "idle_cleanup" } },
      { type: "sandbox.box.terminated", payload: { reason: "next_day_cleanup" } },
    ]);
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(false);
    expect(await pinRow(grant.subjectId, child.session.id)).toEqual(consumed);
    const before = await listSessionsForSubject(client.db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
    });
    const beforeCount = before.sessions.find((session) => session.id === root.session.id)!
      .treeStats!.unreadDescendants!;
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "agent.message.completed", payload: { text: "A substantive new answer" } },
    ]);
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(true);
    const after = await listSessionsForSubject(client.db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
    });
    expect(
      after.sessions.find((session) => session.id === root.session.id)!.treeStats!
        .unreadDescendants,
    ).toBe(beforeCount + 1);
  });

  test("a newer answer between notice creation and claim is not consumed", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    await settleIdle(grant, child);
    const noticeFrontier = await lastMeaningfulSequence(child.session.id);
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "agent.message.completed", payload: { text: "Not in the earlier notice" } },
    ]);
    await deliverOutboxTo(parent.session.id);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    await claim(grant, parent.session.id);
    expect((await pinRow(grant.subjectId, child.session.id))?.acknowledged_sequence).toBe(
      noticeFrontier,
    );
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(true);
  });

  test("complete final reads are cumulative; other reads require prefixes, a human and a direct child", async () => {
    const grant = await workspace();
    const other = await member(grant);
    const parent = await startSession(grant, { message: "parent" });
    const child = await startSession(grant, { parent, message: "child" });
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "agent.message.completed", payload: { text: "Earlier commentary" } },
      { type: "goal.progress", payload: { text: "Earlier progress" } },
    ]);
    await settleIdle(grant, child);
    const first = await lastMeaningfulSequence(child.session.id);
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "agent.message.completed", payload: { text: "Second answer" } },
      { type: "sandbox.box.terminated", payload: {} },
    ]);
    const second = await lastMeaningfulSequence(child.session.id);
    const read = (
      sequences: number[],
      subjectId: string | null = grant.subjectId,
      sessionId = parent.session.id,
    ) =>
      acknowledgeConsumedChildEvents(client.db, {
        workspaceId: grant.workspaceId,
        sessionId,
        subjectId,
        children: [{ sessionId: child.session.id, sequences }],
      });
    await read([await lastSequence(child.session.id)]); // cleanup/status-only
    expect(await pinRow(grant.subjectId, child.session.id)).toBeNull();
    await read([first, second], null);
    await read([first, second], grant.subjectId, child.session.id);
    expect(await pinRow(grant.subjectId, child.session.id)).toBeNull();
    await read([second]); // tail read cannot clear the first answer
    expect((await pinRow(grant.subjectId, child.session.id))!.acknowledged_sequence).toBeLessThan(
      first,
    );
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(true);
    await read([first]); // complete final summarizes prior commentary/progress
    expect((await pinRow(grant.subjectId, child.session.id))!.acknowledged_sequence).toBe(first);
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(true); // the genuinely newer answer is still unseen
    await read([second]);
    expect((await pinRow(grant.subjectId, child.session.id))!.acknowledged_sequence).toBe(second);
    expect(await pinRow(other, child.session.id)).toBeNull();

    await setSessionAttention(client.db, {
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      sessionId: child.session.id,
      unread: true,
    });
    await read([first, second]);
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(true);
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "sandbox.box.terminated", payload: {} },
    ]);
    await read([await lastSequence(child.session.id)]);
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(true); // newer housekeeping does not supersede explicit intent
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      { type: "agent.message.completed", payload: { text: "Third answer" } },
    ]);
    await read([await lastMeaningfulSequence(child.session.id)]);
    expect(
      (await getSessionForSubject(client.db, grant.workspaceId, child.session.id, grant.subjectId))
        ?.unread,
    ).toBe(false);
  });

  test("legacy bookkeeping-only sessions derive read without creating personal rows", async () => {
    const grant = await workspace();
    const session = await startSession(grant, { message: "work" });
    await appendSessionEvents(client.db, grant.workspaceId, session.session.id, [
      { type: "workspace.revision.captured", payload: {} },
      { type: "sandbox.box.terminated", payload: {} },
    ]);
    expect(
      (
        await getSessionForSubject(
          client.db,
          grant.workspaceId,
          session.session.id,
          grant.subjectId,
        )
      )?.unread,
    ).toBe(false);
    expect(await pinRow(grant.subjectId, session.session.id)).toBeNull();
  });

  test("a queued human turn that consumes a child terminal result acknowledges that child", async () => {
    const grant = await workspace();
    const other = await member(grant);
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);

    const childSequence = await lastMeaningfulSequence(child.session.id);
    expect(childSequence).toBeGreaterThan(0);
    const beforeClaim = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      grant.subjectId,
    );
    expect(beforeClaim?.unread).toBe(true);

    await enqueueHumanTurn(grant, parent.session.id);
    const claimed = await claim(grant, parent.session.id);
    expect(claimed.action).toBe("claimed");

    expect(await pinRow(grant.subjectId, child.session.id)).toMatchObject({
      acknowledged_sequence: childSequence,
      // The acknowledgment must NOT mint an optimistic revision: it publishes no
      // event a browser could learn from, so bumping this would silently stale
      // the version the rail holds and 409 the human's next attention click.
      attention_version: 0,
      // Acknowledging is not pinning and not archiving.
      pinned: false,
      version: 0,
      archived: false,
    });
    const afterClaim = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      grant.subjectId,
    );
    expect(afterClaim?.unread).toBe(false);

    // (a) Only the turn's initiating human is acknowledged.
    expect(await pinRow(other, child.session.id)).toBeNull();
    const forOther = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      other,
    );
    expect(forOther?.unread).toBe(true);

    // (b) A further child event makes it unread again with no special handling.
    await enqueueHumanTurn(grant, child.session.id);
    const reclaimed = await claim(grant, child.session.id);
    if (reclaimed.action !== "claimed") throw new Error("child turn was not reclaimed");
    await settleIdle(grant, {
      session: child.session,
      turn: reclaimed.turn,
      attemptId: reclaimed.attemptId,
    });
    expect(await lastSequence(child.session.id)).toBeGreaterThan(childSequence);
    const reopened = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      grant.subjectId,
    );
    expect(reopened?.unread).toBe(true);
  });

  test("a goal continuation batch carrying a child notice acknowledges for the causal human", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, parent);
    expect((await materialize(grant, parent.session.id)).action).toBe("continue");
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);

    const childSequence = await lastMeaningfulSequence(child.session.id);
    const claimed = await claim(grant, parent.session.id);
    expect(claimed.action).toBe("claimed");
    expect(await pinRow(grant.subjectId, child.session.id)).toMatchObject({
      acknowledged_sequence: childSequence,
    });
  });

  test("a child result inherits its exact parent-turn human and admits session personal resources", async () => {
    const { grant, rigId } = await managedWorkspaceWithPersonalRig();
    const parent = await startSession(grant, {
      message: "orchestrate",
      personalRigId: rigId,
    });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);

    const [pendingUpdate] = await shared.admin<Array<{ id: string }>>`
      select id from session_system_updates
      where session_id = ${parent.session.id} and state = 'pending'`;
    if (!pendingUpdate) throw new Error("child result update was not pending");
    const failed = await failSessionWorkBeforeAttemptClaim(client.db, grant.workspaceId, {
      accountId: grant.accountId,
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
      admissionFailure: { disposition: "permanent", code: "claim_invariant" },
    });
    expect(failed.action).toBe("failed");
    const failedSequence = await lastSequence(parent.session.id);
    const [failureEvent] = await shared.admin<
      Array<{
        payload: {
          status: string;
          code: string;
          error: string;
          admissionFailure?: { disposition: string; code: string };
          failedSystemUpdateIds?: string[];
        };
        turnId: string | null;
      }>
    >`
      select payload, turn_id as "turnId"
      from session_events
      where session_id = ${parent.session.id}
        and sequence = ${failedSequence}`;
    expect(failureEvent).toEqual({
      payload: {
        status: "failed",
        code: "pre_claim_failure",
        error: "Agent turn admission failed before attempt claim.",
        admissionFailure: { disposition: "permanent", code: "claim_invariant" },
        failedSystemUpdateIds: [pendingUpdate.id],
      },
      turnId: null,
    });
    // Test-only fixture rewrite: simulate the immutable event shape emitted by
    // the worker version that produced the September 2026 incident. New writers
    // bind the exact failed set above; recovery must also prove the old set from
    // durable pending and terminal lifecycle history.
    await shared.admin`
      update session_events
      set payload = payload - 'failedSystemUpdateIds'
      where session_id = ${parent.session.id}
        and sequence = ${failedSequence}`;
    const recoveryOperationId = `child-read-recovery-${crypto.randomUUID()}`;
    expect(
      await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, {
        accountId: grant.accountId,
        sessionId: parent.session.id,
        workflowId: `session-${parent.session.id}`,
        operationId: `${recoveryOperationId}-wrong-set`,
        expectedFailureEventSequence: failedSequence,
        expectedLastSequence: failedSequence,
        failedUpdateIds: [crypto.randomUUID()],
      }),
    ).toEqual({ action: "stale", event: null });
    const recovered = await recoverSessionWorkFailedBeforeAttemptClaim(
      client.db,
      grant.workspaceId,
      {
        accountId: grant.accountId,
        sessionId: parent.session.id,
        workflowId: `session-${parent.session.id}`,
        operationId: recoveryOperationId,
        expectedFailureEventSequence: failedSequence,
        expectedLastSequence: failedSequence,
        failedUpdateIds: [pendingUpdate.id],
      },
    );
    expect(recovered).toMatchObject({
      action: "recovered",
      restoredUpdateIds: [pendingUpdate.id],
      event: {
        payload: {
          recoveredFailureEventSequence: failedSequence,
          recoveredLastSequence: failedSequence,
          restoredUpdateCount: 1,
          restoredUpdateIdsSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        },
      },
    });
    expect(
      await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, {
        accountId: grant.accountId,
        sessionId: parent.session.id,
        workflowId: `session-${parent.session.id}`,
        operationId: recoveryOperationId,
        expectedFailureEventSequence: failedSequence,
        expectedLastSequence: failedSequence,
        failedUpdateIds: [pendingUpdate.id],
      }),
    ).toMatchObject({ action: "already_recovered" });
    expect(
      await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, {
        accountId: grant.accountId,
        sessionId: parent.session.id,
        workflowId: `session-${parent.session.id}`,
        operationId: recoveryOperationId,
        expectedFailureEventSequence: failedSequence - 1,
        expectedLastSequence: failedSequence,
        failedUpdateIds: [pendingUpdate.id],
      }),
    ).toEqual({ action: "stale", event: null });
    expect(
      await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, {
        accountId: grant.accountId,
        sessionId: parent.session.id,
        workflowId: `session-${parent.session.id}`,
        operationId: recoveryOperationId,
        expectedFailureEventSequence: failedSequence,
        expectedLastSequence: failedSequence,
        failedUpdateIds: [crypto.randomUUID()],
      }),
    ).toEqual({ action: "stale", event: null });

    const claimed = await claim(grant, parent.session.id);
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("child result was not claimed");
    expect(claimed.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
    const [admission] = await shared.admin<Array<{ subjectId: string; resourceCount: number }>>`
        select
          initiating_human_subject_id as "subjectId",
          resource_count::int as "resourceCount"
        from session_attempt_personal_resource_admissions
        where attempt_id = ${claimed.attemptId}`;
    expect(admission).toEqual({ subjectId: grant.subjectId, resourceCount: 1 });
    expect(await pinRow(grant.subjectId, child.session.id)).toMatchObject({
      acknowledged_sequence: await lastMeaningfulSequence(child.session.id),
    });
  }, 240_000);

  test("pre-claim recovery refuses a nested session with parent-facing terminal truth", async () => {
    const grant = await workspace();
    const root = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent: root, message: "delegate" });
    const grandchild = await startSession(grant, { parent: child, message: "work" });
    await settleIdle(grant, grandchild);
    expect(await deliverOutboxTo(child.session.id)).toBe(1);
    await settleIdle(grant, child);

    const [pendingUpdate] = await shared.admin<Array<{ id: string }>>`
      select id from session_system_updates
      where session_id = ${child.session.id} and state = 'pending'`;
    if (!pendingUpdate) throw new Error("nested child result update was not pending");
    const failed = await failSessionWorkBeforeAttemptClaim(client.db, grant.workspaceId, {
      accountId: grant.accountId,
      sessionId: child.session.id,
      workflowId: `session-${child.session.id}`,
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
    });
    expect(failed.action).toBe("failed");
    const failedSequence = await lastSequence(child.session.id);
    expect(
      await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, {
        accountId: grant.accountId,
        sessionId: child.session.id,
        workflowId: `session-${child.session.id}`,
        operationId: `nested-recovery-${crypto.randomUUID()}`,
        expectedFailureEventSequence: failedSequence,
        expectedLastSequence: failedSequence,
        failedUpdateIds: [pendingUpdate.id],
      }),
    ).toEqual({ action: "stale", event: null });
  }, 240_000);

  test("pre-claim recovery does not depend on event appends advancing the sessions projection", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    const [pendingUpdate] = await shared.admin<Array<{ id: string }>>`
      select id from session_system_updates
      where session_id = ${parent.session.id} and state = 'pending'`;
    if (!pendingUpdate) throw new Error("child result update was not pending");
    const failed = await failSessionWorkBeforeAttemptClaim(client.db, grant.workspaceId, {
      accountId: grant.accountId,
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
    });
    expect(failed.action).toBe("failed");
    const [cursor] = await shared.admin<Array<{ last_sequence: number }>>`
      select last_sequence from session_event_cursors where session_id = ${parent.session.id}`;
    const failedSequence = cursor!.last_sequence;
    // The event cursor is the sequence authority; sessions.last_sequence and
    // updated_at are a compatibility projection event appends will stop
    // writing. Emulate that: the projection write the event trigger makes (a
    // nested trigger statement) leaves the session row unchanged.
    await shared.admin.unsafe(`
      create function test_skip_event_projection_write() returns trigger
      language plpgsql as $fn$
      begin
        if pg_trigger_depth() > 1 then return old; end if;
        return new;
      end $fn$;
      create trigger aaa_test_skip_event_projection_write before update on sessions
      for each row execute function test_skip_event_projection_write();
    `);
    try {
      const recovered = await recoverSessionWorkFailedBeforeAttemptClaim(
        client.db,
        grant.workspaceId,
        {
          accountId: grant.accountId,
          sessionId: parent.session.id,
          workflowId: `session-${parent.session.id}`,
          operationId: `projection-recovery-${crypto.randomUUID()}`,
          expectedFailureEventSequence: failedSequence,
          expectedLastSequence: failedSequence,
          failedUpdateIds: [pendingUpdate.id],
        },
      );
      expect(recovered).toMatchObject({
        action: "recovered",
        restoredUpdateIds: [pendingUpdate.id],
        event: { sequence: failedSequence + 1 },
      });
    } finally {
      await shared.admin.unsafe(`
        drop trigger aaa_test_skip_event_projection_write on sessions;
        drop function test_skip_event_projection_write();
      `);
    }
    const [row] = await shared.admin<Array<{ status: string; cursor: number }>>`
      select s.status, c.last_sequence as cursor from sessions s
      join session_event_cursors c on c.session_id = s.id where s.id = ${parent.session.id}`;
    expect(row).toEqual({ status: "queued", cursor: failedSequence + 1 });
  }, 240_000);

  test("child results from different causal humans are claimed in separate turns", async () => {
    const ownerGrant = await workspace();
    const otherGrant = {
      ...ownerGrant,
      subjectId: await member(ownerGrant, true),
    };
    const parent = await startSession(ownerGrant, { message: "orchestrate first" });
    const ownerChild = await startSession(ownerGrant, { parent, message: "owner work" });
    await settleIdle(ownerGrant, ownerChild);
    await settleIdle(ownerGrant, parent);

    await enqueueHumanTurn(otherGrant, parent.session.id);
    const otherParentClaim = await claim(otherGrant, parent.session.id);
    if (otherParentClaim.action !== "claimed") {
      throw new Error("second parent turn was not claimed");
    }
    const otherParent = {
      session: parent.session,
      turn: otherParentClaim.turn,
      attemptId: otherParentClaim.attemptId,
    };
    const otherChild = await startSession(otherGrant, {
      parent: otherParent,
      message: "other member work",
    });
    await settleIdle(otherGrant, otherChild);
    await settleIdle(otherGrant, otherParent);

    expect(await deliverOutboxTo(parent.session.id)).toBe(2);

    const ownerResultClaim = await claim(ownerGrant, parent.session.id);
    expect(ownerResultClaim.action).toBe("claimed");
    if (ownerResultClaim.action !== "claimed") {
      throw new Error("owner child result was not claimed");
    }
    expect(ownerResultClaim.turn.initiatingHumanSubjectId).toBe(ownerGrant.subjectId);
    expect(await pinRow(ownerGrant.subjectId, ownerChild.session.id)).toMatchObject({
      acknowledged_sequence: await lastMeaningfulSequence(ownerChild.session.id),
    });
    expect(await pinRow(otherGrant.subjectId, otherChild.session.id)).toBeNull();

    await settleIdle(ownerGrant, {
      session: parent.session,
      turn: ownerResultClaim.turn,
      attemptId: ownerResultClaim.attemptId,
    });
    const otherResultClaim = await claim(otherGrant, parent.session.id);
    expect(otherResultClaim.action).toBe("claimed");
    if (otherResultClaim.action !== "claimed") {
      throw new Error("other member child result was not claimed");
    }
    expect(otherResultClaim.turn.initiatingHumanSubjectId).toBe(otherGrant.subjectId);
    expect(await pinRow(otherGrant.subjectId, otherChild.session.id)).toMatchObject({
      acknowledged_sequence: await lastMeaningfulSequence(otherChild.session.id),
    });
  }, 240_000);

  test("a parent-consumed failure keeps lifecycle truth but clears failure attention", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleFailed(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    const beforeClaim = await listSessionsForSubject(client.db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
    });
    expect(
      beforeClaim.sessions.find((session) => session.id === parent.session.id)?.treeStats,
    ).toMatchObject({
      failedDescendants: 1,
      unreadFailedDescendants: 1,
      unreadDescendants: 1,
    });
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");

    const seen = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      grant.subjectId,
    );
    expect(seen?.unread).toBe(false);
    // Lifecycle truth is unchanged, while the viewer-specific rail attention
    // on this child and its ancestors has been acknowledged.
    expect(seen?.status).toBe("failed");
    const afterClaim = await listSessionsForSubject(client.db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
    });
    expect(
      afterClaim.sessions.find((session) => session.id === parent.session.id)?.treeStats,
    ).toMatchObject({
      failedDescendants: 1,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
    });
  });

  /** What the rail shows `subjectId` about one parent's failed child. */
  async function failureAttention(
    grant: Grant,
    subjectId: string,
    parentId: string,
    childId: string,
  ) {
    const listed = await listSessionsForSubject(client.db, grant.workspaceId, {
      subjectId,
      parentSessionId: null,
      includeTotals: true,
    });
    const child = await getSessionForSubject(client.db, grant.workspaceId, childId, subjectId);
    const stats = listed.sessions.find((session) => session.id === parentId)?.treeStats;
    return {
      unreadFailedDescendants: stats?.unreadFailedDescendants,
      unreadDescendants: stats?.unreadDescendants,
      projectFailed: listed.totals?.groups.reduce((sum, group) => sum + group.failed, 0),
      childUnread: child?.unread,
      childFailureHandled: child?.failureHandled ?? false,
    };
  }

  test("a failure its parent agent consumed stays the agent's after later events and for every member", async () => {
    const grant = await workspace();
    const other = await member(grant);
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleFailed(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    // Until the parent agent takes the failure, every member is asked to look.
    for (const subjectId of [grant.subjectId, other]) {
      expect(await failureAttention(grant, subjectId, parent.session.id, child.session.id)).toEqual(
        {
          unreadFailedDescendants: 1,
          unreadDescendants: 1,
          projectFailed: 1,
          childUnread: true,
          childFailureHandled: false,
        },
      );
    }

    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");
    // Staging incident shape: the failed child's workspace capture lands as a
    // meaningful `workspace.revision.degraded` seconds after the parent's claim
    // acknowledged the failure, so the child reads unread again.
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      {
        type: "workspace.revision.degraded",
        payload: { reason: "repository_discovery_command_failed" },
      },
    ]);
    // The child's own read state is unchanged (the new event is unread, and the
    // other member never read anything), but neither the failure nor that late
    // event reaches anyone through the parent.
    for (const subjectId of [grant.subjectId, other]) {
      expect(await failureAttention(grant, subjectId, parent.session.id, child.session.id)).toEqual(
        {
          unreadFailedDescendants: 0,
          unreadDescendants: 0,
          projectFailed: 0,
          childUnread: true,
          childFailureHandled: true,
        },
      );
    }
    const listed = await listSessionsForSubject(client.db, grant.workspaceId, {
      subjectId: other,
      parentSessionId: null,
    });
    expect(
      listed.sessions.find((session) => session.id === parent.session.id)?.treeStats,
    ).toMatchObject({ failedDescendants: 1, unreadFailedDescendants: 0 });
  });

  test("a new failure the parent has not taken yet asks again", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleFailed(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    const parentTurn = await claim(grant, parent.session.id);
    expect(parentTurn.action).toBe("claimed");
    expect(
      (await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id))
        .childFailureHandled,
    ).toBe(true);

    // The child is prompted again and fails again; its new notice is pending
    // on the parent, so this failure is nobody's yet.
    await enqueueHumanTurn(grant, child.session.id);
    const retried = await claim(grant, child.session.id);
    if (retried.action !== "claimed") throw new Error("child retry was not claimed");
    await settleFailed(grant, {
      session: child.session,
      turn: retried.turn,
      attemptId: retried.attemptId,
    });
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    expect(
      await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id),
    ).toEqual({
      unreadFailedDescendants: 1,
      unreadDescendants: 1,
      projectFailed: 1,
      childUnread: true,
      childFailureHandled: false,
    });
  });

  /** A parent that consumed its child's first failure; the child is retried. */
  async function consumedFailureThenRetry(grant: Grant) {
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleFailed(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");
    expect(
      (await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id))
        .childFailureHandled,
    ).toBe(true);
    await enqueueHumanTurn(grant, child.session.id);
    const retried = await claim(grant, child.session.id);
    if (retried.action !== "claimed") throw new Error("child retry was not claimed");
    return { parent, child, retried };
  }

  test("a new failure not yet delivered to the parent never inherits the old verdict", async () => {
    const grant = await workspace();
    const { parent, child, retried } = await consumedFailureThenRetry(grant);
    await settleFailed(grant, {
      session: child.session,
      turn: retried.turn,
      attemptId: retried.attemptId,
    });
    // The new failure's notice is still in the outbox (delivery not yet run or
    // erroring); the earlier delivered failure must not decide this one.
    expect(
      await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id),
    ).toMatchObject({ unreadFailedDescendants: 1, projectFailed: 1, childFailureHandled: false });
  });

  test("a failure notice settled without the parent seeing it stays the person's", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleFailed(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    for (const state of ["superseded", "cancelled", "failed"]) {
      await shared.admin`
        update session_system_updates set state = ${state}
        where session_id = ${parent.session.id} and source_id = ${child.session.id}
          and kind = 'child_terminal_result'`;
      expect(
        await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id),
      ).toMatchObject({ unreadFailedDescendants: 1, childFailureHandled: false });
    }
  });

  test("a later turn the parent never heard about reopens the failure", async () => {
    const grant = await workspace();
    const { parent, child, retried } = await consumedFailureThenRetry(grant);
    // Operator retirement shape: the retried turn ends failed without writing
    // a new notice for the parent.
    await shared.admin`
      update session_turns set status = 'failed', active_attempt_id = null,
        finished_at = clock_timestamp(), updated_at = clock_timestamp()
      where id = ${retried.turn.id}`;
    await shared.admin`update sessions set status = 'failed' where id = ${child.session.id}`;
    expect(
      (await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id))
        .childFailureHandled,
    ).toBe(false);
  });

  test("a failure before the retry was claimed is handled once its parent takes it", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleFailed(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    const [episode] = await shared.admin<Array<{ dedupe_key: string }>>`
      select dedupe_key from session_system_update_outbox
      where source_session_id = ${child.session.id} and kind = 'child_terminal_result'`;
    // Pins the key the handled-failure SQL rebuilds to recognize the failed turn.
    expect(episode?.dedupe_key).toBe(childFailedTurnDedupeKey(child.session.id, child.turn.id));
    await enqueueHumanTurn(grant, parent.session.id);
    const parentTurn = await claim(grant, parent.session.id);
    if (parentTurn.action !== "claimed") throw new Error("parent turn was not claimed");

    // The retry fails before any attempt claims it.
    await enqueueHumanTurn(grant, child.session.id);
    const failed = await failSessionWorkBeforeAttemptClaim(client.db, grant.workspaceId, {
      accountId: grant.accountId,
      sessionId: child.session.id,
      workflowId: `session-${child.session.id}`,
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
      admissionFailure: { disposition: "permanent", code: "claim_invariant" },
    });
    expect(failed.action).toBe("failed");
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    expect(
      await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id),
    ).toMatchObject({ unreadFailedDescendants: 1, childFailureHandled: false });

    await settleIdle(grant, {
      session: parent.session,
      turn: parentTurn.turn,
      attemptId: parentTurn.attemptId,
    });
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");
    expect(
      await failureAttention(grant, grant.subjectId, parent.session.id, child.session.id),
    ).toMatchObject({ unreadFailedDescendants: 0, childFailureHandled: true });
  });

  test("an acknowledgment already ahead of the consumed child is never regressed", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);

    const childSequence = await lastMeaningfulSequence(child.session.id);
    // A fence beyond the child's current sequence, as a racing claim or a
    // client that acknowledged a later frontier would leave it.
    await shared.admin`
      insert into session_pins
        (account_id, workspace_id, subject_id, session_id, pinned, pinned_at, version,
         acknowledged_sequence, attention_version, archive_version)
      values
        (${grant.accountId}, ${grant.workspaceId}, ${grant.subjectId}, ${child.session.id},
         false, null, 0, ${childSequence + 5}, 7, 0)`;

    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");
    expect(await pinRow(grant.subjectId, child.session.id)).toMatchObject({
      acknowledged_sequence: childSequence + 5,
      // The monotone guard skipped the write entirely, so the optimistic
      // revision did not move either.
      attention_version: 7,
    });
  });

  test("many notices for one child in a single batch produce exactly one acknowledgment", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work", goal: true });
    // A progress note and a human pause are two independent notices for the
    // same child; neither supersedes the other.
    await recordSessionGoalProgressWithEvent(client.db, grant.workspaceId, child.session.id, {
      progressNote: "half way",
      command: {
        accountId: grant.accountId,
        actor: {
          type: "agent_attempt",
          attemptId: child.attemptId,
          sessionId: child.session.id,
          turnId: child.turn.id,
          executionGeneration: child.turn.executionGeneration,
        },
        operationKey: crypto.randomUUID(),
      },
    });
    await pauseSession(grant, child.session.id);
    expect(await deliverOutboxTo(parent.session.id)).toBe(2);
    await settleIdle(grant, parent);

    const childSequence = await lastMeaningfulSequence(child.session.id);
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");
    expect(await pinRowCount(child.session.id)).toBe(1);
    expect(await pinRow(grant.subjectId, child.session.id)).toMatchObject({
      acknowledged_sequence: childSequence,
      attention_version: 0,
    });
  });

  test("a nested chain acknowledges at every level with no orchestrator-specific rule", async () => {
    const grant = await workspace();
    const root = await startSession(grant, { message: "root" });
    const middle = await startSession(grant, { parent: root, message: "middle" });
    const leaf = await startSession(grant, { parent: middle, message: "leaf" });

    await settleIdle(grant, leaf);
    expect(await deliverOutboxTo(middle.session.id)).toBe(1);
    await settleIdle(grant, middle);
    expect(await deliverOutboxTo(root.session.id)).toBe(1);

    const leafSequence = await lastMeaningfulSequence(leaf.session.id);
    await enqueueHumanTurn(grant, middle.session.id);
    expect((await claim(grant, middle.session.id)).action).toBe("claimed");
    expect(await pinRow(grant.subjectId, leaf.session.id)).toMatchObject({
      acknowledged_sequence: leafSequence,
    });

    const middleSequence = await lastMeaningfulSequence(middle.session.id);
    await settleIdle(grant, root);
    await enqueueHumanTurn(grant, root.session.id);
    expect((await claim(grant, root.session.id)).action).toBe("claimed");
    expect(await pinRow(grant.subjectId, middle.session.id)).toMatchObject({
      acknowledged_sequence: middleSequence,
    });
  });

  test("the acknowledgment mints no optimistic revision, so the next attention click still applies", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");

    // The rail sends `expectedVersion: session.attentionVersion ?? 0` with every
    // attention mutation, and the acknowledgment emits no event, no NATS
    // invalidation, and no sequence advance the page could learn from. If it had
    // bumped the revision, this exact call would raise the conflict the API maps
    // to a 409 and a "Couldn't update the session status." toast.
    const seen = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      grant.subjectId,
    );
    expect(seen?.attentionVersion).toBe(0);
    const marked = await setSessionAttention(client.db, {
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      sessionId: child.session.id,
      unread: true,
      expectedVersion: seen?.attentionVersion ?? 0,
    });
    expect(marked?.unread).toBe(true);
  });

  test("genuinely newer lifecycle consumption supersedes an explicit mark-unread", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    const firstParentClaim = await claim(grant, parent.session.id);
    if (firstParentClaim.action !== "claimed") throw new Error("parent turn was not claimed");

    const marked = await setSessionAttention(client.db, {
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      sessionId: child.session.id,
      unread: true,
    });
    expect(marked?.unread).toBe(true);

    // Replaying old evidence must not override intent, but consuming genuinely
    // newer child work does. Its event position, not claim time, is the fence.
    await enqueueHumanTurn(grant, child.session.id);
    const reclaimed = await claim(grant, child.session.id);
    if (reclaimed.action !== "claimed") throw new Error("child turn was not reclaimed");
    await settleIdle(grant, {
      session: child.session,
      turn: reclaimed.turn,
      attemptId: reclaimed.attemptId,
    });
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, {
      session: parent.session,
      turn: firstParentClaim.turn,
      attemptId: firstParentClaim.attemptId,
    });
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");

    const afterSecondConsumption = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      grant.subjectId,
    );
    expect(afterSecondConsumption?.unread).toBe(false);
    expect(await pinRow(grant.subjectId, child.session.id)).toMatchObject({
      acknowledged_sequence: await lastMeaningfulSequence(child.session.id),
    });
  });

  /**
   * The acknowledgment probes the `session-personal-state` fence shared rather
   * than exclusive. `listSessionsForSubject` holds the shared counterpart for its
   * whole rail-list transaction, so an exclusive probe would drop the
   * acknowledgment precisely while the human is looking at the rail; membership
   * removal's exclusive hold must still block it.
   */
  async function withPersonalStateFenceHeld<T>(
    grant: Grant,
    mode: "shared" | "exclusive",
    run: () => Promise<T>,
  ): Promise<T> {
    const holder = postgres(shared.adminUrl, { max: 1 });
    const key = `session-personal-state:${grant.workspaceId}:${grant.subjectId}`;
    const acquire =
      mode === "shared"
        ? holder`select pg_advisory_lock_shared(hashtextextended(${key}, 0))`
        : holder`select pg_advisory_lock(hashtextextended(${key}, 0))`;
    await acquire;
    try {
      return await run();
    } finally {
      await holder`select pg_advisory_unlock_all()`.catch(() => undefined);
      await holder.end().catch(() => undefined);
    }
  }

  test("a concurrent shared personal-state holder does not block the acknowledgment", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);

    const childSequence = await lastMeaningfulSequence(child.session.id);
    // Exactly what the rail list holds while the human has it open; it refreshes
    // on focus, online, and visibilitychange, so this is the common case.
    const claimed = await withPersonalStateFenceHeld(grant, "shared", () =>
      claim(grant, parent.session.id),
    );
    expect(claimed.action).toBe("claimed");
    expect(await pinRow(grant.subjectId, child.session.id)).toMatchObject({
      acknowledged_sequence: childSequence,
    });
  });

  test("an exclusive personal-state holder makes the acknowledgment a clean no-op", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);

    // Membership removal (migration 0278) holds this exclusively before it takes
    // the workspace/session prefix. The acknowledgment must yield, so it cannot
    // recreate a removed member's personal row after the cleanup DELETE.
    const claimed = await withPersonalStateFenceHeld(grant, "exclusive", () =>
      claim(grant, parent.session.id),
    );
    // Skipping is a clean no-op: the turn is still claimed and the batch is still
    // delivered, the child simply stays unread.
    expect(claimed.action).toBe("claimed");
    expect(await pinRowCount(child.session.id)).toBe(0);
    const seen = await getSessionForSubject(
      client.db,
      grant.workspaceId,
      child.session.id,
      grant.subjectId,
    );
    expect(seen?.unread).toBe(true);
  });

  test("a notice naming a session that is not this parent's child acknowledges nothing", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    const stranger = await startSession(grant, { message: "unrelated" });
    await settleIdle(grant, child);
    expect(await deliverOutboxTo(parent.session.id)).toBe(1);
    // Repoint the committed notice at a session this parent does not own, as a
    // corrupt or hand-inserted payload would. The insert is fenced on
    // `parent_session_id`, so a payload field cannot decide whose personal state
    // is mutated even under the temporary subject scope.
    await shared.admin`
      update session_system_updates
      set payload = jsonb_set(payload, '{childSessionId}', ${shared.admin.json(stranger.session.id)})
      where session_id = ${parent.session.id} and kind = 'child_terminal_result'`;
    await settleIdle(grant, parent);
    await enqueueHumanTurn(grant, parent.session.id);
    expect((await claim(grant, parent.session.id)).action).toBe("claimed");

    expect(await pinRowCount(stranger.session.id)).toBe(0);
    expect(await pinRowCount(child.session.id)).toBe(0);
  });
});

test.each(["legacy", "current", "legacy-replay"] as const)(
  "a %s retained command result preserves exact causal human for personal resources",
  async (version) => {
    const { grant, rigId } = await managedWorkspaceWithPersonalRig();
    const parent = await startSession(grant, {
      message: "run background work",
      personalRigId: rigId,
    });
    const { accountId, workspaceId } = grant;
    const sessionId = parent.session.id,
      sandboxGroupId = parent.session.sandboxGroupId;
    const commandId = crypto.randomUUID(),
      leaseId = crypto.randomUUID(),
      admissionId = crypto.randomUUID();
    const actorId = parent.attemptId;
    await shared.admin`insert into sandbox_leases ${shared.admin({ id: leaseId, account_id: accountId, workspace_id: workspaceId, sandbox_group_id: sandboxGroupId, backend: "local", instance_id: "test-instance", expires_at: new Date(Date.now() + 60_000) })}`;
    await shared.admin`insert into sandbox_lease_holders ${shared.admin({ account_id: accountId, workspace_id: workspaceId, lease_id: leaseId, kind: "process", holder_id: `process:${commandId}`, subject_id: sessionId })}`;
    await shared.admin`insert into sandbox_workspace_mutation_admissions ${shared.admin({ id: admissionId, account_id: accountId, workspace_id: workspaceId, lease_id: leaseId, sandbox_group_id: sandboxGroupId, session_id: sessionId, actor_kind: "turn", actor_id: actorId, turn_id: parent.turn.id, attempt_id: parent.attemptId, execution_generation: parent.turn.executionGeneration, holder_kind: "turn", holder_id: `turn:${parent.turn.id}`, lease_epoch: 0, provider_backend: "local", provider_instance_id: "test-instance", route_kind: "active", route_epoch: 0, workspace_generation: 1, operation: "terminalExec", provider_outcome: "retained" })}`;
    await shared.admin`insert into sandbox_retained_processes ${shared.admin({ id: commandId, account_id: accountId, workspace_id: workspaceId, session_id: sessionId, lease_id: leaseId, sandbox_group_id: sandboxGroupId, parent_admission_id: admissionId, holder_id: `process:${commandId}`, owner_actor_kind: "turn", owner_actor_id: actorId, owner_turn_id: parent.turn.id, owner_attempt_id: parent.attemptId, owner_execution_generation: parent.turn.executionGeneration, lease_epoch: 0, provider_backend: "local", provider_instance_id: "test-instance", route_kind: "active", route_epoch: 0, provider_session_id: 1 })}`;
    await shared.admin`insert into session_background_commands ${shared.admin({ id: commandId, account_id: accountId, workspace_id: workspaceId, session_id: sessionId, provider: "managed", state: "running", retained_process_id: commandId })}`;
    if (version !== "legacy") {
      if (version === "current") {
        await shared.admin`delete from session_background_commands where id=${commandId}`;
      }
      await adoptManagedSessionBackgroundCommand(client.db, {
        accountId,
        workspaceId,
        sessionId,
        processId: commandId,
        turnId: parent.turn.id,
        attemptId: parent.attemptId,
        executionGeneration: parent.turn.executionGeneration,
        command: "printf done",
        expected: {
          leaseId,
          sandboxGroupId,
          parentAdmissionId: admissionId,
          holderId: `process:${commandId}`,
          leaseEpoch: 0,
          providerBackend: "local",
          providerInstanceId: "test-instance",
          routeKind: "active",
          routeTargetId: null,
          routeEpoch: 0,
          providerSessionId: 1,
        },
      });
    }
    if (version === "current") {
      await shared.admin`insert into session_background_commands ${shared.admin({
        id: commandId,
        account_id: accountId,
        workspace_id: workspaceId,
        session_id: sessionId,
        provider: "managed",
        state: "running",
        retained_process_id: commandId,
      })} on conflict (retained_process_id) where retained_process_id is not null
        do update set updated_at=now()`;
    }
    const [launch] =
      await shared.admin`select launch_turn_id from session_background_commands where id=${commandId}`;
    expect(launch?.launch_turn_id).toBe(version === "current" ? parent.turn.id : null);
    await waitForCommands(grant, parent);
    await settleIdle(grant, parent);
    await settleRetainedProcess(client.db, {
      accountId,
      workspaceId,
      sessionId,
      processId: commandId,
      expected: {
        leaseId,
        sandboxGroupId,
        parentAdmissionId: admissionId,
        holderId: `process:${commandId}`,
        leaseEpoch: 0,
        providerBackend: "local",
        providerInstanceId: "test-instance",
        routeKind: "active",
        routeTargetId: null,
        routeEpoch: 0,
        providerSessionId: 1,
      },
      outcome: "exited",
      exitCode: 0,
      reason: "process exited",
      idleGraceMs: 0,
    });
    const [pending] =
      await shared.admin`select kind, lineage, state from session_system_updates where source_id=${commandId}`;
    expect(pending).toMatchObject({ state: "pending", lineage: { causalTurnId: parent.turn.id } });
    await recoverLegacyCausalUpdate(grant, parent, commandId);
    const claimed = await claim(grant, sessionId);
    expect(claimed.action).toBe("claimed");
    if (claimed.action === "claimed")
      expect(claimed.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
  },
);

test("an input wait timeout preserves exact waiting human for personal resources", async () => {
  const { grant, rigId } = await managedWorkspaceWithPersonalRig();
  const parent = await startSession(grant, {
    message: "wait for work",
    personalRigId: rigId,
  });
  await waitForSessionInputWithEvent(client.db, grant.workspaceId, parent.session.id, {
    reason: "waiting for CI",
    timeoutSeconds: 30,
    command: {
      accountId: grant.accountId,
      operationKey: crypto.randomUUID(),
      actor: {
        type: "agent_attempt",
        sessionId: parent.session.id,
        turnId: parent.turn.id,
        attemptId: parent.attemptId,
        executionGeneration: parent.turn.executionGeneration,
      },
    },
  });
  await settleIdle(grant, parent);
  await shared.admin`update sessions set input_wait_until=now()-interval '1 second' where id=${parent.session.id}`;
  const result = await settleSessionInputWait(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: parent.session.id,
    waitTurnId: parent.turn.id,
    disposition: "timeout",
  });
  expect(result.action).toBe("timeout");
  await recoverLegacyCausalUpdate(grant, parent, parent.turn.id);
  const claimed = await claim(grant, parent.session.id);
  expect(claimed.action).toBe("claimed");
});

async function connectedCommand(grant: Grant, parent: Started) {
  const identity = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: parent.session.id,
    commandId: crypto.randomUUID(),
    controlWorkspaceId: grant.workspaceId,
    enrollmentId: crypto.randomUUID(),
    connectionInstanceId: crypto.randomUUID(),
    opId: crypto.randomUUID(),
  };
  const input = {
    ...identity,
    turnId: parent.turn.id,
    attemptId: parent.attemptId,
    executionGeneration: parent.turn.executionGeneration,
    command: "printf done",
  };
  await adoptConnectedMachineSessionBackgroundCommand(client.db, input);
  return {
    identity,
    input,
    finish: () =>
      settleConnectedMachineSessionBackgroundCommand(client.db, {
        ...identity,
        outcome: "exited",
        exitCode: 0,
        reason: "process exited",
      }),
  };
}

test.each(["session", "always"] as const)(
  "a Connected Machine result inherits only its %s personal grant",
  async (mode) => {
    const { grant, rigId } = await managedWorkspaceWithPersonalRig();
    const parent = await startSession(grant, {
      message: "start command",
      personalRigId: rigId,
      personalMode: mode,
    });
    const command = await connectedCommand(grant, parent);
    await adoptConnectedMachineSessionBackgroundCommand(client.db, command.input);
    // Exact old-writer upsert omits the new columns; conflict replay must
    // preserve the new writer's immutable receipt.
    await shared.admin`insert into session_background_commands ${shared.admin({
      id: command.identity.commandId,
      account_id: grant.accountId,
      workspace_id: grant.workspaceId,
      session_id: parent.session.id,
      provider: "connected_machine",
      state: "running",
      control_workspace_id: command.identity.controlWorkspaceId,
      enrollment_id: command.identity.enrollmentId,
      connection_instance_id: command.identity.connectionInstanceId,
      op_id: command.identity.opId,
    })} on conflict (control_workspace_id,enrollment_id,connection_instance_id,op_id)
      where provider='connected_machine' do update set updated_at=now()`;
    const [launch] =
      await shared.admin`select launch_turn_id,launch_attempt_id from session_background_commands where id=${command.identity.commandId}`;
    expect(launch).toEqual({ launch_turn_id: parent.turn.id, launch_attempt_id: parent.attemptId });
    await waitForCommands(grant, parent);
    await settleIdle(grant, parent);
    await command.finish();
    await command.finish();
    const result = await claim(grant, parent.session.id);
    expect(result.action).toBe("claimed");
    if (result.action !== "claimed") throw new Error("command result was not claimed");
    expect(result.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
    const [receipt] =
      await shared.admin`select resource_count from session_attempt_personal_resource_admissions where attempt_id=${result.attemptId}`;
    expect(receipt?.resource_count).toBe(1);
    const [count] =
      await shared.admin`select count(*)::int as count from session_system_updates where source_id=${command.identity.commandId}`;
    expect(count?.count).toBe(1);
  },
);

test("a command successor cannot extend a once personal grant", async () => {
  const { grant, rigId } = await managedWorkspaceWithPersonalRig();
  const parent = await startSession(grant, {
    message: "start command",
    personalRigId: rigId,
    personalMode: "once",
  });
  const command = await connectedCommand(grant, parent);
  await waitForCommands(grant, parent);
  await settleIdle(grant, parent);
  await command.finish();
  await expect(claim(grant, parent.session.id)).rejects.toThrow();
});

test("commands from separate turns of the same human coalesce during an explicit wait", async () => {
  const owner = await workspace();
  const first = await startSession(owner, { message: "first command" });
  const firstCommand = await connectedCommand(owner, first);
  await settleIdle(owner, first);
  await enqueueHumanTurn(owner, first.session.id);
  const secondClaim = await claim(owner, first.session.id);
  if (secondClaim.action !== "claimed") throw new Error("second turn was not claimed");
  const frozen = await shared.admin`select subscription_authority from session_turns
    where id in (${first.turn.id}, ${secondClaim.turn.id}) order by created_at`;
  expect(frozen).toHaveLength(2);
  expect(frozen[0]!.subscription_authority).not.toBeNull();
  expect(frozen[1]!.subscription_authority).toEqual(frozen[0]!.subscription_authority);
  const second = {
    session: first.session,
    turn: secondClaim.turn,
    attemptId: secondClaim.attemptId,
  };
  const secondCommand = await connectedCommand(owner, second);
  await waitForSessionInputWithEvent(client.db, owner.workspaceId, first.session.id, {
    reason: "waiting for both commands",
    timeoutSeconds: 600,
    command: {
      accountId: owner.accountId,
      actor: {
        type: "agent_attempt",
        sessionId: first.session.id,
        turnId: second.turn.id,
        attemptId: second.attemptId,
        executionGeneration: second.turn.executionGeneration,
      },
      operationKey: crypto.randomUUID(),
    },
  });
  await settleIdle(owner, second);
  await firstCommand.finish();
  await secondCommand.finish();
  const result = await claim(owner, first.session.id);
  if (result.action !== "claimed") throw new Error("results were not claimed");
  expect(result.turn.initiatingHumanSubjectId).toBe(owner.subjectId);
  const rows = await shared.admin`
    select state, delivered_turn_id, delivered_history_item_id, lineage->>'causalTurnId' as origin
    from session_system_updates where session_id=${first.session.id}
    and kind='background_command_result' order by created_at, id`;
  expect(rows).toHaveLength(2);
  expect(
    rows.every((row) => row.state === "delivered" && row.delivered_turn_id === result.turn.id),
  ).toBe(true);
  expect(rows[0]?.delivered_history_item_id).toBeTruthy();
  expect(rows[0]?.delivered_history_item_id).toBe(rows[1]?.delivered_history_item_id);
  expect(rows.map((row) => row.origin)).toEqual([first.turn.id, second.turn.id]);
});

test("commands launched by different humans never coalesce or borrow the latest human", async () => {
  const owner = await workspace();
  const other = { ...owner, subjectId: await member(owner) };
  const first = await startSession(owner, { message: "first command" });
  const firstCommand = await connectedCommand(owner, first);
  await settleIdle(owner, first);
  await enqueueHumanTurn(other, first.session.id);
  const secondClaim = await claim(other, first.session.id);
  if (secondClaim.action !== "claimed") throw new Error("second human was not claimed");
  const second = {
    session: first.session,
    turn: secondClaim.turn,
    attemptId: secondClaim.attemptId,
  };
  const secondCommand = await connectedCommand(other, second);
  await waitForCommands(other, second);
  await settleIdle(other, second);
  await firstCommand.finish();
  await secondCommand.finish();
  const firstResult = await claim(owner, first.session.id);
  if (firstResult.action !== "claimed") throw new Error("first result was not claimed");
  expect(firstResult.turn.initiatingHumanSubjectId).toBe(owner.subjectId);
  const [pending] =
    await shared.admin`select count(*)::int as count from session_system_updates where session_id=${first.session.id} and state='pending'`;
  expect(pending?.count).toBe(1);
  await waitForCommands(owner, {
    ...first,
    turn: firstResult.turn,
    attemptId: firstResult.attemptId,
  });
  await settleIdle(owner, { ...first, turn: firstResult.turn, attemptId: firstResult.attemptId });
  const secondResult = await claim(other, first.session.id);
  if (secondResult.action !== "claimed") throw new Error("second result was not claimed");
  expect(secondResult.turn.initiatingHumanSubjectId).toBe(other.subjectId);
});

test("command launch identity rejects another session, attempt and later rewrites", async () => {
  const grant = await workspace();
  const first = await startSession(grant, { message: "command" });
  const other = await startSession(grant, { message: "other" });
  const command = await connectedCommand(grant, first);
  await expect(
    adoptConnectedMachineSessionBackgroundCommand(client.db, {
      ...command.input,
      attemptId: other.attemptId,
    }),
  ).rejects.toThrow();
  await expect(
    adoptConnectedMachineSessionBackgroundCommand(client.db, {
      ...command.input,
      sessionId: other.session.id,
    }),
  ).rejects.toThrow();
  await expect(
    Promise.resolve(
      shared.admin`update session_background_commands set launch_turn_id=${other.turn.id} where id=${command.identity.commandId}`,
    ),
  ).rejects.toThrow("immutable");
});

async function recoverLegacyCausalUpdate(grant: Grant, parent: Started, sourceId: string) {
  // Simulate pre-fix producer authority fields while retaining exact payload,
  // source receipt, pending event and lifecycle history.
  await shared.admin`update session_system_updates set lineage = lineage - 'causalTurnId' - 'causalAttemptId' - 'causalExecutionGeneration' where session_id=${parent.session.id} and source_id=${sourceId}`;
  const [update] =
    await shared.admin`select id from session_system_updates where session_id=${parent.session.id} and source_id=${sourceId} and state='pending'`;
  expect(update).toBeDefined();
  await failSessionWorkBeforeAttemptClaim(client.db, grant.workspaceId, {
    accountId: grant.accountId,
    sessionId: parent.session.id,
    workflowId: `session-${parent.session.id}`,
    trigger: { kind: "next" },
    error: "Agent turn admission failed before attempt claim.",
  });
  const failureSequence = await lastSequence(parent.session.id);
  const input = {
    accountId: grant.accountId,
    sessionId: parent.session.id,
    workflowId: `session-${parent.session.id}`,
    operationId: crypto.randomUUID(),
    expectedFailureEventSequence: failureSequence,
    expectedLastSequence: failureSequence,
    failedUpdateIds: [String(update!.id)],
  };
  expect(
    await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, {
      ...input,
      failedUpdateIds: [crypto.randomUUID()],
    }),
  ).toEqual({ action: "stale", event: null });
  expect(
    await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, input),
  ).toMatchObject({ action: "recovered", restoredUpdateIds: input.failedUpdateIds });
  expect(
    await recoverSessionWorkFailedBeforeAttemptClaim(client.db, grant.workspaceId, input),
  ).toMatchObject({ action: "already_recovered" });
}

test("a command successor cannot revive a revoked personal grant", async () => {
  const { grant, rigId } = await managedWorkspaceWithPersonalRig();
  const parent = await startSession(grant, {
    message: "start command",
    personalRigId: rigId,
  });
  const command = await connectedCommand(grant, parent);
  await waitForCommands(grant, parent);
  await settleIdle(grant, parent);
  await shared.admin`update organization_user_resource_grants set status='revoked', revoked_at=clock_timestamp(), generation=generation+1 where id in (select grant_id from session_attempt_personal_resource_snapshots where attempt_id=${parent.attemptId})`;
  await command.finish();
  await expect(claim(grant, parent.session.id)).rejects.toThrow();
});

test("legacy unattributed commands cannot borrow a coalesced command human", async () => {
  const grant = await workspace();
  const parent = await startSession(grant, { message: "start command" });
  const good = await connectedCommand(grant, parent);
  const legacy = { ...good.identity, commandId: crypto.randomUUID(), opId: crypto.randomUUID() };
  await shared.admin`insert into session_background_commands ${shared.admin({
    id: legacy.commandId,
    account_id: grant.accountId,
    workspace_id: grant.workspaceId,
    session_id: parent.session.id,
    provider: "connected_machine",
    state: "running",
    control_workspace_id: grant.workspaceId,
    enrollment_id: legacy.enrollmentId,
    connection_instance_id: legacy.connectionInstanceId,
    op_id: legacy.opId,
  })}`;
  await expect(
    adoptConnectedMachineSessionBackgroundCommand(client.db, {
      ...good.input,
      ...legacy,
    }),
  ).rejects.toThrow("another identity");
  const [legacyReceipt] =
    await shared.admin`select launch_turn_id from session_background_commands where id=${legacy.commandId}`;
  expect(legacyReceipt?.launch_turn_id).toBeNull();
  await waitForCommands(grant, parent);
  await settleIdle(grant, parent);
  await good.finish();
  await settleConnectedMachineSessionBackgroundCommand(client.db, {
    ...legacy,
    outcome: "exited",
    exitCode: 0,
    reason: "done",
  });
  const goodResult = await claim(grant, parent.session.id);
  if (goodResult.action !== "claimed") throw new Error("good command not claimed");
  expect(goodResult.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
  await waitForCommands(grant, {
    ...parent,
    turn: goodResult.turn,
    attemptId: goodResult.attemptId,
  });
  await settleIdle(grant, { ...parent, turn: goodResult.turn, attemptId: goodResult.attemptId });
  const legacyResult = await claim(grant, parent.session.id);
  if (legacyResult.action !== "claimed") throw new Error("legacy command not claimed");
  expect(legacyResult.turn.initiatingHumanSubjectId).toBeNull();
});

test("migration rejects a mismatched launch receipt and a partial identity", async () => {
  const grant = await workspace();
  const parent = await startSession(grant, { message: "parent" });
  const other = await startSession(grant, { message: "other" });
  const row = {
    id: crypto.randomUUID(),
    account_id: grant.accountId,
    workspace_id: grant.workspaceId,
    session_id: parent.session.id,
    provider: "connected_machine",
    state: "running",
    control_workspace_id: grant.workspaceId,
    enrollment_id: crypto.randomUUID(),
    connection_instance_id: crypto.randomUUID(),
    op_id: crypto.randomUUID(),
    launch_turn_id: other.turn.id,
    launch_attempt_id: other.attemptId,
    launch_execution_generation: other.turn.executionGeneration,
  };
  await expect(
    Promise.resolve(shared.admin`insert into session_background_commands ${shared.admin(row)}`),
  ).rejects.toThrow("launch attempt does not match session");
  await expect(
    Promise.resolve(
      shared.admin`insert into session_background_commands ${shared.admin({
        ...row,
        launch_turn_id: parent.turn.id,
        launch_attempt_id: parent.attemptId,
        launch_execution_generation: null,
      })}`,
    ),
  ).rejects.toThrow("launch_identity_check");
});
