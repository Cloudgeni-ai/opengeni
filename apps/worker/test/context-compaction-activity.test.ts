import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { MODEL_ATTACHMENT_REFS_FIELD } from "@opengeni/contracts";
import {
  ACTIVE_SESSION_HISTORY_MAX_JSON_BYTES,
  ACTIVE_SESSION_HISTORY_MAX_JSON_NODES,
  ACTIVE_SESSION_HISTORY_MAX_JSON_PROPERTIES,
  ACTIVE_SESSION_HISTORY_MAX_ROWS,
  ActiveSessionHistoryLimitExceededError,
  addSessionSystemUpdate,
  applyContextCompaction,
  callAgentTasks,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createSessionGoal,
  ensureManagedAccessForUser,
  forkSessionContent,
  getActiveSessionHistoryItems,
  getActiveSessionHistoryItemsPaged,
  pinHistoryPasteProjections,
  readActiveSessionHistory,
  getSession,
  getSessionGoal,
  getSessionGoalWithContinuation,
  getSessionQueueSnapshot,
  getSessionTurn,
  initializeSessionStartAtomically,
  isSessionCompactionRequested,
  listOutstandingSessionSystemUpdates,
  listSessionEvents,
  listSessionSystemUpdatesForTurn,
  peekSessionWork,
  requestSessionCompaction,
  saveRunState,
  submitHumanPromptInTransaction,
  updateWorkspaceSettings,
  withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { eq, sql } from "drizzle-orm";
import { APIConnectionError } from "openai";
import {
  AnthropicProviderRejection,
  CompactionNeededError,
  AnthropicRequestSizeError,
  CompactionProviderResponseError,
  compactionProviderFailureDiagnostics,
  createProductionAgentRuntime,
  EmptyCompactionSummaryError,
  DETERMINISTIC_TRIM_COMPACTION_IMPLEMENTATION,
  estimateTokens,
  RETAINED_REPLY_TURN_FIELD,
  SUMMARY_PREFIX,
  summarizeForCompaction,
  COMPACTION_PROMPT,
  PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION,
  TRIMMED_CONTEXT_NOTICE,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { RoutingWorkspaceRootChangedError } from "@opengeni/runtime/sandbox";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";
import { createModelHistoryAttachmentProjector } from "../src/activities/run-input";
import {
  isContextWindowExceeded,
  isExactContextLengthExceeded,
  maybeCompactContext,
  settleFailedContextCompactionLandmark,
  type CompactionSummarizer,
} from "../src/activities/context-compaction";

/**
 * Every registry route summarizes on the agent's prepared request (see the
 * prompt-prefix invariant suite); only a turn without a registry route still
 * sends the standalone summary request. These lifecycle tests drive that
 * standalone request: the turn resolves no route, and the summary goes through
 * the fake Chat Completions client and provider the given runtime declares,
 * so its request, its answer and its failures reach the provider exactly as a
 * standalone chat checkpoint does.
 */
function standaloneChatCompaction(runtime: OpenGeniRuntime): {
  runtime: OpenGeniRuntime;
  summarizeContextForCompaction: typeof summarizeForCompaction;
} {
  const route = (
    runtime.resolveTurnModel as () => ReturnType<OpenGeniRuntime["resolveTurnModel"]>
  )();
  if (!route || route.provider.api !== "chat") throw new Error("Expected a fake chat route");
  return {
    runtime: { ...runtime, resolveTurnModel: () => null },
    summarizeContextForCompaction: (settings, input, options) =>
      summarizeForCompaction(settings, input, {
        ...options,
        api: "chat",
        client: route.client,
        provider: route.provider,
      }),
  };
}

/**
 * The production runtime with a recording sandbox client, and the built
 * agent's function tools counting their invocations. A checkpoint prepares the
 * agent's ordinary request (it enters the run with the model step withheld),
 * but must never start a sandbox or execute a tool.
 */
function recordingCheckpointRuntime(model: ScriptedModel) {
  const sandboxStarts: string[] = [];
  const toolCalls: string[] = [];
  const sandboxClient = {
    backendId: "checkpoint-recorder",
    create: async () => {
      sandboxStarts.push("create");
      throw new Error("a checkpoint started a sandbox");
    },
    resume: async () => {
      sandboxStarts.push("resume");
      throw new Error("a checkpoint resumed a sandbox");
    },
  };
  const production = createProductionAgentRuntime({ model, sandboxClient });
  const runtime: OpenGeniRuntime = {
    ...production,
    buildAgent: (...args) => {
      const agent = production.buildAgent(...args);
      for (const tool of agent.tools) {
        if (tool.type !== "function") continue;
        const invoke = tool.invoke.bind(tool);
        tool.invoke = async (...invocation) => {
          toolCalls.push(tool.name);
          return await invoke(...invocation);
        };
      }
      return agent;
    },
  };
  return { runtime, sandboxStarts, toolCalls };
}

async function claimCompactionForAttempt(
  db: Parameters<typeof claimSessionWorkForAttempt>[0],
  workspaceId: string,
  sessionId: string,
  attemptId: string,
) {
  const result = await claimSessionWorkForAttempt(db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (result.action !== "claimed") {
    throw new Error(`Expected compaction claim, got ${result.reason}`);
  }
  return result.turn;
}

describe("standalone context compaction execution", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("context-compaction-activity");
    if (!acquired) throw new Error("PostgreSQL test database unavailable");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  test("uses the production active-history materialization envelope", () => {
    expect(ACTIVE_SESSION_HISTORY_MAX_JSON_BYTES).toBe(15 * 1024 * 1024);
    expect(ACTIVE_SESSION_HISTORY_MAX_ROWS).toBe(8_192);
    expect(ACTIVE_SESSION_HISTORY_MAX_JSON_NODES).toBe(131_072);
    expect(ACTIVE_SESSION_HISTORY_MAX_JSON_PROPERTIES).toBe(65_536);
  });

  for (const mode of ["portable", "remote_v2"] as const) {
    test(`${mode} durably retains the accepted agent-message input and frozen goal`, async () => {
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `account-${suffix}`,
        accountName: "Accepted input compaction test",
        workspaceExternalSource: "test",
        workspaceExternalId: `workspace-${suffix}`,
        workspaceName: "Accepted input compaction test",
        subjectId: `subject-${suffix}`,
      });
      const grant = access.workspaceGrants[0]!;
      const workspaceId = grant.workspaceId!;
      const session = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId,
        initialMessage: "",
        resources: [],
        metadata: {},
        model: "scripted-compactor",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await withWorkspaceRls(client.db, workspaceId, async (db) => {
        await db.insert(schema.sessionHistoryItems).values([
          {
            accountId: grant.accountId,
            workspaceId,
            sessionId: session.id,
            position: 0,
            item: { type: "message", role: "user", content: "Earlier synthetic task" },
          },
          {
            accountId: grant.accountId,
            workspaceId,
            sessionId: session.id,
            position: 1,
            item: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Completed evidence ".repeat(2_000) }],
            },
          },
        ]);
      });
      const goal = await createSessionGoal(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        text: "Inspect the revised read-only task",
        rootConstraints: ["Preserve completed observations"],
        mutationPolicy: "review_changes",
        createdBy: "api",
      });
      const update = await addSessionSystemUpdate(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        kind: "agent_message",
        classification: "info",
        sourceId: crypto.randomUUID(),
        dedupeKey: `accepted-input:${suffix}`,
        summary: "Inspect the revised task",
        payload: {
          type: "agent_message",
          operationId: crypto.randomUUID(),
          text: "Use the new direction and report completed observations accurately.",
        },
      });
      if (!update.added) throw new Error("Agent-message input was not inserted");
      const attemptId = crypto.randomUUID();
      const turn = await claimCompactionForAttempt(client.db, workspaceId, session.id, attemptId);
      const original = await getActiveSessionHistoryItems(client.db, workspaceId, session.id);
      const current = original.find(
        (row) => row.item.role === "system" && String(row.item.content).includes(update.update.id),
      );
      expect(current).toBeDefined();
      expect(current!.item.content).toContain(`objective revision ${goal.objectiveRevision}`);
      expect(current!.item.content).toContain(update.update.id);
      const frozenTurnBefore = await getSessionTurn(client.db, workspaceId, turn.id);
      const goalBefore = await getSessionGoal(client.db, workspaceId, session.id);
      let providerCalls = 0;
      const outcome = await maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 250_000 }),
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId: session.id,
          turnId: turn.id,
          executionGeneration: turn.executionGeneration,
          attemptId,
        },
        null,
        async () => {
          providerCalls += 1;
          return "Synthetic completed-evidence checkpoint";
        },
        {
          force: true,
          codexCompactionMode: mode,
          isCodexSubscriptionTurn: mode === "remote_v2",
          requestRemoteCompactionV2: async () => {
            providerCalls += 1;
            return { type: "compaction", encrypted_content: "synthetic-checkpoint" };
          },
        },
      );
      expect(outcome.compacted).toBe(true);
      const reopened = createDb(shared.appUrl);
      try {
        const replacement = await getActiveSessionHistoryItemsPaged(
          reopened.db,
          workspaceId,
          session.id,
        );
        expect(replacement.map((row) => row.item).slice(0, -1)).toEqual([
          original[0]!.item,
          current!.item,
        ]);
        expect(await getSessionTurn(reopened.db, workspaceId, turn.id)).toEqual(frozenTurnBefore);
        expect(await getSessionGoal(reopened.db, workspaceId, session.id)).toEqual(goalBefore);
        const audit = await withWorkspaceRls(reopened.db, workspaceId, (db) =>
          db
            .select()
            .from(schema.sessionHistoryItems)
            .where(eq(schema.sessionHistoryItems.id, current!.id)),
        );
        expect(audit[0]?.active).toBe(false);
        expect(audit[0]?.item).toEqual(current!.item);
        expect(
          await listSessionSystemUpdatesForTurn(reopened.db, workspaceId, session.id, turn.id),
        ).toHaveLength(1);
        expect(
          await listOutstandingSessionSystemUpdates(reopened.db, workspaceId, session.id),
        ).toHaveLength(0);
      } finally {
        await reopened.close();
      }
      expect(providerCalls).toBe(1);
    });
  }

  for (const mode of ["portable", "remote_v2"] as const) {
    test(`${mode} pairs retained requests with their own turn's reply and keeps their turn ids`, async () => {
      // A managed owner, so the retained answer can also be a message fork point.
      const userId = `turn-replies-${crypto.randomUUID()}`;
      const subjectId = `user:${userId}`;
      await shared.admin`insert into auth_users(id, name, email)
        values (${userId}, 'Turn reply owner', ${`${userId}@example.test`})`;
      const access = await ensureManagedAccessForUser(client.db, {
        userId,
        email: `${userId}@example.test`,
        name: "Turn reply owner",
      });
      const grant = access.workspaceGrants.find(
        (value) => value.workspaceId === access.defaultWorkspaceId,
      )!;
      const workspaceId = grant.workspaceId!;
      await shared.admin`insert into session_tenancy_activations(account_id, activation_version, inventory_digest, parity_digest, activated_by)
        values (${grant.accountId}, 1, ${"7".repeat(64)}, ${"8".repeat(64)}, 'turn-replies-test')
        on conflict (account_id) do nothing`;
      const suffix = crypto.randomUUID();
      const session = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId,
        visibility: "workspace_shared",
        initialMessage: "",
        resources: [],
        metadata: {},
        createdBy: { kind: "subject", subjectId },
        subjectId,
        model: "scripted-compactor",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      const [finished] = await withWorkspaceRls(client.db, workspaceId, (db) =>
        db
          .insert(schema.sessionTurns)
          .values({
            accountId: grant.accountId,
            workspaceId,
            sessionId: session.id,
            triggerEventId: crypto.randomUUID(),
            temporalWorkflowId: `session-${session.id}`,
            status: "completed",
            source: "user",
            prompt: "What did we decide about the cache key?",
            position: 0,
            resources: [],
            tools: [],
            model: "scripted-compactor",
            reasoningEffort: "medium",
            latencyMode: "standard",
            sandboxBackend: "none",
          })
          .returning(),
      );
      const message = (role: string, text: string) =>
        role === "assistant"
          ? { type: "message", role, content: [{ type: "output_text", text }] }
          : { type: "message", role, content: text };
      await withWorkspaceRls(client.db, workspaceId, async (db) => {
        await db.insert(schema.sessionHistoryItems).values(
          [
            // Rows an older compaction rewrote without a turn.
            [null, message("user", "Legacy request")],
            [null, message("assistant", "Legacy answer")],
            [finished!.id, message("user", "What did we decide about the cache key?")],
            [finished!.id, message("assistant", "We kept one key per session.")],
          ].map(([turnId, item], position) => ({
            accountId: grant.accountId,
            workspaceId,
            sessionId: session.id,
            turnId: turnId as string | null,
            position,
            item: item as Record<string, unknown>,
          })),
        );
      });
      // The finished turn's answer as the timeline shows it (a fork point).
      const answerEventId = crypto.randomUUID();
      await shared.admin`insert into session_events
        (id, account_id, workspace_id, session_id, turn_id, sequence, type, payload)
        select ${answerEventId}, ${grant.accountId}, ${workspaceId}, ${session.id},
          ${finished!.id}, coalesce(max(sequence), 0) + 1, 'agent.message.completed',
          ${shared.admin.json({ text: "We kept one key per session." })}
        from session_events where session_id = ${session.id}`;
      const update = await addSessionSystemUpdate(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        kind: "agent_message",
        classification: "info",
        sourceId: crypto.randomUUID(),
        dedupeKey: `turn-replies:${suffix}`,
        summary: "Continue the migration",
        payload: {
          type: "agent_message",
          operationId: crypto.randomUUID(),
          text: "Continue the migration.",
        },
      });
      if (!update.added) throw new Error("Agent-message input was not inserted");
      const attemptId = crypto.randomUUID();
      const turn = await claimCompactionForAttempt(client.db, workspaceId, session.id, attemptId);
      // The running turn's own request and mid-turn text (layout A shape).
      const appendToRunningTurn = (items: Array<Record<string, unknown>>) =>
        withWorkspaceRls(client.db, workspaceId, async (db) => {
          const [{ max } = { max: 0 }] = await db
            .select({ max: sql<number>`max(${schema.sessionHistoryItems.position})` })
            .from(schema.sessionHistoryItems)
            .where(eq(schema.sessionHistoryItems.sessionId, session.id));
          await db.insert(schema.sessionHistoryItems).values(
            items.map((item, index) => ({
              accountId: grant.accountId,
              workspaceId,
              sessionId: session.id,
              turnId: turn.id,
              position: Math.floor(Number(max)) + 1 + index,
              item,
            })),
          );
        });
      await appendToRunningTurn([
        message("user", "Run the migration"),
        message("assistant", `Migration applied to staging. ${"detail ".repeat(4_000)}`),
      ]);
      const compact = () =>
        maybeCompactContext(
          client.db,
          testSettings({ contextWindowTokens: 250_000 }),
          {
            accountId: grant.accountId,
            workspaceId,
            sessionId: session.id,
            turnId: turn.id,
            executionGeneration: turn.executionGeneration,
            attemptId,
          },
          null,
          async () => `Checkpoint ${crypto.randomUUID()}`,
          {
            force: true,
            codexCompactionMode: mode,
            isCodexSubscriptionTurn: mode === "remote_v2",
            requestRemoteCompactionV2: async () => ({
              type: "compaction",
              encrypted_content: `checkpoint-${crypto.randomUUID()}`,
            }),
          },
        );
      const retained = async () =>
        (await getActiveSessionHistoryItemsPaged(client.db, workspaceId, session.id))
          .filter(
            (row) =>
              row.item.type === "message" &&
              (row.item.role === "user" || row.item.role === "assistant") &&
              !String(JSON.stringify(row.item.content)).includes("Checkpoint"),
          )
          .map((row) => ({
            turnId: row.turnId,
            replyTurn: row.item[RETAINED_REPLY_TURN_FIELD] ?? null,
            role: row.item.role,
            text:
              typeof row.item.content === "string"
                ? row.item.content
                : (row.item.content as Array<{ text: string }>).map((part) => part.text).join(""),
          }));
      const expected = [
        { turnId: null, replyTurn: null, role: "user", text: "Legacy request" },
        {
          turnId: finished!.id,
          replyTurn: null,
          role: "user",
          text: "What did we decide about the cache key?",
        },
        // The reply copy's row has no turn id; its turn is recorded on the item.
        {
          turnId: null,
          replyTurn: finished!.id,
          role: "assistant",
          text: "We kept one key per session.",
        },
        { turnId: turn.id, replyTurn: null, role: "user", text: "Run the migration" },
      ];
      expect((await compact()).compacted).toBe(true);
      expect(await retained()).toEqual(expected);
      // A second compaction reads the preserved turn ids back from the
      // database and keeps the same single pairing.
      await appendToRunningTurn([
        message("assistant", `Still migrating. ${"progress ".repeat(4_000)}`),
      ]);
      expect((await compact()).compacted).toBe(true);
      expect(await retained()).toEqual(expected);
      const batch = (
        await getActiveSessionHistoryItemsPaged(client.db, workspaceId, session.id)
      ).find(
        (row) => row.item.role === "system" && String(row.item.content).includes(update.update.id),
      );
      expect(batch?.turnId).toBe(turn.id);
      // Forking at the finished turn's answer still finds exactly one reply
      // row of that turn and copies the history live then, after both
      // compactions retained a copy of the answer.
      const fork = await forkSessionContent(client.db, {
        sourceWorkspaceId: workspaceId,
        sourceSessionId: session.id,
        actorSubjectId: subjectId,
        destinationWorkspaceId: workspaceId,
        destinationVisibility: "user_private",
        workspaceSharedAcknowledged: false,
        sourceEventId: answerEventId,
        operationKey: crypto.randomUUID(),
      });
      const forked = await shared.admin<Array<{ item: Record<string, unknown> }>>`
        select item_ordered::jsonb as item from session_history_items
        where session_id = ${fork.sessionId} order by position`;
      expect(
        forked.map(({ item }) =>
          typeof item.content === "string"
            ? item.content
            : (item.content as Array<{ text: string }>).map((part) => part.text).join(""),
        ),
      ).toEqual([
        "Legacy request",
        "Legacy answer",
        "What did we decide about the cache key?",
        "We kept one key per session.",
      ]);
    });
  }

  /**
   * Two finished turns (A, B), each a request and its answer, plus `leading`
   * rows before them, then a running compaction turn that received an
   * agent message. Returns the scope for compacting inside the running turn.
   */
  async function finishedTurnsFixture(
    leading: (turnA: string) => Array<{
      turnId: string | null;
      item: Record<string, unknown>;
      providerArtifactInvalidatedAt?: Date;
    }>,
  ) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Turn alignment compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Turn alignment compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const [turnA, turnB] = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .insert(schema.sessionTurns)
        .values(
          ["First question", "Second question"].map((prompt, position) => ({
            accountId: grant.accountId,
            workspaceId,
            sessionId: session.id,
            triggerEventId: crypto.randomUUID(),
            temporalWorkflowId: `session-${session.id}`,
            status: "completed" as const,
            source: "user" as const,
            prompt,
            position,
            resources: [],
            tools: [],
            model: "scripted-compactor",
            reasoningEffort: "medium" as const,
            latencyMode: "standard" as const,
            sandboxBackend: "none" as const,
          })),
        )
        .returning(),
    );
    const message = (role: string, text: string) =>
      role === "assistant"
        ? { type: "message", role, content: [{ type: "output_text", text }] }
        : { type: "message", role, content: text };
    const rows = [
      ...leading(turnA!.id),
      { turnId: turnA!.id, item: message("user", "First question") },
      // Bulky tool work that compaction drops, so the rebuild is smaller.
      {
        turnId: turnA!.id,
        item: { type: "function_call", callId: "evidence", name: "inspect", arguments: "{}" },
      },
      {
        turnId: turnA!.id,
        item: {
          type: "function_call_result",
          callId: "evidence",
          output: "completed evidence ".repeat(4_000),
        },
      },
      { turnId: turnA!.id, item: message("assistant", "First answer") },
      { turnId: turnB!.id, item: message("user", "Second question") },
      { turnId: turnB!.id, item: message("assistant", "Second answer") },
    ];
    await withWorkspaceRls(client.db, workspaceId, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        rows.map((row, position) => ({
          accountId: grant.accountId,
          workspaceId,
          sessionId: session.id,
          turnId: row.turnId,
          position,
          item: row.item,
          ...(row.providerArtifactInvalidatedAt
            ? {
                providerArtifactInvalidatedAt: row.providerArtifactInvalidatedAt,
                providerArtifactInvalidationReason: "encrypted_content_rejected",
                providerArtifactInvalidatedByAttemptId: crypto.randomUUID(),
              }
            : {}),
        })),
      );
    });
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `turn-alignment:${suffix}`,
      summary: "Continue",
      payload: { type: "agent_message", operationId: crypto.randomUUID(), text: "Continue." },
    });
    if (!update.added) throw new Error("Agent-message input was not inserted");
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(client.db, workspaceId, session.id, attemptId);
    const scope = {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      turnId: turn.id,
      executionGeneration: turn.executionGeneration,
      attemptId,
    };
    const retained = async () =>
      (await getActiveSessionHistoryItemsPaged(client.db, workspaceId, session.id))
        .filter(
          (row) =>
            row.item.type === "message" &&
            (row.item.role === "user" || row.item.role === "assistant") &&
            !String(JSON.stringify(row.item.content)).includes("Checkpoint"),
        )
        .map((row) => ({
          turnId: row.turnId,
          replyTurn: row.item[RETAINED_REPLY_TURN_FIELD] ?? null,
          text:
            typeof row.item.content === "string"
              ? row.item.content
              : (row.item.content as Array<{ text: string }>).map((part) => part.text).join(""),
        }));
    const expected = [
      { turnId: turnA!.id, replyTurn: null, text: "First question" },
      { turnId: null, replyTurn: turnA!.id, text: "First answer" },
      { turnId: turnB!.id, replyTurn: null, text: "Second question" },
      { turnId: null, replyTurn: turnB!.id, text: "Second answer" },
    ];
    return { grant, workspaceId, session, turnA: turnA!, turnB: turnB!, scope, retained, expected };
  }

  for (const mode of ["portable", "remote_v2"] as const) {
    test(`${mode} puts the chat's open tasks after the checkpoint, the newest list only`, async () => {
      const fixture = await finishedTurnsFixture(() => []);
      const { workspaceId, scope } = fixture;
      await shared!.admin`update workspaces
        set settings = settings || ${shared!.admin.json({ agentTasksEnabled: true })}
        where id = ${workspaceId}`;
      const set = async (item: { task?: string; title?: string; text?: string; say?: string }) =>
        expect(
          await callAgentTasks(client.db, {
            accountId: fixture.grant.accountId,
            workspaceId,
            actor: { type: "agent_attempt", ...scope },
            operationKey: crypto.randomUUID(),
            items: [item],
            reach: { read: async () => new Set(), message: async () => new Set() },
          }),
        ).toMatchObject({ ok: true });
      await set({ title: "Fix the parser", text: "Every test passes." });
      const compact = async () => {
        const outcome = await maybeCompactContext(
          client.db,
          testSettings({ contextWindowTokens: 250_000 }),
          scope,
          null,
          async () => `Checkpoint ${crypto.randomUUID()}`,
          {
            force: true,
            codexCompactionMode: mode,
            isCodexSubscriptionTurn: mode === "remote_v2",
            requestRemoteCompactionV2: async () => ({
              type: "compaction",
              encrypted_content: `checkpoint-${crypto.randomUUID()}`,
            }),
          },
        );
        expect(outcome.compacted).toBe(true);
        return (
          await getActiveSessionHistoryItemsPaged(client.db, workspaceId, fixture.session.id)
        ).map((row) => row.item);
      };
      const isList = (item: Record<string, unknown>) =>
        typeof item.content === "string" && item.content.startsWith("[Your tasks as of ");
      const first = await compact();
      expect(first.filter(isList)).toEqual([first.at(-1)!]);
      expect(first.at(-1)!.content).toContain(
        "You own:\n#1 Fix the parser. Asked for by you.\nEvery test passes.",
      );

      await set({ task: "1", say: "Half of it is done." });
      await withWorkspaceRls(client.db, workspaceId, (db) =>
        db.insert(schema.sessionHistoryItems).values({
          accountId: fixture.grant.accountId,
          workspaceId,
          sessionId: fixture.session.id,
          turnId: scope.turnId,
          position: 1_000,
          item: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "More work. ".repeat(4_000) }],
          },
        }),
      );
      const second = await compact();
      expect(second.filter(isList)).toEqual([second.at(-1)!]);
      expect(second.at(-1)!.content).toContain('Your latest note: "Half of it is done."');
    });

    test(`${mode} keeps turn ids aligned when a rejected provider artifact row is dropped`, async () => {
      // Projection drops a rejected compaction row, so turn ids must follow
      // rows, not list positions; otherwise every later request would take
      // the turn of the row before it and borrow another turn's reply.
      const fixture = await finishedTurnsFixture((turnA) => [
        {
          turnId: turnA,
          item: { type: "compaction", encrypted_content: "rejected-checkpoint" },
          providerArtifactInvalidatedAt: new Date(),
        },
      ]);
      const outcome = await maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 250_000 }),
        fixture.scope,
        null,
        async () => "Checkpoint of the rejected-artifact session",
        {
          force: true,
          codexCompactionMode: mode,
          isCodexSubscriptionTurn: mode === "remote_v2",
          requestRemoteCompactionV2: async () => ({
            type: "compaction",
            encrypted_content: `checkpoint-${crypto.randomUUID()}`,
          }),
        },
      );
      expect(outcome.compacted).toBe(true);
      expect(await fixture.retained()).toEqual(fixture.expected);
    });
  }

  test("portable byte-budget cut keeps turn ids aligned with the summarized prefix", async () => {
    const fixture = await finishedTurnsFixture(() => []);
    // The running turn's open tool batch does not fit the byte budget, so it
    // is deferred and only the earlier prefix is summarized and rebuilt.
    await withWorkspaceRls(client.db, fixture.workspaceId, async (db) => {
      const [{ max } = { max: 0 }] = await db
        .select({ max: sql<number>`max(${schema.sessionHistoryItems.position})` })
        .from(schema.sessionHistoryItems)
        .where(eq(schema.sessionHistoryItems.sessionId, fixture.session.id));
      await db.insert(schema.sessionHistoryItems).values(
        [
          { type: "function_call", callId: "deferred-call", name: "inspect", arguments: "{}" },
          { type: "function_call_result", callId: "deferred-call", output: "OVERSIZED-OUTPUT" },
        ].map((item, index) => ({
          accountId: fixture.grant.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.session.id,
          turnId: fixture.scope.turnId,
          position: Math.floor(Number(max)) + 1 + index,
          item,
        })),
      );
    });
    const summarize: CompactionSummarizer = async (_settings, input) => {
      expect(JSON.stringify(input)).not.toContain("OVERSIZED-OUTPUT");
      return "Checkpoint of the summarized prefix";
    };
    summarize.measureInputBytes = async (_settings, input) =>
      JSON.stringify(input).includes("OVERSIZED-OUTPUT") ? Number.MAX_SAFE_INTEGER : 1;
    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      fixture.scope,
      null,
      summarize,
      { force: true, codexCompactionMode: "portable" },
    );
    expect(outcome).toMatchObject({ compacted: true });
    expect(await fixture.retained()).toEqual(fixture.expected);
    const active = await getActiveSessionHistoryItemsPaged(
      client.db,
      fixture.workspaceId,
      fixture.session.id,
    );
    // The deferred batch follows the checkpoint and stays unattributed.
    expect(active.slice(-2).map((row) => [row.item.type, row.turnId])).toEqual([
      ["function_call", null],
      ["function_call_result", null],
    ]);
  });

  test("applyContextCompaction keeps only this session's turn ids and rejects misaligned ids", async () => {
    const fixture = await finishedTurnsFixture(() => []);
    const other = await finishedTurnsFixture(() => []);
    // A finished turn of a sibling session in the same workspace, so only the
    // session filter (not workspace scoping) can keep its id out.
    const sibling = await createSession(client.db, {
      accountId: fixture.grant.accountId,
      workspaceId: fixture.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const [siblingTurn] = await withWorkspaceRls(client.db, fixture.workspaceId, (db) =>
      db
        .insert(schema.sessionTurns)
        .values({
          accountId: fixture.grant.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: sibling.id,
          triggerEventId: crypto.randomUUID(),
          temporalWorkflowId: `session-${sibling.id}`,
          status: "completed",
          source: "user",
          prompt: "Sibling question",
          position: 0,
          resources: [],
          tools: [],
          model: "scripted-compactor",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        })
        .returning(),
    );
    const input = {
      accountId: fixture.grant.accountId,
      workspaceId: fixture.workspaceId,
      sessionId: fixture.session.id,
      turnId: fixture.scope.turnId,
      expectedExecutionGeneration: fixture.scope.executionGeneration,
      expectedAttemptId: fixture.scope.attemptId,
      summaryItem: { type: "message", role: "user", content: "Checkpoint" },
    };
    const replacementItems = [
      "own finished turn",
      "running turn",
      "sibling session's turn",
      "other workspace's turn",
      "malformed id",
      "upper-cased id",
      "no id",
    ].map((text) => ({ type: "message", role: "user", content: text }));
    await expect(
      applyContextCompaction(client.db, {
        ...input,
        replacementItems,
        replacementTurnIds: [fixture.turnA.id],
      }),
    ).rejects.toThrow("align");
    const applied = await applyContextCompaction(client.db, {
      ...input,
      replacementItems,
      replacementTurnIds: [
        fixture.turnA.id,
        fixture.scope.turnId,
        siblingTurn!.id,
        other.turnA.id,
        "not-a-uuid'; select 1; --",
        fixture.turnB.id.toUpperCase(),
        null,
      ],
    });
    expect(applied.applied).toBe(true);
    const active = await getActiveSessionHistoryItemsPaged(
      client.db,
      fixture.workspaceId,
      fixture.session.id,
    );
    expect(active.slice(0, replacementItems.length).map((row) => row.turnId)).toEqual([
      fixture.turnA.id,
      fixture.scope.turnId,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  test("does not touch durable history when provider accounting is below threshold", async () => {
    const inaccessibleDb = new Proxy(
      {},
      {
        get() {
          throw new Error("durable history was touched");
        },
      },
    ) as Database;
    const scope = {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      executionGeneration: 1,
      attemptId: crypto.randomUUID(),
    };
    const settings = testSettings({
      contextWindowTokens: 272_000,
      contextAutoCompactThresholdTokens: 244_800,
    });

    await expect(maybeCompactContext(inaccessibleDb, settings, scope, 244_799)).resolves.toEqual({
      compacted: false,
      reason: "below_threshold",
      events: [],
      requestConsumed: false,
    });
    await expect(maybeCompactContext(inaccessibleDb, settings, scope, 244_800)).rejects.toThrow(
      "durable history was touched",
    );
  });

  test("rejects an oversized active UTF-8 JSON transcript before paged item decoding", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "History envelope test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "History envelope test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values([
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          item: { type: "message", role: "user", content: "x".repeat(4_096) },
        },
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 1,
          item: { type: "message", role: "assistant", content: [{ type: "text", text: "ok" }] },
        },
      ]);
    });

    const read = getActiveSessionHistoryItemsPaged(
      client.db,
      grant.workspaceId!,
      session.id,
      16,
      1_024,
    );
    await expect(read).rejects.toBeInstanceOf(ActiveSessionHistoryLimitExceededError);
    await expect(read).rejects.toMatchObject({
      code: "active_history_too_large",
      maximumBytes: 1_024,
      actualBytes: expect.any(Number),
    });

    await expect(
      getActiveSessionHistoryItemsPaged(client.db, grant.workspaceId!, session.id, 16, 100_000, 1),
    ).rejects.toMatchObject({ limitKind: "rows", actual: 2, maximum: 1 });
    await expect(
      getActiveSessionHistoryItemsPaged(
        client.db,
        grant.workspaceId!,
        session.id,
        16,
        100_000,
        10,
        1,
      ),
    ).rejects.toMatchObject({ limitKind: "json_nodes", actual: 2, maximum: 1 });
    await expect(
      getActiveSessionHistoryItemsPaged(
        client.db,
        grant.workspaceId!,
        session.id,
        16,
        100_000,
        10,
        100,
        1,
      ),
    ).rejects.toMatchObject({ limitKind: "json_properties", actual: 2, maximum: 1 });
  });

  test("refuses to save an approval RunState over any materialization bound", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "RunState envelope test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "RunState envelope test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });

    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    const saveInput = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn.id,
      expectedExecutionGeneration: turn.executionGeneration,
      expectedAttemptId: attemptId,
      pendingApprovals: [] as unknown[],
    };
    await expect(
      saveRunState(client.db, {
        ...saveInput,
        serializedRunState: JSON.stringify({ text: "x".repeat(32 * 1024 * 1024) }),
      }),
    ).rejects.toMatchObject({ limitKind: "json_bytes" });
    await expect(
      saveRunState(client.db, {
        ...saveInput,
        serializedRunState: `{"history":[${"0,".repeat(200_000)}0]}`,
      }),
    ).rejects.toMatchObject({ limitKind: "json_nodes" });
    await expect(
      saveRunState(client.db, {
        ...saveInput,
        serializedRunState: `{${Array.from(
          { length: 32_769 },
          (_, index) => `"property_${index}":0`,
        ).join(",")}}`,
      }),
    ).rejects.toMatchObject({ limitKind: "json_properties" });
    await expect(
      saveRunState(client.db, {
        ...saveInput,
        serializedRunState: '{"schemaVersion":"test","history":[]}',
        pendingApprovals: Array.from({ length: 257 }, (_, index) => ({ id: index })),
      }),
    ).rejects.toMatchObject({ limitKind: "pending_approval_items" });
  });

  test.each(["chat", "responses"] as const)(
    "an idle checkpoint on a %s route summarizes on the prepared agent request without running a model turn",
    async (api) => {
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `account-${suffix}`,
        accountName: "Compaction activity test",
        workspaceExternalSource: "test",
        workspaceExternalId: `workspace-${suffix}`,
        workspaceName: "Compaction activity test",
        subjectId: `subject-${suffix}`,
      });
      const grant = access.workspaceGrants[0]!;
      const session = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "initial",
        resources: [],
        metadata: {},
        model: "scripted-compactor",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        await db.insert(schema.sessionHistoryItems).values([
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            position: 0,
            item: {
              type: "message",
              role: "user",
              content: "build the queue correctly",
            },
          },
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            position: 1,
            item: {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: "working notes that should be summarized ".repeat(1_000),
                },
              ],
            },
          },
        ]);
      });
      await requestSessionCompaction(client.db, grant.workspaceId!, session.id);

      // The idle checkpoint prepares the agent's ordinary request (instructions
      // and tools) and summarizes on exactly that prefix, so it reads the chat's
      // warm prompt cache; a chat route sends it through the route's own model.
      // No ordinary model turn runs: the agent's model is never called. Both
      // wires store the same compacted history.
      const agentModel = new ScriptedModel("an idle checkpoint must not run a model turn");
      const summaryText =
        "The user is building a correct queue and the implementation is in progress.";
      const summaryModel = new ScriptedModel([
        {
          id: "chatcmpl-compaction",
          inputTokens: 1_234,
          outputText: summaryText,
          // The route's chat model reports the finish reason; only `stop` is a summary.
          providerData: { finish_reason: "stop" },
        },
      ]);
      const responsesCheckpoints: Array<{ input: unknown[]; prepared: boolean }> = [];
      const recorded = recordingCheckpointRuntime(agentModel);
      const productionRuntime = recorded.runtime;
      const runtime: OpenGeniRuntime = {
        ...productionRuntime,
        configure: () => undefined,
        resolveTurnModel: () => ({
          client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
          model: summaryModel,
          provider: {
            id: "test-chat",
            label: "Test chat",
            kind: "api-key",
            api,
            builtin: false,
          },
          configured: {
            id: "scripted-compactor",
            label: "Scripted compactor",
            providerId: "test-chat",
            providerLabel: "Test chat",
            api,
            contextWindowTokens: 250_000,
            effectiveContextWindowTokens: 250_000,
            autoCompactTokenLimit: 225_000,
            reasoningEffort: false,
            hostedWebSearch: false,
            // A Responses route reads its declared capabilities to build the agent.
            ...(api === "responses"
              ? {
                  capabilities: {
                    inputModalities: ["text"],
                    latencyModes: [],
                    reasoning: { runnable: false, efforts: [], summaries: [] },
                    hostedTools: { imageGeneration: { runnable: false } },
                  },
                }
              : {}),
            // The summarizer's route; its claim is recorded on the usage event.
            residency: {
              geography: "eu",
              deploymentType: "self_hosted",
              regions: [],
              evidence: {
                source: "operator_declaration",
                reference: "compactor on internal-host-1",
                verifiedAt: null,
              },
            },
          },
        }),
      };
      const bus = new MemoryEventBus();
      const activities = createActivityTestHarness({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          openaiModel: "scripted-compactor",
          sandboxBackend: "none",
        }),
        db: client.db,
        bus,
        runtime,
        // The Responses checkpoint request itself is covered by the prompt-prefix
        // invariant suite; here it only has to answer with the same summary.
        ...(api === "responses"
          ? {
              summarizeContextForCompaction: async (
                _settings: unknown,
                input: unknown[],
                options: { preparedRequest?: unknown },
              ) => {
                responsesCheckpoints.push({
                  input,
                  prepared: options.preparedRequest !== undefined,
                });
                return "The user is building a correct queue and the implementation is in progress.";
              },
            }
          : {}),
      });

      const attemptId = crypto.randomUUID();
      const result = await activities.runAgentTurn({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });

      expect(result).toMatchObject({ status: "idle", attemptId });
      if (result.status === "unclaimed") throw new Error("Compaction was not claimed");
      const turn = await getSessionTurn(client.db, grant.workspaceId!, result.turnId);
      expect(turn?.source).toBe("compaction");
      expect(agentModel.calls).toBe(0);
      // No sandbox started and no tool executed.
      expect(recorded.sandboxStarts).toEqual([]);
      expect(recorded.toolCalls).toEqual([]);
      if (api === "responses") {
        expect(summaryModel.calls).toBe(0);
        expect(responsesCheckpoints).toHaveLength(1);
        expect(responsesCheckpoints[0]!.prepared).toBe(true);
        expect(responsesCheckpoints[0]!.input.at(-1)).toMatchObject({
          role: "user",
          content: COMPACTION_PROMPT,
        });
      } else {
        expect(summaryModel.calls).toBe(1);
        const compactionRequest = summaryModel.requests[0]!;
        // The agent's own prefix: its instructions and tool surface.
        expect(typeof compactionRequest.systemInstructions).toBe("string");
        expect(String(compactionRequest.systemInstructions).length).toBeGreaterThan(0);
        const compactionInput = compactionRequest.input as Array<Record<string, unknown>>;
        expect(compactionInput[0]).toMatchObject({
          role: "user",
          content: "build the queue correctly",
        });
        // The ordinary request's input (stored history, then this turn's own
        // continuation and context items), then the checkpoint prompt and, with
        // tools, the text-only instruction.
        expect(compactionRequest.tools.length).toBeGreaterThan(0);
        expect(compactionInput.slice(-2)).toEqual([
          { type: "message", role: "user", content: COMPACTION_PROMPT },
          { type: "message", role: "user", content: PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION },
        ]);
      }
      expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
        false,
      );
      expect(turn?.status).toBe("completed");
      const activeHistory = await getActiveSessionHistoryItems(
        client.db,
        grant.workspaceId!,
        session.id,
      );
      // The turn's context items, recorded before the checkpoint, stay ahead of
      // the retained request and the summary, as on every prepared route.
      expect(activeHistory.map((row) => row.item)).toEqual([
        expect.objectContaining({
          type: "message",
          role: "developer",
          content: expect.stringContaining("<opengeni_workspace_governance>"),
        }),
        expect.objectContaining({
          type: "message",
          role: "developer",
          content: expect.stringContaining("<opengeni_skill_catalog>"),
        }),
        { type: "message", role: "user", content: "build the queue correctly" },
        expect.objectContaining({
          type: "message",
          role: "user",
          content: expect.stringContaining("The user is building a correct queue"),
        }),
      ]);
      const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
        after: 0,
        limit: 100,
      });
      expect(events.map((event) => event.type)).toContain("session.context.compaction.requested");
      expect(events.map((event) => event.type)).toContain("session.context.compaction.started");
      expect(events.map((event) => event.type)).toContain("session.context.compacted");
      expect(events.map((event) => event.type)).toContain("turn.completed");
      if (api === "chat")
        expect(events.filter((event) => event.type === "agent.model.usage")).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({
              sourceKey: "chatcmpl-compaction",
              inputTokens: 1_234,
              outputTokens: summaryText.length,
              processingResidency: { geography: "eu", deploymentType: "self_hosted", regions: [] },
            }),
          }),
        ]);
      expect(JSON.stringify(events)).not.toContain("internal-host-1");
    },
  );

  test("uses the injected summarizer when model resolution is unavailable", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Injected compaction summarizer test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Injected compaction summarizer test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values([
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          item: { type: "message", role: "user", content: "retain this request" },
        },
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 1,
          item: {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "summarize these bounded notes ".repeat(1_000),
              },
            ],
          },
        },
      ]);
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);

    let injectedSummarizerCalls = 0;
    let forbiddenRuntimeCalls = 0;
    const forbid = () => {
      forbiddenRuntimeCalls += 1;
      throw new Error("null-resolution compaction entered the agent/sandbox runtime");
    };
    const runtime = {
      configure: () => undefined,
      resolveTurnModel: () => null,
      buildAgent: forbid,
      prepareTools: forbid,
      prepareInput: forbid,
      runStream: forbid,
      serializeApprovals: forbid,
    } as unknown as OpenGeniRuntime;
    const bus = new MemoryEventBus();
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiApiKey: "unused-test-key",
        openaiBaseUrl: "http://127.0.0.1:9/v1",
        openaiModel: "scripted-compactor",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus,
      runtime,
      summarizeContextForCompaction: async (_settings, input, options) => {
        injectedSummarizerCalls += 1;
        expect(input.length).toBeGreaterThan(1);
        expect(options.model).toBe("scripted-compactor");
        return "Injected deterministic compaction summary.";
      },
    });

    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });

    expect(result).toMatchObject({ status: "idle", attemptId });
    if (result.status === "unclaimed") throw new Error("Compaction was not claimed");
    expect(injectedSummarizerCalls).toBe(1);
    expect(forbiddenRuntimeCalls).toBe(0);
    expect(await getSessionTurn(client.db, grant.workspaceId!, result.turnId)).toMatchObject({
      source: "compaction",
      status: "completed",
    });
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([
      { type: "message", role: "user", content: "retain this request" },
      expect.objectContaining({
        type: "message",
        role: "user",
        content: expect.stringContaining("Injected deterministic compaction summary"),
      }),
    ]);
  });

  test("never replays an invalidated provider artifact into the compaction model", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Invalidated compaction artifact test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Invalidated compaction artifact test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const invalidatedAt = new Date();
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values([
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          item: { type: "message", role: "user", content: "x".repeat(40_000) },
        },
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 1,
          item: {
            type: "reasoning",
            id: "rs_rejected",
            providerData: { encrypted_content: "must-never-replay" },
          },
          providerArtifactInvalidatedAt: invalidatedAt,
          providerArtifactInvalidationReason: "encrypted_content_rejected",
          providerArtifactInvalidatedByAttemptId: crypto.randomUUID(),
        },
      ]);
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    let summarizerInput: Array<Record<string, unknown>> = [];

    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 100_000 }),
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
      },
      null,
      async (_settings, input) => {
        summarizerInput = input;
        return "Safe compacted context.";
      },
      {
        force: true,
        trigger: "operator",
        codexAccount: { currentCodexCredentialId: null },
      },
    );

    expect(outcome).toMatchObject({ compacted: false, reason: "replacement_not_smaller" });
    expect(summarizerInput.length).toBeGreaterThan(0);
    expect(summarizerInput.some((item) => item.type === "reasoning")).toBe(false);
    expect(JSON.stringify(summarizerInput)).not.toContain("must-never-replay");
  });

  test("compacts the model-safe view while retaining canonical attachment refs", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Attachment compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Attachment compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const attachmentRefs = [{ kind: "file", fileId: "00000000-0000-4000-8000-000000000081" }];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values([
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          pastedTextProjection: {},
          item: {
            type: "message",
            role: "user",
            content: "inspect the retained attachment",
            [MODEL_ATTACHMENT_REFS_FIELD]: attachmentRefs,
          },
        },
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 1,
          item: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "working notes ".repeat(20_000) }],
          },
        },
      ]);
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    let summarizerInput: Array<Record<string, unknown>> = [];

    const scope = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn.id,
      executionGeneration: turn.executionGeneration,
      attemptId,
    };
    let writes = 0;
    const projectModelInput = createModelHistoryAttachmentProjector(
      { supportsImageInput: false, inputFileMediaTypes: [], pastedTextBudgetBytes: 100 },
      async () => {
        throw new Error("must not download a receipt");
      },
      async () => [
        {
          id: attachmentRefs[0]!.fileId,
          workspaceId: scope.workspaceId,
          status: "ready",
          filename: "paste.txt",
          safeFilename: "paste.txt",
          contentType: "text/plain",
          sizeBytes: 101,
          sha256: "1".repeat(64),
          pastedText: { lines: 31 },
          bucket: "files",
          objectKey: "paste",
          createdAt: session.createdAt,
          updatedAt: session.createdAt,
        },
      ],
      async (additions) => {
        writes++;
        expect(await pinHistoryPasteProjections(client.db, scope, additions)).toBe(true);
      },
    );
    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 100_000 }),
      scope,
      null,
      async (_settings, input) => {
        summarizerInput = input;
        return "The user asked to inspect the retained attachment.";
      },
      { force: true, trigger: "operator", projectModelInput },
    );

    expect(outcome).toMatchObject({ compacted: true });
    expect(writes).toBe(1);
    expect(JSON.stringify(summarizerInput)).toContain("too long to show here in full");
    expect(JSON.stringify(summarizerInput)).not.toContain(MODEL_ATTACHMENT_REFS_FIELD);
    const active = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).map((row) => row.item);
    expect(active.find((item) => item.role === "user")).toMatchObject({
      [MODEL_ATTACHMENT_REFS_FIELD]: attachmentRefs,
    });
    expect(JSON.stringify(active)).not.toContain("opengeni_attachment_occurrence");
    const replay = await readActiveSessionHistory(client.db, grant.workspaceId!, session.id);
    expect(replay.items.find((row) => row.item.role === "user")?.pastedTextProjection).toEqual({
      0: "receipt",
    });
  });

  test("an earlier attachment is catalogued with its upload time before the latest request", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Attachment catalog test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Attachment catalog test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const fileId = crypto.randomUUID();
    const message = (position: number, role: string, content: string, extra = {}) => ({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      position,
      item: { type: "message", role, content, ...extra },
    });
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.files).values({
        id: fileId,
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        status: "ready",
        filename: "dashboard.png",
        safeFilename: "dashboard.png",
        contentType: "image/png",
        sizeBytes: 10,
        bucket: "test",
        objectKey: `test/${fileId}`,
        createdAt: new Date("2026-10-09T08:15:00.000Z"),
      });
      await db.insert(schema.sessionHistoryItems).values([
        message(0, "user", "look at this dashboard", {
          [MODEL_ATTACHMENT_REFS_FIELD]: [{ kind: "file", fileId }],
        }),
        message(1, "user", "x".repeat(100_000)),
        message(2, "assistant", "working notes ".repeat(20_000)),
        message(3, "user", "how does the pricing work?"),
      ]);
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );

    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 100_000 }),
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        attemptId,
      },
      null,
      async () => "The user shared a dashboard and then asked about pricing.",
      { force: true, trigger: "operator" },
    );

    expect(outcome).toMatchObject({ compacted: true });
    const active = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).map((row) => row.item);
    const catalog = active.findIndex((item) => JSON.stringify(item).includes(fileId));
    const latest = active.findIndex((item) => item.content === "how does the pricing work?");
    expect(catalog).toBeGreaterThan(-1);
    expect(latest).toBeGreaterThan(catalog);
    expect(active[catalog]).toMatchObject({ role: "system" });
    expect(String(active[catalog]!.content)).toContain(
      `- fileId=${fileId}; uploaded Friday 2026-10-09 08:15 UTC;`,
    );
  });

  test("a failed standalone summary consumes the request once and preserves active history", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Failed standalone compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Failed standalone compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "preserve this request" },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        // Short enough that trimming cannot shrink it, so the failure stands.
        content: [{ type: "output_text", text: "work in progress" }],
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);

    const runtime = {
      configure: () => undefined,
      resolveTurnModel: () => ({
        client: {
          chat: {
            completions: {
              create: async () => ({
                id: "chatcmpl-empty",
                usage: {
                  prompt_tokens: 100,
                  completion_tokens: 0,
                  total_tokens: 100,
                },
                choices: [{ message: { content: "" }, finish_reason: "stop" }],
              }),
            },
          },
        },
        provider: {
          id: "test-chat",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
        configured: {
          id: "scripted-compactor",
          contextWindowTokens: 250_000,
          effectiveContextWindowTokens: 250_000,
          autoCompactLimitTokens: 225_000,
          hostedWebSearch: false,
        },
      }),
      buildAgent: () => {
        throw new Error("failed standalone compaction entered the agent runtime");
      },
      prepareTools: () => {
        throw new Error("failed standalone compaction prepared tools");
      },
      prepareInput: () => {
        throw new Error("failed standalone compaction prepared input");
      },
      runStream: () => {
        throw new Error("failed standalone compaction started inference");
      },
      serializeApprovals: () => {
        throw new Error("failed standalone compaction serialized approvals");
      },
    } as unknown as OpenGeniRuntime;
    const bus = new MemoryEventBus();
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-compactor",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus,
      ...standaloneChatCompaction(runtime),
    });

    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });

    expect(result).toMatchObject({ status: "idle", attemptId });
    if (result.status === "unclaimed") throw new Error("Compaction was not claimed");
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual(originalItems);
    const turn = await getSessionTurn(client.db, grant.workspaceId!, result.turnId);
    expect(turn).toMatchObject({ source: "compaction", status: "failed" });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: null,
    });
    const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
      after: 0,
      limit: 100,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.context.compaction.skipped",
        payload: { reason: "summarization_failed" },
      }),
    );
    expect(
      events.filter((event) => event.type === "session.context.compaction.requested"),
    ).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn.failed",
        payload: expect.objectContaining({
          code: "context_compaction_failed",
          retryable: false,
          recovery: "user_message",
        }),
      }),
    );
  });

  test("a prepared chat checkpoint that ends without a stop finish preserves active history", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Failed prepared chat compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Failed prepared chat compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "preserve this request" },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        // Short enough that trimming cannot shrink it, so the failure stands.
        content: [{ type: "output_text", text: "work in progress" }],
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);

    // The route's chat model answers the prepared checkpoint with text that a
    // content filter stopped: not a summary, whatever text came before it.
    const agentModel = new ScriptedModel("a checkpoint must not run a model turn");
    const summaryModel = new ScriptedModel([
      {
        id: "chatcmpl-filtered",
        inputTokens: 100,
        outputText: "A partial summary the filter cut off",
        providerData: { finish_reason: "content_filter" },
      },
    ]);
    const recorded = recordingCheckpointRuntime(agentModel);
    const productionRuntime = recorded.runtime;
    const runtime: OpenGeniRuntime = {
      ...productionRuntime,
      configure: () => undefined,
      resolveTurnModel: () => ({
        client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
        model: summaryModel,
        provider: {
          id: "test-chat",
          label: "Test chat",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
        configured: {
          id: "scripted-compactor",
          label: "Scripted compactor",
          providerId: "test-chat",
          providerLabel: "Test chat",
          api: "chat",
          contextWindowTokens: 250_000,
          effectiveContextWindowTokens: 250_000,
          autoCompactTokenLimit: 225_000,
          reasoningEffort: false,
          hostedWebSearch: false,
        },
      }),
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-compactor",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      runtime,
    });

    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });

    expect(result).toMatchObject({ status: "idle", attemptId });
    if (result.status === "unclaimed") throw new Error("Compaction was not claimed");
    // The checkpoint ran once on the prepared prefix, through the route's model.
    expect(summaryModel.calls).toBe(1);
    expect(summaryModel.requests[0]!.tools.length).toBeGreaterThan(0);
    expect(agentModel.calls).toBe(0);
    expect(recorded.sandboxStarts).toEqual([]);
    expect(recorded.toolCalls).toEqual([]);
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    // The active history is unchanged. As on every prepared route, the turn's
    // context items were recorded before the checkpoint and stay after it.
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([
      ...originalItems,
      expect.objectContaining({
        type: "message",
        role: "developer",
        content: expect.stringContaining("<opengeni_workspace_governance>"),
      }),
      expect.objectContaining({
        type: "message",
        role: "developer",
        content: expect.stringContaining("<opengeni_skill_catalog>"),
      }),
    ]);
    const turn = await getSessionTurn(client.db, grant.workspaceId!, result.turnId);
    expect(turn).toMatchObject({ source: "compaction", status: "failed" });
    const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
      after: 0,
      limit: 100,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.context.compaction.skipped",
        payload: { reason: "summarization_failed" },
      }),
    );
    expect(
      events.filter((event) => event.type === "session.context.compaction.requested"),
    ).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn.failed",
        payload: expect.objectContaining({
          code: "context_compaction_failed",
          retryable: false,
          recovery: "user_message",
        }),
      }),
    );
    expect(JSON.stringify(events)).not.toContain("A partial summary the filter cut off");
  });

  test("a definitive provider rejection trims history, or persists its record and message on the failure when trimming cannot help", async () => {
    const providerMessage = "Invalid value for 'input[1].content': private conversation text";
    const providerRejection = {
      httpStatus: 400,
      type: "invalid_request_error",
      code: "invalid_value",
      param: "input[1].content",
      requestId: "req_rejected_fixture",
    };
    const runRejected = async (assistantText: string) => {
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `account-${suffix}`,
        accountName: "Rejected standalone compaction test",
        workspaceExternalSource: "test",
        workspaceExternalId: `workspace-${suffix}`,
        workspaceName: "Rejected standalone compaction test",
        subjectId: `subject-${suffix}`,
      });
      const grant = access.workspaceGrants[0]!;
      const session = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "initial",
        resources: [],
        metadata: {},
        model: "scripted-compactor",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      const originalItems = [
        { type: "message", role: "user", content: "preserve this request" },
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: assistantText }],
        },
      ];
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        await db.insert(schema.sessionHistoryItems).values(
          originalItems.map((item, position) => ({
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            position,
            item,
          })),
        );
      });
      await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
      let summaryRequests = 0;
      const runtime = {
        configure: () => undefined,
        resolveTurnModel: () => ({
          client: {
            chat: {
              completions: {
                create: async () => {
                  summaryRequests += 1;
                  throw Object.assign(new Error(`400 ${providerMessage}`), {
                    status: 400,
                    type: "invalid_request_error",
                    code: "invalid_value",
                    param: "input[1].content",
                    requestID: "req_rejected_fixture",
                    error: {
                      type: "invalid_request_error",
                      code: "invalid_value",
                      param: "input[1].content",
                      message: providerMessage,
                    },
                  });
                },
              },
            },
          },
          provider: {
            id: "test-chat",
            kind: "api-key",
            api: "chat",
            builtin: false,
          },
          configured: {
            id: "scripted-compactor",
            contextWindowTokens: 250_000,
            effectiveContextWindowTokens: 250_000,
            autoCompactLimitTokens: 225_000,
            hostedWebSearch: false,
          },
        }),
        buildAgent: () => {
          throw new Error("rejected standalone compaction entered the agent runtime");
        },
        prepareTools: () => {
          throw new Error("rejected standalone compaction prepared tools");
        },
        prepareInput: () => {
          throw new Error("rejected standalone compaction prepared input");
        },
        runStream: () => {
          throw new Error("rejected standalone compaction started inference");
        },
        serializeApprovals: () => {
          throw new Error("rejected standalone compaction serialized approvals");
        },
      } as unknown as OpenGeniRuntime;
      const activities = createActivityTestHarness({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          openaiModel: "scripted-compactor",
          sandboxBackend: "none",
        }),
        db: client.db,
        bus: new MemoryEventBus(),
        ...standaloneChatCompaction(runtime),
      });
      const attemptId = crypto.randomUUID();
      const result = await activities.runAgentTurn({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });
      expect(result).toMatchObject({ status: "idle", attemptId });
      if (result.status === "unclaimed") throw new Error("Compaction was not claimed");
      return {
        originalItems,
        summaryRequests,
        active: (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
          (row) => row.item,
        ),
        turn: await getSessionTurn(client.db, grant.workspaceId!, result.turnId),
        events: await listSessionEvents(client.db, grant.workspaceId!, session.id, {
          after: 0,
          limit: 100,
        }),
      };
    };

    // A long reply: the chat's model refused to summarize, so older content is
    // trimmed instead and the request survives. No other model is asked.
    const trimmed = await runRejected("work in progress ".repeat(1_000));
    // A plain chat-completions provider is not retried without its output cap.
    expect(trimmed.summaryRequests).toBe(1);
    expect(trimmed.turn).toMatchObject({ source: "compaction", status: "completed" });
    expect(trimmed.active).not.toEqual(trimmed.originalItems);
    expect(trimmed.active).toContainEqual(
      expect.objectContaining({ role: "user", content: "preserve this request" }),
    );
    const notice = trimmed.active.find(
      (item) => typeof item.content === "string" && item.content.startsWith(TRIMMED_CONTEXT_NOTICE),
    );
    expect(notice).toBeDefined();
    expect(JSON.stringify(trimmed.active)).not.toContain("work in progress ".repeat(200));
    expect(trimmed.events.some((event) => event.type === "turn.failed")).toBe(false);
    const compacted = trimmed.events.find((event) => event.type === "session.context.compacted");
    expect(compacted?.payload).toMatchObject({
      trigger: "operator",
      implementation: DETERMINISTIC_TRIM_COMPACTION_IMPLEMENTATION,
      fallback: { reason: "provider_rejected", providerRejection, providerMessage },
    });
    expect(compacted?.payload).not.toHaveProperty("compactionInputProviderCalls");

    // A history trimming cannot shrink fails as before, now with the
    // provider's message on the session's own events.
    const failedRun = await runRejected("work in progress");
    expect(failedRun.active).toEqual(failedRun.originalItems);
    expect(failedRun.turn).toMatchObject({ source: "compaction", status: "failed" });
    expect(failedRun.events).toContainEqual(
      expect.objectContaining({
        type: "session.context.compaction.skipped",
        payload: { reason: "summarization_failed", providerRejection, providerMessage },
      }),
    );
    const failed = failedRun.events.find((event) => event.type === "turn.failed");
    expect(failed?.payload).toMatchObject({
      code: "context_compaction_failed",
      retryable: false,
      recovery: "user_message",
      compacted: false,
      providerRejection,
      providerMessage,
    });
    const failureText = String(failed?.payload.error);
    expect(failureText).toContain(
      "the model provider rejected the compaction request (HTTP 400 invalid_request_error invalid_value; param input[1].content; request req_rejected_fixture). Active history was preserved.",
    );
    expect(failureText).toContain("start a new session");
    // The provider's message stays in the structured field only.
    expect(failureText).not.toContain(providerMessage);
  });

  test("standalone compaction recovers after throttling on a fresh worker and clears recovery tracking", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Transient standalone compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Transient standalone compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      {
        type: "message",
        role: "user",
        content: "preserve this transient request",
      },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "work in progress ".repeat(1_000) }],
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const makeRuntime = (fail: boolean) =>
      ({
        configure: () => undefined,
        resolveTurnModel: () => ({
          client: {
            chat: {
              completions: {
                create: async () => {
                  if (fail) throw Object.assign(new Error("Too Many Requests"), { status: 429 });
                  return {
                    id: "chatcmpl-compaction-recovered",
                    usage: { prompt_tokens: 1234, completion_tokens: 20, total_tokens: 1254 },
                    choices: [
                      {
                        message: { content: "Preserve the request and continue the work." },
                        finish_reason: "stop",
                      },
                    ],
                  };
                },
              },
            },
          },
          provider: {
            id: "test-chat",
            kind: "api-key",
            api: "chat",
            builtin: false,
          },
          configured: {
            id: "scripted-compactor",
            contextWindowTokens: 250_000,
            effectiveContextWindowTokens: 250_000,
            autoCompactLimitTokens: 225_000,
            hostedWebSearch: false,
          },
        }),
        buildAgent: () => {
          throw new Error("transient standalone compaction entered the agent runtime");
        },
        prepareTools: () => {
          throw new Error("transient standalone compaction prepared tools");
        },
        prepareInput: () => {
          throw new Error("transient standalone compaction prepared input");
        },
        runStream: () => {
          throw new Error("transient standalone compaction started inference");
        },
        serializeApprovals: () => {
          throw new Error("transient standalone compaction serialized approvals");
        },
      }) as unknown as OpenGeniRuntime;
    const bus = new MemoryEventBus();
    const settings = testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-compactor",
      sandboxBackend: "none",
    });
    const observability = createObservability(settings, { component: "worker-turn" });
    const activities = createActivityTestHarness({
      settings,
      db: client.db,
      bus,
      ...standaloneChatCompaction(makeRuntime(true)),
      observability,
    });

    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });

    expect(result).toMatchObject({ status: "recovering", attemptId });
    if (result.status === "unclaimed") throw new Error("Compaction was not claimed");
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual(originalItems);
    expect(await getSessionTurn(client.db, grant.workspaceId!, result.turnId)).toMatchObject({
      source: "compaction",
      status: "recovering",
    });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "recovering",
      activeTurnId: result.turnId,
    });
    const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
      after: 0,
      limit: 100,
    });
    expect(events.map((event) => event.type)).not.toContain("session.context.compaction.skipped");
    expect(events).toContainEqual(expect.objectContaining({ type: "turn.recovery.requested" }));
    const held = await getSessionTurn(client.db, grant.workspaceId!, result.turnId);
    expect(held?.metadata).toMatchObject({
      providerRecoveryCount: 1,
      providerRecoveryReason: "provider_rate_limited",
    });
    const resumed = await createActivityTestHarness({
      settings,
      db: client.db,
      bus,
      ...standaloneChatCompaction(makeRuntime(false)),
      observability,
    }).runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(resumed).toMatchObject({ status: "idle", turnId: result.turnId });
    const completed = await getSessionTurn(client.db, grant.workspaceId!, result.turnId);
    expect(completed?.metadata.providerRecoveryCount).toBeUndefined();
    expect(completed?.metadata.providerRecoveryStartedAt).toBeUndefined();
    expect(completed?.metadata.providerRecoveryReason).toBeUndefined();
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_model_recovery_total\{[^}]*outcome="scheduled"[^}]*\} 1/);
    expect(metrics).toMatch(/opengeni_model_recovery_total\{[^}]*outcome="recovered"[^}]*\} 1/);
  }, 60_000);

  test("a transient /compact inside a queued user turn preserves the request for same-turn recovery", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Transient in-turn compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Transient in-turn compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "continue after the checkpoint provider recovers",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
      goal: null,
    });
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        position: 0,
        item: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "prior work ".repeat(1_000) }],
        },
      });
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);

    const runtime = {
      configure: () => undefined,
      resolveTurnModel: () => ({
        client: {
          chat: {
            completions: {
              create: async () => {
                throw Object.assign(new Error("temporary provider outage"), {
                  status: 503,
                  code: "server_error",
                });
              },
            },
          },
        },
        provider: {
          id: "test-chat",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
        configured: {
          id: "scripted-compactor",
          contextWindowTokens: 250_000,
          effectiveContextWindowTokens: 250_000,
          autoCompactLimitTokens: 225_000,
          hostedWebSearch: false,
        },
      }),
      prepareTools: async () => ({
        mcpServers: [],
        resolvedMcpConnectionIds: new Map<string, string>(),
        codexConnectorNamespaces: new Set<string>(),
        close: async () => undefined,
      }),
      buildAgent: () => ({ instructions: "" }),
      prepareInput: () => {
        throw new Error("transient in-turn compaction prepared model input");
      },
      runStream: () => {
        throw new Error("transient in-turn compaction started inference");
      },
      serializeApprovals: () => {
        throw new Error("transient in-turn compaction serialized approvals");
      },
    } as unknown as OpenGeniRuntime;
    const bus = new MemoryEventBus();
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-compactor",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus,
      ...standaloneChatCompaction(runtime),
    });

    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });

    expect(result).toMatchObject({ status: "recovering", attemptId });
    if (result.status === "unclaimed") throw new Error("User turn was not claimed");
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
    expect(await getSessionTurn(client.db, grant.workspaceId!, result.turnId)).toMatchObject({
      source: "user",
      status: "recovering",
    });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "recovering",
      activeTurnId: result.turnId,
    });
    const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
      after: 0,
      limit: 100,
    });
    expect(events.map((event) => event.type)).not.toContain("session.context.compaction.skipped");
    expect(events).toContainEqual(expect.objectContaining({ type: "turn.recovery.requested" }));
  });

  test("Steer waits for in-turn compaction and supersedes before inference resumes", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Deferred Steer compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Deferred Steer compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "continue after safely compacting the prior work",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
      goal: null,
    });
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        position: 0,
        item: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "large prior work ".repeat(2_000) }],
        },
      });
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);

    let signalSummaryStarted!: () => void;
    const summaryStarted = new Promise<void>((resolve) => {
      signalSummaryStarted = resolve;
    });
    let releaseSummary!: () => void;
    const summaryRelease = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    let compactionCalls = 0;
    let forbiddenInferenceCalls = 0;
    const runtime = {
      configure: () => undefined,
      resolveTurnModel: () => ({
        client: {
          chat: {
            completions: {
              create: async () => {
                compactionCalls += 1;
                signalSummaryStarted();
                await summaryRelease;
                return {
                  id: "chatcmpl-deferred-steer",
                  usage: {
                    prompt_tokens: 2_000,
                    completion_tokens: 20,
                    total_tokens: 2_020,
                  },
                  choices: [
                    {
                      message: {
                        content: "The prior work was compacted before changing direction.",
                      },
                      finish_reason: "stop",
                    },
                  ],
                };
              },
            },
          },
        },
        provider: {
          id: "test-chat",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
        configured: {
          id: "scripted-compactor",
          contextWindowTokens: 250_000,
          effectiveContextWindowTokens: 250_000,
          autoCompactLimitTokens: 225_000,
          hostedWebSearch: false,
        },
      }),
      prepareTools: async () => ({
        mcpServers: [],
        resolvedMcpConnectionIds: new Map<string, string>(),
        codexConnectorNamespaces: new Set<string>(),
        close: async () => undefined,
      }),
      buildAgent: () => ({ instructions: "" }),
      prepareInput: () => {
        forbiddenInferenceCalls += 1;
        throw new Error("deferred Steer prepared inference after compaction");
      },
      runStream: () => {
        forbiddenInferenceCalls += 1;
        throw new Error("deferred Steer started inference after compaction");
      },
      serializeApprovals: () => {
        throw new Error("deferred Steer serialized approvals");
      },
    } as unknown as OpenGeniRuntime;
    const bus = new MemoryEventBus();
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-compactor",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus,
      ...standaloneChatCompaction(runtime),
    });

    const attemptId = crypto.randomUUID();
    const runPromise = activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    await summaryStarted;

    let steered: Awaited<ReturnType<typeof submitHumanPromptInTransaction>>;
    try {
      steered = await withWorkspaceSubjectSessionActivityRls(
        client.db,
        grant.workspaceId!,
        grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as Database, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId!,
              sessionId: session.id,
              subjectId: grant.subjectId,
              actor: { type: "human", subjectId: grant.subjectId },
              operationKey: `steer-during-compaction-${crypto.randomUUID()}`,
              delivery: "steer",
              text: "take the new direction immediately after compaction",
              resources: [],
              reasoningEffortFallback: "low",
              source: "user",
            }),
          ),
      );
      expect(steered).toMatchObject({
        interruptionCount: 0,
        routing: "accepted_for_steering",
      });
      expect(steered.receipt.result.deferredUntilCompaction).toBe(true);
      expect(
        await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id),
      ).toMatchObject({
        stoppingPreviousAttempt: false,
        items: [],
      });
    } finally {
      releaseSummary();
    }

    const result = await runPromise;
    expect(result).toMatchObject({ status: "idle", attemptId });
    if (result.status === "unclaimed") throw new Error("User turn was not claimed");
    expect(compactionCalls).toBe(1);
    expect(forbiddenInferenceCalls).toBe(0);
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    expect(await getSessionTurn(client.db, grant.workspaceId!, result.turnId)).toMatchObject({
      source: "user",
      status: "superseded",
    });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "queued",
      activeTurnId: null,
    });
    const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
      after: 0,
      limit: 100,
    });
    const eventTypes = events.map((event) => event.type);
    expect(eventTypes.indexOf("session.context.compaction.started")).toBeGreaterThanOrEqual(0);
    expect(eventTypes.indexOf("session.context.compacted")).toBeGreaterThan(
      eventTypes.indexOf("session.context.compaction.started"),
    );
    expect(eventTypes.indexOf("turn.superseded")).toBeGreaterThan(
      eventTypes.indexOf("session.context.compacted"),
    );
    const next = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(next).toMatchObject({
      action: "claimed",
      turn: { id: steered.turnId, source: "user" },
    });
  });

  test.each(["empty", "byte", "byte-again"] as const)(
    "post-compaction %s continuation stays in the accepted turn before queued input advances",
    async (continuation) => {
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `account-${suffix}`,
        accountName: "Empty post-compaction continuation test",
        workspaceExternalSource: "test",
        workspaceExternalId: `workspace-${suffix}`,
        workspaceName: "Empty post-compaction continuation test",
        subjectId: `subject-${suffix}`,
      });
      const grant = access.workspaceGrants[0]!;
      const session = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "finish the active task after compacting",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await initializeSessionStartAtomically(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        reasoningEffortFallback: "medium",
        createdEventPayload: {},
        goal: null,
      });
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        await db.insert(schema.sessionHistoryItems).values({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          item: {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "durable completed work ".repeat(1_000) }],
          },
        });
      });
      const queued = await withWorkspaceSubjectSessionActivityRls(
        client.db,
        grant.workspaceId!,
        grant.subjectId,
        async (db) =>
          await submitHumanPromptInTransaction(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            subjectId: grant.subjectId,
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "this must remain queued until the active turn actually finishes",
            resources: [],
            tools: [],
            reasoningEffortFallback: "medium",
            source: "user",
          }),
      );
      expect(queued.routing).toBe("queued_for_execution");

      const sizeError = () =>
        new AnthropicRequestSizeError(
          {
            requestBytes: 30_000_000,
            limitBytes: 24_000_000,
            imageCount: 55,
            imageBase64Bytes: 28_000_000,
            systemBytes: 1000,
            toolsBytes: 1000,
          },
          "http_413",
        );
      const scriptedModel = new ScriptedModel([
        {
          error:
            continuation === "empty"
              ? new CompactionNeededError({
                  signalTokens: 250_000,
                  thresholdTokens: 225_000,
                  signalSource: "provider",
                })
              : sizeError(),
        },
        continuation === "byte-again"
          ? { error: sizeError() }
          : { outputText: "The accepted task is complete after checkpoint recovery." },
      ]);
      // The workspace preference must reach both the first run and the same-
      // turn continuation without reusing the pre-checkpoint usage anchor.
      await updateWorkspaceSettings(client.db, grant.workspaceId!, {
        modelCompactionThresholds: { "scripted-model": 95_000 },
      });
      // A chat route summarizes on the agent's prepared request through the
      // route's own model.
      const summaryModel = new ScriptedModel([
        {
          id: "chatcmpl-post-compaction-checkpoint",
          inputTokens: 321,
          outputText: "The active task and its durable completed work must continue.",
          providerData: { finish_reason: "stop" },
        },
      ]);
      const productionRuntime = createProductionAgentRuntime({ model: scriptedModel });
      let runStreamCalls = 0;
      const runtime: OpenGeniRuntime = {
        ...productionRuntime,
        configure: () => undefined,
        resolveTurnModel: () => ({
          provider: {
            id: "test-chat",
            label: "Test chat",
            kind: "api-key",
            api: "chat",
            builtin: false,
          },
          client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
          model: summaryModel,
          configured: {
            id: "scripted-model",
            label: "Scripted model",
            providerId: "test-chat",
            providerLabel: "Test chat",
            api: "chat",
            contextWindowTokens: 250_000,
            effectiveContextWindowTokens: 250_000,
            autoCompactTokenLimit: 225_000,
            reasoningEffort: false,
            hostedWebSearch: false,
          },
        }),
        runStream: async (agent, preparedInput, settings, options) => {
          runStreamCalls += 1;
          expect(settings.contextAutoCompactThresholdTokens).toBe(95_000);
          if (runStreamCalls === 1 || continuation !== "empty") {
            return await productionRuntime.runStream(agent, preparedInput, settings, options);
          }
          const cancelledContinuation = new AbortController();
          cancelledContinuation.abort(new Error("synthetic cancelled post-compaction stream"));
          return await productionRuntime.runStream(agent, preparedInput, settings, {
            ...options,
            signal: cancelledContinuation.signal,
          });
        },
      };
      const bus = new MemoryEventBus();
      const activities = createActivityTestHarness({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          openaiModel: "scripted-model",
          sandboxBackend: "none",
        }),
        db: client.db,
        bus,
        runtime,
      });

      const attemptId = crypto.randomUUID();
      const result = await activities.runAgentTurn({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });

      if (continuation !== "empty") {
        expect(result).toMatchObject({
          status: continuation === "byte" ? "idle" : "failed",
          attemptId,
        });
        if (result.status === "unclaimed") throw new Error("User turn was not claimed");
        expect(runStreamCalls).toBe(2);
        expect(summaryModel.calls).toBe(1);
        expect(await getSessionTurn(client.db, grant.workspaceId!, result.turnId)).toMatchObject({
          source: "user",
          status: continuation === "byte" ? "completed" : "failed",
          metadata: { claudeRequestSizeRecoveryUsed: true },
        });
        expect(await getSessionTurn(client.db, grant.workspaceId!, queued.turnId)).toMatchObject({
          status: "queued",
        });
        const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
          after: 0,
          limit: 200,
        });
        expect(events.filter((event) => event.type === "session.context.compacted")).toHaveLength(
          1,
        );
        expect(
          events.filter((event) => event.type === "session.context.compaction.started"),
        ).toHaveLength(1);
        expect(events.filter((event) => event.type === "turn.recovery.requested")).toHaveLength(0);
        expect(
          events.some((event) => event.type === "turn.started" && event.turnId === queued.turnId),
        ).toBe(false);
        if (continuation === "byte-again")
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "turn.failed",
              payload: expect.objectContaining({
                code: "anthropic_request_size_recovery_exhausted",
                retryable: false,
              }),
            }),
          );
        return;
      }
      expect(result).toMatchObject({
        status: "recovering",
        attemptId,
        continueDelayMs: 2_000,
      });
      if (result.status === "unclaimed") throw new Error("User turn was not claimed");
      expect(runStreamCalls).toBe(2);
      expect(summaryModel.calls).toBe(1);
      expect(await getSessionTurn(client.db, grant.workspaceId!, result.turnId)).toMatchObject({
        source: "user",
        status: "recovering",
      });
      expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
        status: "recovering",
        activeTurnId: result.turnId,
      });
      expect(
        (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))?.items.map(
          (turn) => turn.id,
        ),
      ).toEqual([queued.turnId]);
      expect(await getSessionTurn(client.db, grant.workspaceId!, queued.turnId)).toMatchObject({
        status: "queued",
      });
      const history = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
      expect(JSON.stringify(history.map((row) => row.item))).toContain(
        "The active task and its durable completed work must continue.",
      );
      const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
        after: 0,
        limit: 200,
      });
      expect(events).toContainEqual(expect.objectContaining({ type: "session.context.compacted" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.recovery.requested" }));
      expect(
        events.some((event) => event.type === "turn.completed" && event.turnId === result.turnId),
      ).toBe(false);
      expect(
        events.some(
          (event) => event.type === "agent.message.completed" && event.turnId === result.turnId,
        ),
      ).toBe(false);
      expect(
        events.some((event) => event.type === "turn.started" && event.turnId === queued.turnId),
      ).toBe(false);
    },
  );

  test("same-turn empty-summary recovery settles once and waits for actionable durable input", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Same-turn compaction convergence test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Same-turn compaction convergence test",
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
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      {
        type: "message",
        role: "user",
        content: "preserve the active transcript exactly",
      },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "durable work already completed" }],
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    // An earlier human request spawned the child whose result arrives after
    // the failed compaction; the result carries that exact parent turn.
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      grant.workspaceId!,
      grant.subjectId,
      async (db) =>
        await submitHumanPromptInTransaction(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          subjectId: grant.subjectId,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Delegate the remaining work to a child session",
          resources: [],
          tools: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
    );
    const spawningAttemptId = crypto.randomUUID();
    const spawningClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: spawningAttemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    if (spawningClaim.action !== "claimed") throw new Error("spawning turn was not claimed");
    expect(
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: spawningClaim.turn.id,
        triggerEventId: spawningClaim.turn.triggerEventId,
        attemptId: spawningAttemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [],
      }),
    ).toMatchObject({ action: "settled" });
    const itemsBefore = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).map((row) => row.item);
    const historyBefore = JSON.stringify(itemsBefore);

    const goal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      text: "Finish without a compaction loop",
      createdBy: "api",
    });
    const goalContinuation = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "goal_continuation",
      classification: "info",
      sourceId: goal.id,
      dedupeKey: `goal-continuation:${goal.id}:${goal.version}:1`,
      summary: "Continue the goal",
      payload: {
        type: "goal_continuation",
        goalId: goal.id,
        goalVersion: goal.version,
        autoContinuation: 1,
        prompt: "Continue the goal",
      },
    });
    if (!goalContinuation.added) throw new Error("goal update was not inserted");

    const scriptedModel = new ScriptedModel([
      {
        error: new CompactionNeededError({
          signalTokens: 250_000,
          thresholdTokens: 225_000,
          signalSource: "provider",
        }),
      },
    ]);
    let summaryCalls = 0;
    const summarizerClient = {
      chat: {
        completions: {
          create: async () => {
            summaryCalls += 1;
            return {
              id: "chatcmpl-empty-recovery",
              usage: {
                prompt_tokens: 321,
                completion_tokens: 0,
                total_tokens: 321,
              },
              choices: [{ message: { content: "" }, finish_reason: "stop" }],
            };
          },
        },
      },
    } as unknown as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"];
    const productionRuntime = createProductionAgentRuntime({
      model: scriptedModel,
    });
    const runtime: OpenGeniRuntime = {
      ...productionRuntime,
      configure: () => undefined,
      resolveTurnModel: () => ({
        provider: {
          id: "test-chat",
          label: "Test chat",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
        client: summarizerClient,
        model: scriptedModel,
        configured: {
          id: "scripted-model",
          label: "Scripted model",
          providerId: "test-chat",
          providerLabel: "Test chat",
          api: "chat",
          contextWindowTokens: 250_000,
          effectiveContextWindowTokens: 250_000,
          autoCompactTokenLimit: 225_000,
          reasoningEffort: false,
          hostedWebSearch: false,
        },
      }),
    };
    const bus = new MemoryEventBus();
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus,
      ...standaloneChatCompaction(runtime),
    });

    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });

    expect(result).toMatchObject({
      status: "idle",
      attemptId,
      deferredUntilWake: true,
    });
    if (result.status === "unclaimed") throw new Error("system update turn was not claimed");
    expect(scriptedModel.calls).toBe(1);
    expect(summaryCalls).toBe(1);
    expect(await getSessionTurn(client.db, grant.workspaceId!, result.turnId)).toMatchObject({
      source: "goal",
      metadata: { internalUpdateCount: 1 },
      status: "failed",
    });
    expect((await getSession(client.db, grant.workspaceId!, session.id))?.status).toBe("idle");
    const historyAfter = await getActiveSessionHistoryItems(
      client.db,
      grant.workspaceId!,
      session.id,
    );
    expect(JSON.stringify(historyAfter.slice(0, itemsBefore.length).map((row) => row.item))).toBe(
      historyBefore,
    );
    expect(historyAfter.at(-1)?.item).toMatchObject({
      type: "message",
      role: "user",
    });
    const continuationInput = JSON.stringify(historyAfter.at(-1)?.item);
    expect(continuationInput).toContain("Continue the goal");
    expect(continuationInput).not.toContain(goalContinuation.update.id);
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, session.id),
    ).toEqual([]);
    const storedUpdates = await withWorkspaceRls(
      client.db,
      grant.workspaceId!,
      async (db) =>
        await db
          .select({
            id: schema.sessionSystemUpdates.id,
            state: schema.sessionSystemUpdates.state,
          })
          .from(schema.sessionSystemUpdates),
    );
    const storedGoalContinuation = storedUpdates.find(
      (update) => update.id === goalContinuation.update.id,
    );
    expect(storedGoalContinuation?.state).toBe("delivered");
    expect(
      (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))?.items,
    ).toEqual([]);
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });

    const newUpdate = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "A genuinely new child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
      lineage: { parentTurnId: spawningClaim.turn.id },
    });
    if (!newUpdate.added) throw new Error("new update was not inserted");
    // Input committed after the failed compaction is newer truth: it makes one
    // new attempt instead of waiting for a person (docs/context-compaction.md).
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "runnable",
    });
    const retryClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    if (retryClaim.action !== "claimed")
      throw new Error("new child result did not wake the session");
    // The failed compaction could not consume the notice; the new attempt
    // delivers it exactly once.
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          session.id,
          retryClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([newUpdate.update.id]);
    expect(
      (await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, session.id)).map(
        (update) => update.id,
      ),
    ).toEqual([]);
  });

  /**
   * A goal session whose next model boundary needs a checkpoint, and whose
   * checkpoint request fails with `summaryError` before any provider answer.
   */
  async function runGoalCheckpointThatThrows(summaryError: () => unknown) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Unanswered checkpoint test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Unanswered checkpoint test",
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
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "keep working on the goal" },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "durable work already completed" }],
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    const goal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      text: "Keep going after a checkpoint that got no answer",
      createdBy: "api",
    });
    const goalContinuation = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "goal_continuation",
      classification: "info",
      sourceId: goal.id,
      dedupeKey: `goal-continuation:${goal.id}:${goal.version}:1`,
      summary: "Continue the goal",
      payload: {
        type: "goal_continuation",
        goalId: goal.id,
        goalVersion: goal.version,
        autoContinuation: 1,
        prompt: "Continue the goal",
      },
    });
    if (!goalContinuation.added) throw new Error("goal update was not inserted");

    const scriptedModel = new ScriptedModel([
      {
        error: new CompactionNeededError({
          signalTokens: 250_000,
          thresholdTokens: 225_000,
          signalSource: "provider",
        }),
      },
    ]);
    let summaryCalls = 0;
    const summarizerClient = {
      chat: {
        completions: {
          create: async () => {
            summaryCalls += 1;
            throw summaryError();
          },
        },
      },
    } as unknown as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"];
    const runtime: OpenGeniRuntime = {
      ...createProductionAgentRuntime({ model: scriptedModel }),
      configure: () => undefined,
      resolveTurnModel: () => ({
        provider: {
          id: "test-chat",
          label: "Test chat",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
        client: summarizerClient,
        model: scriptedModel,
        configured: {
          id: "scripted-model",
          label: "Scripted model",
          providerId: "test-chat",
          providerLabel: "Test chat",
          api: "chat",
          contextWindowTokens: 250_000,
          effectiveContextWindowTokens: 250_000,
          autoCompactTokenLimit: 225_000,
          reasoningEffort: false,
          hostedWebSearch: false,
        },
      }),
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      ...standaloneChatCompaction(runtime),
    });
    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (result.status === "unclaimed") throw new Error("goal turn was not claimed");
    const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
      after: 0,
      limit: 200,
    });
    const history = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).map((row) => row.item);
    return {
      grant,
      session,
      result,
      attemptId,
      events,
      history,
      originalItems,
      summaryCalls: () => summaryCalls,
    };
  }

  test("a route move before the checkpoint request continues the same goal turn in a fresh attempt", async () => {
    // The active sandbox route moved to a machine with another workspace
    // root. The transport's pre-dispatch route check refuses the checkpoint
    // request, and the SDK wraps that refusal as a connection error with no
    // status or request id. This is the same route transition an ordinary
    // request recovers from, not a summarization failure.
    const run = await runGoalCheckpointThatThrows(
      () =>
        new APIConnectionError({
          cause: new RoutingWorkspaceRootChangedError("/home/user", "/Users/user"),
        }),
    );

    expect(run.summaryCalls()).toBe(1);
    expect(run.result).toMatchObject({ status: "recovering", attemptId: run.attemptId });
    expect(
      await getSessionTurn(client.db, run.grant.workspaceId!, run.result.turnId),
    ).toMatchObject({ source: "goal", status: "recovering" });
    expect(await getSession(client.db, run.grant.workspaceId!, run.session.id)).toMatchObject({
      status: "recovering",
      activeTurnId: run.result.turnId,
    });
    const types = run.events.map((event) => event.type);
    expect(types).not.toContain("turn.failed");
    expect(
      run.events.filter(
        (event) =>
          event.type === "session.context.compaction.skipped" &&
          (event.payload as { reason?: unknown }).reason === "summarization_failed",
      ),
    ).toEqual([]);
    expect(run.events).toContainEqual(
      expect.objectContaining({
        type: "turn.recovery.requested",
        payload: expect.objectContaining({
          code: "workspace_root_changed_this_turn",
          reason: "sandbox_route_transition",
        }),
      }),
    );
    expect(run.history.slice(0, run.originalItems.length)).toEqual(run.originalItems);
  });

  test("a checkpoint request that got no provider answer retries the same goal turn", async () => {
    // No status, no request id, no provider code: nothing was answered, so the
    // next request may pass. The same turn retries under the bounded provider
    // recovery policy instead of failing and parking the goal.
    const run = await runGoalCheckpointThatThrows(
      () => new APIConnectionError({ message: "Connection error." }),
    );

    expect(run.summaryCalls()).toBe(1);
    expect(run.result).toMatchObject({ status: "recovering", attemptId: run.attemptId });
    const turn = await getSessionTurn(client.db, run.grant.workspaceId!, run.result.turnId);
    expect(turn).toMatchObject({ source: "goal", status: "recovering" });
    expect(turn?.metadata).toMatchObject({ providerRecoveryCount: 1 });
    expect(run.events.map((event) => event.type)).not.toContain("turn.failed");
    expect(run.events).toContainEqual(expect.objectContaining({ type: "turn.recovery.requested" }));
    expect(run.history.slice(0, run.originalItems.length)).toEqual(run.originalItems);
  });

  test("a terminal checkpoint failure shows the goal as blocked until new input arrives", async () => {
    // The provider answered and refused the request: retrying the unchanged
    // history gives the same answer, so the turn fails and machine input that
    // was already pending stays held. The goal must say so instead of
    // claiming it will continue automatically: the failed goal-owned turn
    // needs a person, so its settlement pauses the goal once
    // (docs/goals.md, "Failed automatic continuations").
    const run = await runGoalCheckpointThatThrows(() =>
      Object.assign(new Error("Invalid request"), {
        status: 400,
        code: "invalid_request_error",
      }),
    );

    expect(run.result).toMatchObject({ status: "idle", deferredUntilWake: true });
    expect(run.events.map((event) => event.type)).toContain("turn.failed");
    expect(
      await getSessionGoalWithContinuation(client.db, run.grant.workspaceId!, run.session.id),
    ).toMatchObject({
      status: "paused",
      pausedReason: "continuation_failed",
      continuation: { state: "inactive", reason: "goal_inactive" },
    });

    const newUpdate = await addSessionSystemUpdate(client.db, {
      accountId: run.grant.accountId,
      workspaceId: run.grant.workspaceId!,
      sessionId: run.session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "A child completed after the failure",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    if (!newUpdate.added) throw new Error("new update was not inserted");
    // Input committed after the failure is new truth and makes one new
    // attempt. Automated input such as a child result does not resume the
    // paused goal; only a person's message, an Agent message or Steer, or
    // Resume does.
    expect(await peekSessionWork(client.db, run.grant.workspaceId!, run.session.id)).toEqual({
      kind: "runnable",
    });
    const goalAfterInput = await getSessionGoalWithContinuation(
      client.db,
      run.grant.workspaceId!,
      run.session.id,
    );
    expect(goalAfterInput).toMatchObject({ status: "paused", pausedReason: "continuation_failed" });
    expect(goalAfterInput?.continuation).not.toMatchObject({ reason: "compaction_failed" });
  });

  test("consumes an operator request without replacing history when its summary is not smaller", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Non-shrinking compaction test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Non-shrinking compaction test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "short prompt" },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "short answer" }],
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    const startLifecycle: string[] = [];

    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
      },
      null,
      async () => "larger replacement ".repeat(1_000),
      {
        force: true,
        clearRequestedCompaction: true,
        trigger: "operator",
        onCompactionStarted: (trigger) => startLifecycle.push(`metric:${trigger}`),
        publishLiveEvents: async () => {
          startLifecycle.push("live-publish");
        },
      },
    );

    expect(startLifecycle).toEqual(["metric:operator", "live-publish"]);
    expect(outcome).toMatchObject({
      compacted: false,
      reason: "replacement_not_smaller",
      requestConsumed: true,
      events: [
        expect.objectContaining({ type: "session.context.compaction.started" }),
        expect.objectContaining({ type: "session.context.compaction.skipped" }),
      ],
    });
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual(originalItems);
  });

  test("no usable summary trims history; a summary too long to install settles as before", async () => {
    const run = async (summarize: CompactionSummarizer) => {
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `account-${suffix}`,
        accountName: "Trimmed compaction test",
        workspaceExternalSource: "test",
        workspaceExternalId: `workspace-${suffix}`,
        workspaceName: "Trimmed compaction test",
        subjectId: `subject-${suffix}`,
      });
      const grant = access.workspaceGrants[0]!;
      const session = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "initial",
        resources: [],
        metadata: {},
        model: "scripted-compactor",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      const originalItems = [
        { type: "message", role: "user", content: "keep this request" },
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "long answer ".repeat(4_000) }],
        },
      ];
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        await db.insert(schema.sessionHistoryItems).values(
          originalItems.map((item, position) => ({
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            position,
            item,
          })),
        );
      });
      await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
      const attemptId = crypto.randomUUID();
      const turn = await claimCompactionForAttempt(
        client.db,
        grant.workspaceId!,
        session.id,
        attemptId,
      );
      const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
      const outcome = await maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 40_000 }),
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: turn!.id,
          executionGeneration: turn!.executionGeneration,
          attemptId,
        },
        null,
        summarize,
        {
          force: true,
          clearRequestedCompaction: true,
          trigger: "operator",
          observability: { warn: (message, fields) => warnings.push({ message, fields }) },
        },
      );
      const active = (
        await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
      ).map((row) => row.item);
      return { outcome, active, warnings };
    };

    // A response with no usable summary is replaced by a trimmed checkpoint.
    const { outcome, active, warnings } = await run(async () => {
      throw new EmptyCompactionSummaryError({ reason: "empty_summary" });
    });
    expect(outcome).toMatchObject({ compacted: true });
    if (!outcome.compacted) throw new Error("expected a trimmed checkpoint");
    const compacted = outcome.events.find((event) => event.type === "session.context.compacted");
    expect(compacted?.payload).toMatchObject({
      implementation: DETERMINISTIC_TRIM_COMPACTION_IMPLEMENTATION,
      fallback: { reason: "summary_unusable" },
    });
    expect(active).toContainEqual(
      expect.objectContaining({ role: "user", content: "keep this request" }),
    );
    expect(
      active.some(
        (item) =>
          typeof item.content === "string" && item.content.startsWith(TRIMMED_CONTEXT_NOTICE),
      ),
    ).toBe(true);
    // One content-free warning: identifiers and classifications only.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.fields).toMatchObject({
      fallbackReason: "summary_unusable",
      outcome: "trimmed",
      trigger: "operator",
    });
    expect(JSON.stringify(warnings)).not.toContain("long answer");

    // A summary that was produced is never thrown away for a trim. One too
    // long to install (the runtime already holds an uncapped one to the cap)
    // settles over budget with history unchanged, as it always has.
    const overlong = await run(async () => "an overlong summary ".repeat(40_000));
    expect(overlong.outcome).toMatchObject({
      compacted: false,
      reason: "replacement_exceeds_model_budget",
    });
    expect(overlong.active).toContainEqual(
      expect.objectContaining({ role: "user", content: "keep this request" }),
    );
    expect(JSON.stringify(overlong.active)).not.toContain(TRIMMED_CONTEXT_NOTICE);
    expect(JSON.stringify(overlong.active)).not.toContain("an overlong summary an overlong");
    expect(overlong.warnings).toHaveLength(0);
  });

  test("a summary failure outside the summary request is not replaced by trimming", async () => {
    const { workspaceId, session, scope } = await codexCompactedSession();
    const before = await getActiveSessionHistoryItems(client.db, workspaceId, session.id);
    // Errors that are not the summary's own keep propagating unchanged.
    const unrelated = new Error("database unavailable");
    await expect(
      maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 250_000 }),
        scope,
        null,
        async () => {
          throw unrelated;
        },
        { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
      ),
    ).rejects.toBe(unrelated);
    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "remote_v2",
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, workspaceId, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual(before.map((row) => row.item));
  });

  test("forced overflow compaction proves shrink against active history, not stale input tokens", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Stale compaction signal test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Stale compaction signal test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values([
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          item: { type: "message", role: "user", content: "x".repeat(300_000) },
        },
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 1,
          item: {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "old answer" }],
          },
        },
      ]);
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );

    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 100_000 }),
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
      },
      // This belongs to an earlier, tiny request. The forced overflow path must
      // derive its shrink proof from the active transcript instead of treating
      // this stale value as an impossible one-token replacement ceiling.
      1,
      async () => "Recovered compact context.",
      { force: true, trigger: "overflow" },
    );

    expect(outcome).toMatchObject({
      compacted: true,
      events: [
        expect.objectContaining({
          type: "session.context.compaction.started",
          payload: expect.objectContaining({ trigger: "overflow" }),
        }),
        expect.objectContaining({
          type: "session.context.compacted",
          payload: expect.objectContaining({ trigger: "overflow" }),
        }),
      ],
    });
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([
      expect.objectContaining({ type: "message", role: "user" }),
      expect.objectContaining({
        type: "message",
        role: "user",
        opengeni_context_summary: true,
        content: expect.stringContaining("Recovered compact context"),
      }),
    ]);
  });

  test("an empty checkpoint cannot mutate or consume before the caller records terminal failure", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Empty checkpoint test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Empty checkpoint test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "x".repeat(100_000) },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "work in progress" }],
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );

    await expect(
      maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 250_000 }),
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: turn!.id,
          executionGeneration: turn!.executionGeneration,
          attemptId,
        },
        null,
        async () => "   ",
        { force: true, clearRequestedCompaction: true, trigger: "operator" },
      ),
    ).rejects.toBeInstanceOf(EmptyCompactionSummaryError);
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual(originalItems);
  });

  test("an exact repeated checkpoint is consumed once without another history rewrite", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Repeated checkpoint test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Repeated checkpoint test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "keep this user request" },
      {
        type: "message",
        role: "user",
        content: `${SUMMARY_PREFIX}\nsame checkpoint`,
        opengeni_context_summary: true,
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
      },
      null,
      async () => "same checkpoint",
      { force: true, clearRequestedCompaction: true, trigger: "operator" },
    );
    expect(outcome).toMatchObject({
      compacted: false,
      reason: "replacement_unchanged",
      requestConsumed: true,
    });
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual(originalItems);
  });

  async function codexCompactedSession(
    conversation: Array<Record<string, unknown>> = [
      { type: "message", role: "user", content: "original question" },
      { type: "message", role: "assistant", content: "original answer" },
      { type: "message", role: "user", content: "latest ask" },
    ],
  ) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Codex model switch test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Codex model switch test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      model: "codex/gpt-5.4",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      frozenCodexCompactionMode: "remote_v2",
    });
    await withWorkspaceRls(client.db, workspaceId, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        conversation.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, workspaceId, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(client.db, workspaceId, session.id, attemptId);
    const scope = {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
    };
    // Codex remote compaction left an opaque checkpoint only Codex can read.
    expect(
      await applyContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        replacementItems: [{ type: "message", role: "user", content: "latest ask" }],
        summaryItem: { type: "compaction", encrypted_content: "opaque-codex-checkpoint" },
        eventPayload: { trigger: "auto", implementation: "responses_compaction_v2" },
      }),
    ).toMatchObject({ applied: true });

    return { grant, workspaceId, session, scope };
  }

  test("switching a Codex remote_v2 chat to another model rebuilds its context from the stored transcript", async () => {
    const { workspaceId, session, scope } = await codexCompactedSession();
    const summarized: string[] = [];
    const summarize: CompactionSummarizer = async (_settings, input) => {
      summarized.push(JSON.stringify(input));
      return "Rebuilt for the new model";
    };
    // The turn runs portable on the new model. No force: the Codex checkpoint
    // alone makes the rebuild unconditional.
    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      scope,
      null,
      summarize,
      { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
    );
    expect(outcome).toMatchObject({ compacted: true });
    expect(summarized).toHaveLength(1);
    expect(summarized[0]).toContain("original question");
    expect(summarized[0]).toContain("original answer");
    expect(summarized[0]).not.toContain("opaque-codex-checkpoint");

    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "portable",
    );
    expect(await isSessionCompactionRequested(client.db, workspaceId, session.id)).toBe(false);
    const active = await getActiveSessionHistoryItems(client.db, workspaceId, session.id);
    expect(active.some((row) => row.item.type === "compaction")).toBe(false);
    expect(JSON.stringify(active.map((row) => row.item))).toContain("Rebuilt for the new model");
    const events = await listSessionEvents(client.db, workspaceId, session.id, {
      after: 0,
      limit: 100,
    });
    const switchEvents = events.filter(
      (event) =>
        (event.type === "session.context.compaction.started" ||
          event.type === "session.context.compacted") &&
        (event.payload as Record<string, unknown>).implementation === "portable_model_switch",
    );
    expect(switchEvents.map((event) => event.type)).toEqual([
      "session.context.compaction.started",
      "session.context.compacted",
    ]);
  });

  test("a model switch whose summary the new model refuses trims history instead of failing every turn", async () => {
    const { workspaceId, session, scope } = await codexCompactedSession();
    // Production shape: Claude answers the summary request with HTTP 200 and
    // stop_reason "refusal", which the runtime wraps like any provider failure.
    const requests: string[] = [];
    const refuse: CompactionSummarizer = async (_settings, input) => {
      requests.push(JSON.stringify(input));
      const refusal = new AnthropicProviderRejection("content_policy_violation", 200, "req_1");
      throw new CompactionProviderResponseError(
        compactionProviderFailureDiagnostics(refusal),
        refusal,
      );
    };
    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      scope,
      null,
      refuse,
      { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
    );
    expect(outcome).toMatchObject({ compacted: true });
    // Asked once; the refused request is never repeated.
    expect(requests).toHaveLength(1);
    // The chat left Codex: its checkpoint is gone and the newest request is
    // kept beside the trimmed-history note, so the turn runs on the new model.
    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "portable",
    );
    expect(await isSessionCompactionRequested(client.db, workspaceId, session.id)).toBe(false);
    const active = (await getActiveSessionHistoryItems(client.db, workspaceId, session.id)).map(
      (row) => row.item,
    );
    expect(active.some((item) => item.type === "compaction")).toBe(false);
    expect(active).toContainEqual(expect.objectContaining({ role: "user", content: "latest ask" }));
    expect(
      active.some(
        (item) =>
          typeof item.content === "string" && item.content.startsWith(TRIMMED_CONTEXT_NOTICE),
      ),
    ).toBe(true);
    const events = await listSessionEvents(client.db, workspaceId, session.id, {
      after: 0,
      limit: 200,
    });
    expect(
      events.filter((event) => event.type === "session.context.compaction.skipped"),
    ).toHaveLength(0);
    const compacted = events.filter((event) => event.type === "session.context.compacted");
    expect(compacted.at(-1)?.payload).toMatchObject({
      implementation: DETERMINISTIC_TRIM_COMPACTION_IMPLEMENTATION,
      fallback: { reason: "provider_rejected" },
    });
  });

  test("a model switch whose summary is too long to install trims instead of keeping the Codex checkpoint", async () => {
    const { workspaceId, session, scope } = await codexCompactedSession();
    // The rebuilt context would not fit the new model, so the summary is unusable.
    const tooLarge: CompactionSummarizer = async () => "summary ".repeat(200_000);
    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      scope,
      null,
      tooLarge,
      { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
    );
    expect(outcome).toMatchObject({ compacted: true });
    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "portable",
    );
    const active = JSON.stringify(
      (await getActiveSessionHistoryItems(client.db, workspaceId, session.id)).map(
        (row) => row.item,
      ),
    );
    expect(active).toContain(TRIMMED_CONTEXT_NOTICE);
    expect(active).not.toContain("summary summary");
    expect(active).not.toContain("opaque-codex-checkpoint");
    const compacted = (
      await listSessionEvents(client.db, workspaceId, session.id, { after: 0, limit: 200 })
    ).filter((event) => event.type === "session.context.compacted");
    expect(compacted.at(-1)?.payload).toMatchObject({
      implementation: DETERMINISTIC_TRIM_COMPACTION_IMPLEMENTATION,
      fallback: { reason: "summary_unusable" },
    });
  });

  test("a model switch whose new model refuses the account fails instead of trimming", async () => {
    const { workspaceId, session, scope } = await codexCompactedSession();
    // An account refusal would refuse the next ordinary request too, so
    // trimming would lose history and gain nothing.
    const denied = new AnthropicProviderRejection("anthropic_permission_denied", 403);
    const rejected = new CompactionProviderResponseError(
      compactionProviderFailureDiagnostics(denied),
      denied,
    );
    await expect(
      maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 250_000 }),
        scope,
        null,
        async () => {
          throw rejected;
        },
        { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
      ),
    ).rejects.toBe(rejected);
    // The chat keeps Codex mode and its checkpoint, so the next turn on another
    // model asks for the rebuild again.
    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "remote_v2",
    );
    const active = await getActiveSessionHistoryItems(client.db, workspaceId, session.id);
    expect(active.some((row) => row.item.type === "compaction")).toBe(true);
    // The turn's failure handler settles "Compacting…" once; the rebuild
    // itself recorded no skip, so the timeline shows exactly one.
    await settleFailedContextCompactionLandmark(client.db, scope, {
      clearRequestedCompaction: true,
    });
    const events = await listSessionEvents(client.db, workspaceId, session.id, {
      after: 0,
      limit: 200,
    });
    expect(
      events.filter((event) => event.type === "session.context.compaction.skipped"),
    ).toHaveLength(1);
  });

  // Production shape: a long Codex chat (one person message, then a long
  // autonomous run of tool batches and system updates, far beyond the new
  // model's window) switches to a model with a smaller window.
  const longAutonomousRun = (steps: number) => [
    { type: "message", role: "user", content: "start the long task" },
    ...Array.from({ length: steps }, (_, step) => [
      {
        type: "function_call",
        callId: `call-${step}`,
        name: "exec",
        status: "completed",
        arguments: JSON.stringify({ step }),
      },
      {
        type: "function_call_result",
        callId: `call-${step}`,
        name: "exec",
        status: "completed",
        output: `result ${step} `.repeat(800),
      },
      { type: "message", role: "system", content: `update ${step}` },
    ]).flat(),
  ];
  const SMALL_WINDOW = 100_000;
  const smallWindowSettings = () =>
    testSettings({ contextWindowTokens: SMALL_WINDOW, contextReservedOutputTokens: 20_000 });
  // A Claude-like summarizer on the smaller model: it measures request bytes,
  // counts tokens with its own tokenizer (`ratio` times the local estimate),
  // and rejects, as the provider does, any request its window cannot hold.
  function smallWindowSummarizer(ratio = 1) {
    const requests: Array<{ input: Array<Record<string, unknown>>; tokens: number; ok: boolean }> =
      [];
    const summarize: CompactionSummarizer = async (_settings, input) => {
      const tokens = Math.ceil(estimateTokens(input) * ratio);
      const ok = tokens + 20_000 <= SMALL_WINDOW;
      requests.push({ input, tokens, ok });
      if (!ok) {
        throw Object.assign(new Error("Claude context window exceeded"), {
          code: "context_length_exceeded",
          status: 400,
        });
      }
      return `summary ${requests.filter((request) => request.ok).length}`;
    };
    summarize.estimatePrefixTokens = () => 0;
    summarize.measureInputBytes = async (_settings, input) =>
      new TextEncoder().encode(JSON.stringify(input)).length;
    return { summarize, requests };
  }
  function expectToolCallsPaired(input: Array<Record<string, unknown>>) {
    const calls = new Set<unknown>();
    for (const item of input) {
      if (item.type === "function_call") calls.add(item.callId);
      if (item.type === "function_call_result") expect(calls.has(item.callId)).toBe(true);
    }
  }

  test("switching a long chat to a smaller-window model summarizes it in bounded requests", async () => {
    // About four times the new model's window: nothing may be left out.
    const { workspaceId, session, scope } = await codexCompactedSession(longAutonomousRun(200));
    const { summarize, requests } = smallWindowSummarizer();
    const outcome = await maybeCompactContext(
      client.db,
      smallWindowSettings(),
      scope,
      null,
      summarize,
      { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
    );
    expect(outcome).toMatchObject({ compacted: true });
    if (!outcome.compacted) throw new Error("expected the switch to compact");
    // The history is larger than the new model's whole window...
    expect(outcome.estimatedTokensBefore).toBeGreaterThan(4 * SMALL_WINDOW);
    // ...yet no request was larger than it accepts, and none was rejected.
    expect(requests.length).toBeGreaterThan(4);
    for (const request of requests) {
      expect(request.ok).toBe(true);
      expectToolCallsPaired(request.input);
    }
    // Each later request carries the summary so far, so the final summary
    // covers the whole transcript; nothing was left out.
    expect(JSON.stringify(requests[0]!.input)).toContain("start the long task");
    for (const [index, request] of requests.entries()) {
      if (index === 0) continue;
      expect(request.input[0]).toMatchObject({
        role: "user",
        content: `${SUMMARY_PREFIX}\nsummary ${index}`,
      });
    }
    expect(JSON.stringify(requests.at(-1)!.input)).toContain("update 199");
    const active = await getActiveSessionHistoryItems(client.db, workspaceId, session.id);
    expect(active.some((row) => row.item.type === "compaction")).toBe(false);
    expect(JSON.stringify(active.map((row) => row.item))).toContain(`summary ${requests.length}`);
    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "portable",
    );
    const compacted = (
      await listSessionEvents(client.db, workspaceId, session.id, { after: 0, limit: 100 })
    ).find(
      (event) =>
        event.type === "session.context.compacted" &&
        (event.payload as Record<string, unknown>).implementation === "portable_model_switch",
    );
    expect(compacted?.payload).toMatchObject({
      estimatedTokensBefore: outcome.estimatedTokensBefore,
      compactionInputProviderCalls: requests.length,
    });
  });

  test("a model switch refits a chunk the new model rejects as too long instead of failing", async () => {
    const { workspaceId, session, scope } = await codexCompactedSession(longAutonomousRun(60));
    // The new model's tokenizer counts half again as many tokens as the local
    // estimate, so the first full-size chunk is rejected.
    const { summarize, requests } = smallWindowSummarizer(1.5);
    const outcome = await maybeCompactContext(
      client.db,
      smallWindowSettings(),
      scope,
      null,
      summarize,
      { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
    );
    expect(outcome).toMatchObject({ compacted: true });
    expect(requests[0]!.ok).toBe(false);
    // After the rejection every request is smaller and accepted.
    for (const request of requests.slice(1)) {
      expect(request.ok).toBe(true);
      expect(request.tokens).toBeLessThan(requests[0]!.tokens);
    }
    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "portable",
    );
    const active = await getActiveSessionHistoryItems(client.db, workspaceId, session.id);
    expect(JSON.stringify(active.map((row) => row.item))).toContain(
      `summary ${requests.filter((request) => request.ok).length}`,
    );
  });

  test("a model switch whose newest batch alone exceeds the new window trims without sending that batch", async () => {
    const { workspaceId, session, scope } = await codexCompactedSession([
      { type: "message", role: "user", content: "start" },
      { type: "message", role: "assistant", content: "x".repeat(400_000) },
    ]);
    const { summarize, requests } = smallWindowSummarizer();
    const outcome = await maybeCompactContext(
      client.db,
      smallWindowSettings(),
      scope,
      null,
      summarize,
      { clearRequestedCompaction: true, trigger: "operator", codexCompactionMode: "portable" },
    );
    expect(outcome).toMatchObject({ compacted: true });
    // Only the fitting first message was summarized; the oversized reply was
    // never sent, and nothing reached the provider as too long.
    expect(requests.every((request) => request.ok)).toBe(true);
    expect(requests.some((request) => JSON.stringify(request.input).includes("xxxx"))).toBe(false);
    // The rebuilt context fits the new model, with the oversized reply shortened.
    if (!outcome.compacted) throw new Error("expected the switch to compact");
    expect(outcome.estimatedTokensAfter).toBeLessThan(SMALL_WINDOW);
    expect((await getSession(client.db, workspaceId, session.id))?.codexCompactionMode).toBe(
      "portable",
    );
  });

  test("remote v2 retries one exact overflow with only tool-result bodies projected", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Remote compaction overflow retry test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Remote compaction overflow retry test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "preserve the real request" },
      {
        type: "reasoning",
        id: "reasoning-remote-retry",
        content: [{ type: "input_text", text: "preserve reasoning" }],
      },
      {
        type: "function_call",
        callId: "remote-retry-call",
        name: "exec",
        status: "completed",
        arguments: "{}",
      },
      {
        type: "function_call_result",
        id: "remote-retry-result",
        callId: "remote-retry-call",
        name: "exec",
        status: "completed",
        providerData: { receipt: "preserve" },
        output: "large result ".repeat(2_000),
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    const inputs: Array<Array<Record<string, unknown>>> = [];
    const overflow = new CompactionProviderResponseError({
      httpStatus: 400,
      code: "context_length_exceeded",
      type: "invalid_request_error",
    });

    const outcome = await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        attemptId,
      },
      null,
      async () => {
        throw new Error("remote v2 must not fall back to portable compaction");
      },
      {
        force: true,
        clearRequestedCompaction: true,
        trigger: "operator",
        codexCompactionMode: "remote_v2",
        isCodexSubscriptionTurn: true,
        requestRemoteCompactionV2: async (_settings, input) => {
          inputs.push(input);
          if (inputs.length === 1) throw overflow;
          return { type: "compaction", encrypted_content: "opaque-retry-success" };
        },
      },
    );

    expect(outcome.compacted).toBe(true);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toEqual(originalItems);
    expect(inputs[1]).toHaveLength(originalItems.length);
    for (const index of [0, 1, 2]) expect(inputs[1]![index]).toEqual(inputs[0]![index]);
    expect(inputs[1]![3]).toMatchObject({
      type: "function_call_result",
      id: "remote-retry-result",
      callId: "remote-retry-call",
      name: "exec",
      status: "completed",
      providerData: { receipt: "preserve" },
      output: expect.stringContaining("omitted tool result body"),
    });
    expect(
      outcome.events.find((event) => event.type === "session.context.compacted")?.payload,
    ).toMatchObject({
      implementation: "responses_compaction_v2",
      compactionInputProviderCalls: 2,
      compactionInputToolOutputsRewritten: 1,
    });
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([
      originalItems[0],
      { type: "compaction", encrypted_content: "opaque-retry-success" },
    ]);
  });

  test("remote v2 stops after one projected retry and preserves durable history", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Remote compaction terminal overflow test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Remote compaction terminal overflow test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItems = [
      { type: "message", role: "user", content: "history must remain active" },
      {
        type: "function_call",
        callId: "terminal-overflow-call",
        name: "exec",
        status: "completed",
        arguments: "{}",
      },
      {
        type: "function_call_result",
        callId: "terminal-overflow-call",
        name: "exec",
        status: "completed",
        output: "large result ".repeat(2_000),
      },
    ];
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        originalItems.map((item, position) => ({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position,
          item,
        })),
      );
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    const firstOverflow = Object.assign(new Error("first overflow"), {
      code: "context_length_exceeded",
    });
    const secondOverflow = Object.assign(new Error("retry overflow"), {
      code: "context_length_exceeded",
    });
    let calls = 0;

    await expect(
      maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 250_000 }),
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: turn.id,
          executionGeneration: turn.executionGeneration,
          attemptId,
        },
        null,
        async () => {
          throw new Error("remote v2 must not fall back to portable compaction");
        },
        {
          force: true,
          clearRequestedCompaction: true,
          trigger: "operator",
          codexCompactionMode: "remote_v2",
          isCodexSubscriptionTurn: true,
          requestRemoteCompactionV2: async () => {
            calls += 1;
            throw calls === 1 ? firstOverflow : secondOverflow;
          },
        },
      ),
    ).rejects.toBe(secondOverflow);

    expect(calls).toBe(2);
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual(originalItems);
  });

  test.each(["proactive", "operator"] as const)(
    "an automatic idle request with little new history is consumed without a checkpoint; /compact still compacts (%s)",
    async (requester) => {
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `account-${suffix}`,
        accountName: "Automatic compaction new history test",
        workspaceExternalSource: "test",
        workspaceExternalId: `workspace-${suffix}`,
        workspaceName: "Automatic compaction new history test",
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
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      const originalItems = [
        { type: "message", role: "user", content: "keep working on the report" },
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "The first section is written." }],
        },
      ];
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        await db.insert(schema.sessionHistoryItems).values(
          originalItems.map((item, position) => ({
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            position,
            item,
          })),
        );
      });
      await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
      const attemptId = crypto.randomUUID();
      const turn = await claimCompactionForAttempt(
        client.db,
        grant.workspaceId!,
        session.id,
        attemptId,
      );
      let summaries = 0;
      const outcome = await maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 1_000_000 }),
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: turn!.id,
          executionGeneration: turn!.executionGeneration,
          attemptId,
        },
        100_000,
        async () => {
          summaries += 1;
          return "The report's first section is written.";
        },
        {
          force: true,
          clearRequestedCompaction: true,
          trigger: requester,
          ...(requester === "proactive" ? { tokenThresholdTrigger: true } : {}),
        },
      );
      expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
        false,
      );
      const active = (
        await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
      ).map((row) => row.item);
      if (requester === "operator") {
        // /compact is not gated: it asks for a summary (which may then be
        // too large to install for a history this short).
        expect(outcome).not.toMatchObject({ reason: "too_little_new_history" });
        expect(summaries).toBe(1);
        return;
      }
      expect(outcome).toMatchObject({
        compacted: false,
        reason: "too_little_new_history",
        requestConsumed: true,
      });
      expect(summaries).toBe(0);
      expect(active).toEqual(originalItems);
      const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
        after: 0,
        limit: 1_000,
      });
      expect(events.map((event) => event.type)).not.toContain("session.context.compaction.started");
      expect(
        events.find((event) => event.type === "session.context.compaction.skipped")?.payload,
      ).toEqual({ reason: "too_little_new_history" });
    },
  );

  test("preserves history instead of summarizing a checkpoint prompt alone", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Compaction overflow test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Compaction overflow test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const originalItem = {
      type: "message",
      role: "user",
      content: "the only real history item",
    };
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.insert(schema.sessionHistoryItems).values({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        position: 0,
        item: originalItem,
      });
    });
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const turn = await claimCompactionForAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );

    const inputLengths: number[] = [];
    const overflow = Object.assign(new Error("maximum context length exceeded"), {
      code: "context_length_exceeded",
    });
    await expect(
      maybeCompactContext(
        client.db,
        testSettings({ contextWindowTokens: 250_000 }),
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: turn!.id,
          executionGeneration: turn!.executionGeneration,
          attemptId,
        },
        null,
        async (_settings, input) => {
          inputLengths.push(input.length);
          throw overflow;
        },
        { force: true, clearRequestedCompaction: true, trigger: "operator" },
      ),
    ).rejects.toMatchObject({
      name: "EmptyCompactionSummaryError",
      diagnostics: { stage: "portable_input_budget", reason: "no_history_fit" },
    });

    expect(inputLengths).toEqual([2]);
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([originalItem]);
  });

  test.each(["model-call", "stream-entry"] as const)(
    "compaction before the first model request (%s) is an expected preparation step, not a failure",
    async (origin) => {
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `account-${suffix}`,
        accountName: "Compaction-first preparation test",
        workspaceExternalSource: "test",
        workspaceExternalId: `workspace-${suffix}`,
        workspaceName: "Compaction-first preparation test",
        subjectId: `subject-${suffix}`,
      });
      const grant = access.workspaceGrants[0]!;
      const session = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "continue the long task",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await initializeSessionStartAtomically(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        reasoningEffortFallback: "medium",
        createdEventPayload: {},
        goal: null,
      });
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        await db.insert(schema.sessionHistoryItems).values({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          item: {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "earlier completed work ".repeat(1_000) }],
          },
        });
      });
      // A proactive threshold compaction is required while the turn's first
      // model request is being prepared, before anything reaches the provider.
      const compactionNeeded = () =>
        new CompactionNeededError({
          trigger: "threshold",
          signalTokens: 240_000,
          thresholdTokens: 225_000,
          signalSource: "provider",
        });
      const scriptedModel = new ScriptedModel([
        ...(origin === "model-call" ? [{ error: compactionNeeded() }] : []),
        { outputText: "Continued after compacting." },
      ]);
      const summarizerClient = {
        chat: {
          completions: {
            create: async () => ({
              id: "chatcmpl-compaction-first",
              usage: { prompt_tokens: 321, completion_tokens: 12, total_tokens: 333 },
              choices: [
                {
                  message: { content: "The long task continues from its completed work." },
                  finish_reason: "stop",
                },
              ],
            }),
          },
        },
      } as unknown as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"];
      const productionRuntime = createProductionAgentRuntime({ model: scriptedModel });
      let runStreamCalls = 0;
      const runtime: OpenGeniRuntime = {
        ...productionRuntime,
        configure: () => undefined,
        resolveTurnModel: () => ({
          provider: {
            id: "test-chat",
            label: "Test chat",
            kind: "api-key",
            api: "chat",
            builtin: false,
          },
          client: summarizerClient,
          model: scriptedModel,
          configured: {
            id: "scripted-model",
            label: "Scripted model",
            providerId: "test-chat",
            providerLabel: "Test chat",
            api: "chat",
            contextWindowTokens: 250_000,
            effectiveContextWindowTokens: 250_000,
            autoCompactTokenLimit: 225_000,
            reasoningEffort: false,
            hostedWebSearch: false,
          },
        }),
        runStream: async (agent, preparedInput, settings, options) => {
          runStreamCalls += 1;
          // The scripted model has no HTTP transport; the retried request
          // reaches the generic provider's literal pre-fetch boundary.
          if (runStreamCalls === 1 && origin === "stream-entry") throw compactionNeeded();
          if (runStreamCalls === 2) await options?.onModelTransportStarted?.();
          return await productionRuntime.runStream(agent, preparedInput, settings, options);
        },
      };
      const activities = createActivityTestHarness({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          openaiModel: "scripted-model",
          sandboxBackend: "none",
        }),
        db: client.db,
        bus: new MemoryEventBus(),
        ...standaloneChatCompaction(runtime),
      });

      const result = await activities.runAgentTurn({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      expect(result).toMatchObject({ status: "idle" });
      expect(runStreamCalls).toBe(2);

      const events = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
        after: 0,
        limit: 500,
      });
      const preparation = events.filter(
        (event) =>
          event.type.startsWith("turn.startup.phase.") &&
          (event.payload as { phase?: unknown }).phase === "model_preparation",
      );
      expect(preparation.map((event) => event.type)).toEqual([
        "turn.startup.phase.started",
        "turn.startup.phase.failed",
        "turn.startup.phase.started",
        "turn.startup.phase.completed",
      ]);
      // The first preparation ended because compaction had to run first: an
      // expected transition the timeline shows as such, never a red failure.
      expect(preparation[1]!.payload).toMatchObject({
        phase: "model_preparation",
        expectedTransition: true,
        failureCategory: "context_compaction",
        failureStage: "context_compaction",
        failureCode: "compaction_required",
        retryable: true,
      });
      const eventTypes = events.map((event) => event.type);
      const compacted = eventTypes.indexOf("session.context.compacted");
      expect(compacted).toBeGreaterThan(events.indexOf(preparation[1]!));
      // The retried request reopens preparation and records its real dispatch.
      expect(events.indexOf(preparation[2]!)).toBeGreaterThan(compacted);
      expect(eventTypes).toContain("turn.completed");
      expect(eventTypes).not.toContain("turn.failed");
    },
  );

  test("recognizes a provider overflow through the content-free compaction wrapper", () => {
    const providerOverflow = Object.assign(new Error("maximum context length exceeded"), {
      code: "context_length_exceeded",
    });
    const wrapped = new CompactionProviderResponseError(
      { stage: "stream", responseFailed: true },
      providerOverflow,
    );
    expect(isContextWindowExceeded(wrapped)).toBe(true);
    expect(isExactContextLengthExceeded(wrapped)).toBe(true);
    expect(
      isContextWindowExceeded(
        new CompactionProviderResponseError(
          { stage: "stream", responseFailed: true },
          new Error("provider authentication failed"),
        ),
      ),
    ).toBe(false);
    expect(
      isExactContextLengthExceeded(
        Object.assign(new Error("maximum context length exceeded"), {
          code: "different_provider_error",
        }),
      ),
    ).toBe(false);
    expect(
      isExactContextLengthExceeded(
        Object.assign(new Error("maximum context length exceeded"), {
          code: "CONTEXT_LENGTH_EXCEEDED",
        }),
      ),
    ).toBe(false);
  });
});
