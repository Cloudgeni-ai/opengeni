import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveAgentConfig } from "@opengeni/contracts";
import {
  addSessionSystemUpdate,
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  getSessionTurn,
  initializeSessionStartAtomically,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createActivityTestHarness } from "../src/activities";

// What the title request receives on real worker turns, by what started the
// turn: a person, or a session update whose turn has Opengeni's own prompt.

const GREETING = "halla balla";

describe("the title request by what started the turn (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("session-title-turn-sources");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  /** A chat whose title model names anything but a bare greeting. */
  async function chat(initialMessage: string) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "title-sources",
      accountExternalId: suffix,
      accountName: "Title sources",
      workspaceExternalSource: "title-sources",
      workspaceExternalId: suffix,
      workspaceName: "Title sources",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    const { id: sessionId } = await createSession(client.db, {
      ...scope,
      initialMessage,
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      agentConfig: resolveAgentConfig({
        creator: "api",
        request: { capabilities: { from: "none" } },
        deployment: { unavailable: {} },
        workspace: { defaults: null, humanInputEnabled: true },
        goal: false,
      }).config!,
    });
    const titlePrompts: string[] = [];
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      runtime: {
        ...createProductionAgentRuntime({
          model: new ScriptedModel(Array.from({ length: 3 }, () => ({ outputText: "Done." }))),
        }),
        generateSessionTitle: async (_settings, prompt) => {
          titlePrompts.push(prompt);
          return {
            title: prompt === GREETING ? null : `About: ${prompt.split("\n").at(-1)}`,
            usage: null,
          };
        },
      },
    });
    /** Runs the next turn; returns what started it and the chat's title after it. */
    const turn = async () => {
      const result = await activities.runAgentTurn({
        ...scope,
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (result.status === "unclaimed") throw new Error("Expected a claimed turn");
      const ran = await getSessionTurn(client.db, scope.workspaceId, result.turnId);
      expect(ran?.status).toBe("completed");
      const session = await getSession(client.db, scope.workspaceId, sessionId);
      return { source: ran!.source, title: session!.title };
    };
    return {
      titlePrompts,
      turn,
      start: async () =>
        await initializeSessionStartAtomically(client.db, {
          ...scope,
          sessionId,
          clientEventId: `initial:${suffix}`,
          reasoningEffortFallback: "low",
          createdEventPayload: {},
        }),
      update: async () =>
        await addSessionSystemUpdate(client.db, {
          ...scope,
          sessionId,
          kind: "agent_message",
          classification: "info",
          sourceId: crypto.randomUUID(),
          dedupeKey: crypto.randomUUID(),
          summary: "The check passed.",
          payload: {
            type: "agent_message",
            operationId: crypto.randomUUID(),
            text: "The check passed.",
          },
        }),
      write: async (prompt: string) => {
        const [trigger] = await appendSessionEvents(client.db, scope.workspaceId, sessionId, [
          { type: "user.message", payload: { text: prompt, resources: [] } },
        ]);
        await enqueueSessionTurnForTest(client.db, {
          ...scope,
          sessionId,
          triggerEventId: trigger!.id,
          temporalWorkflowId: `session-${sessionId}`,
          source: "user",
          prompt,
          resources: [],
          tools: [],
          model: "scripted-model",
          reasoningEffort: "medium",
          sandboxBackend: "none",
          metadata: {},
          initiator: { kind: "subject", subjectId: grant.subjectId },
        });
      },
    };
  }

  test("an update leaves a greeting untitled, and the person's next message titles it", async () => {
    const actual = await chat(GREETING);
    await actual.start();
    const first = await actual.turn();

    await actual.update();
    expect(await actual.turn()).toEqual({ source: "system", title: first.title });

    await actual.write("Plan the cabin trip");
    expect(await actual.turn()).toEqual({ source: "user", title: "About: Plan the cabin trip" });
    expect(actual.titlePrompts).toEqual([GREETING, GREETING, `${GREETING}\n\nPlan the cabin trip`]);
  }, 120_000);

  test("a chat whose first turn is started by an update is titled from its task", async () => {
    const actual = await chat("Check the nightly backups");
    await actual.update();
    expect(await actual.turn()).toEqual({
      source: "system",
      title: "About: Check the nightly backups",
    });
    expect(actual.titlePrompts).toEqual(["Check the nightly backups"]);
  }, 120_000);
});
