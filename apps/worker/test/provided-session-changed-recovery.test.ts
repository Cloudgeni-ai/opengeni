// A live provided session can still refuse an SDK run at run start for reasons
// other than its environment (root, users, groups, mounts, existing entries).
// When a later run of the same attempt (after compaction, a final-reply nudge
// or a withdrawn handover) is refused although the attempt's first run passed
// the same check with the same agent, the session moved under the attempt.
// The turn continues in a fresh attempt, never fails. A refusal of the
// attempt's first run is not a move: it fails as before, so this recovery
// cannot repeat without a new move.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Manifest } from "@openai/agents/sandbox";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
  withWorkspaceRls,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import {
  CompactionNeededError,
  createProductionAgentRuntime,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";
import {
  isProvidedSessionManifestRefusal,
  ProvidedSandboxSessionChangedError,
  sandboxRouteTransitionCode,
} from "../src/activities/agent-turn/errors";

const agentsCoreEntry = import.meta.resolve("@openai/agents-core");
const { applyManifestToProvidedSession } = (await import(
  new URL("./sandbox/runtime/providedSessionManifest.mjs", agentsCoreEntry).href
)) as {
  applyManifestToProvidedSession: (session: unknown, manifest: unknown) => Promise<void>;
};

/** The SDK's own run-start refusal of a live provided session. */
async function sdkRefusal(): Promise<Error> {
  const refusal = await applyManifestToProvidedSession(
    { state: { manifest: new Manifest({ root: "/workspace" }) } },
    new Manifest({ root: "/home/user/project" }),
  ).catch((error: unknown) => error);
  if (!(refusal instanceof Error)) throw new Error("the SDK accepted a changed root");
  return refusal;
}

describe("provided session refusal classification", () => {
  test("recognizes the SDK's tagged refusal through wrappers, never by its text", async () => {
    const refusal = await sdkRefusal();
    expect(isProvidedSessionManifestRefusal(refusal)).toBe(true);
    expect(
      isProvidedSessionManifestRefusal(
        new Error("run failed", { cause: new AggregateError([new Error("peer"), refusal]) }),
      ),
    ).toBe(true);
    expect(isProvidedSessionManifestRefusal(new Error(refusal.message))).toBe(false);
    expect(isProvidedSessionManifestRefusal({ code: "provided_session_manifest_refused" })).toBe(
      false,
    );
  });

  test("only the later-run conversion is a route transition", async () => {
    const refusal = await sdkRefusal();
    // A first-run refusal is not a move and still fails the turn.
    expect(sandboxRouteTransitionCode(refusal)).toBeNull();
    const changed = new ProvidedSandboxSessionChangedError(refusal);
    expect(sandboxRouteTransitionCode(changed)).toBe("provided_session_changed_this_attempt");
    expect(
      sandboxRouteTransitionCode(new AggregateError([changed], "Failed to run function tools")),
    ).toBe("provided_session_changed_this_attempt");
  });
});

describe("provided session refusal inside a turn", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("provided-session-changed");
    if (!acquired) throw new Error("PostgreSQL test database unavailable");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  /** One user turn whose first run needs compaction; `refuseRun` names the SDK
   * run (1-based) that the live session refuses at run start. */
  async function runTurn(refuseRun: number) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Provided session change test",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Provided session change test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "keep working after the machine swap",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
      goal: null,
    });
    await withWorkspaceRls(client.db, workspaceId, async (db) => {
      await db.insert(schema.sessionHistoryItems).values({
        accountId: grant.accountId,
        workspaceId,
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

    const scriptedModel = new ScriptedModel([
      {
        error: new CompactionNeededError({
          signalTokens: 250_000,
          thresholdTokens: 225_000,
          signalSource: "provider",
        }),
      },
      { outputText: "Continued on the moved session." },
    ]);
    const summarizerClient = {
      chat: {
        completions: {
          create: async () => ({
            id: "chatcmpl-provided-session-change",
            usage: { prompt_tokens: 321, completion_tokens: 12, total_tokens: 333 },
            choices: [
              {
                message: { content: "Earlier work is done; continue on the moved session." },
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
        // The SDK refuses at run start, before any model request.
        if (runStreamCalls === refuseRun) throw await sdkRefusal();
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
      runtime,
    });
    const attemptId = crypto.randomUUID();
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (result.status === "unclaimed") throw new Error("User turn was not claimed");
    const events = await listSessionEvents(client.db, workspaceId, session.id, {
      after: 0,
      limit: 200,
    });
    return { workspaceId, session, attemptId, result, events, runStreamCalls };
  }

  test("a later run refused after the session moved continues the same turn in a fresh attempt", async () => {
    const run = await runTurn(2);

    expect(run.runStreamCalls).toBe(2);
    expect(run.result).toMatchObject({ status: "recovering", attemptId: run.attemptId });
    expect(await getSessionTurn(client.db, run.workspaceId, run.result.turnId)).toMatchObject({
      source: "user",
      status: "recovering",
    });
    expect(await getSession(client.db, run.workspaceId, run.session.id)).toMatchObject({
      status: "recovering",
      activeTurnId: run.result.turnId,
    });
    expect(run.events.map((event) => event.type)).not.toContain("turn.failed");
    expect(run.events).toContainEqual(
      expect.objectContaining({ type: "session.context.compacted" }),
    );
    expect(run.events).toContainEqual(
      expect.objectContaining({
        type: "turn.recovery.requested",
        payload: expect.objectContaining({
          reason: "sandbox_route_transition",
          code: "provided_session_changed_this_attempt",
          effectiveBoundary: "next_attempt",
        }),
      }),
    );
  }, 120_000);

  test("a refused first run is not a move and fails the turn as before (no recovery loop)", async () => {
    const run = await runTurn(1);

    expect(run.runStreamCalls).toBe(1);
    expect(run.result).toMatchObject({ status: "failed", attemptId: run.attemptId });
    expect(await getSessionTurn(client.db, run.workspaceId, run.result.turnId)).toMatchObject({
      status: "failed",
    });
    expect(run.events.map((event) => event.type)).toContain("turn.failed");
    expect(run.events.map((event) => event.type)).not.toContain("turn.recovery.requested");
  }, 120_000);
});
