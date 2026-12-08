// A live provided session can still refuse an SDK run at run start for reasons
// other than its environment (root, users, groups, mounts, existing entries).
// A refusal is a move only when the previous run of the same attempt passed the
// check against a real box and this run's check reads a different backend (a
// swap or a home rebound happened between the runs); the turn then continues in
// a fresh attempt. Run count proves nothing: before a lazy turn's first
// operation the routing proxy answers from a placeholder whose manifest is the
// agent's own, so that check passes vacuously. Every other refusal is the
// agent's own conflict with the box and fails the turn as before, so a fresh
// attempt never repeats a recovery without a new move.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dir, file, Manifest } from "@openai/agents/sandbox";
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
import {
  RoutingSandboxSession,
  type ActivePointer,
  type RoutableBackendSession,
} from "@opengeni/runtime/sandbox";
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
import { createProvidedSessionMoveTracker } from "../src/activities/agent-turn/turn-sandbox-access";
import { UNPROVISIONED_BACKEND_KIND } from "../src/sandbox-routing";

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

/** The agent's manifest declares `notes` as a directory. */
const agentEntries = () => ({ notes: dir() });
/** A live box whose `notes` is a file conflicts with the agent's manifest. */
const conflictingEntries = () => ({ notes: file({ content: "kept by the box" }) });

/** A backend whose live manifest has the given entries. */
function box(
  entries: ConstructorParameters<typeof Manifest>[0]["entries"],
  environment: Record<string, string> = {},
): RoutableBackendSession {
  return {
    state: { manifest: new Manifest({ root: "/workspace", entries, environment }) },
    exec: async () => ({ stdout: "/workspace", exitCode: 0 }),
  } as unknown as RoutableBackendSession;
}

/**
 * One attempt on a real routing proxy, wired like the worker's: a lazy turn
 * starts on the unprovisioned placeholder whose manifest is the agent's own,
 * and the first operation resolves the active pointer's backend. Each SDK run
 * starts with the tracker's sample and the SDK's own provided-session check on
 * the proxy; a refusal converts exactly as the stream loop does.
 */
function attempt(input: {
  agentManifest: Manifest;
  backends: Record<string, RoutableBackendSession>;
  pointer: () => ActivePointer;
  lazy: boolean;
}) {
  const homeKey = "home";
  const backendFor = (pointer: ActivePointer) =>
    input.backends[pointer.activeSandboxId ?? homeKey]!;
  const proxy = new RoutingSandboxSession({
    defaultResolved: input.lazy
      ? {
          session: { state: { manifest: input.agentManifest } } as RoutableBackendSession,
          sandboxId: null,
          kind: UNPROVISIONED_BACKEND_KIND,
        }
      : {
          session: backendFor(input.pointer()),
          sandboxId: input.pointer().activeSandboxId,
          kind: input.pointer().activeSandboxId ? "selfhosted" : "modal",
        },
    readPointer: async () => input.pointer(),
    resolveActiveBackend: async (pointer) => ({
      session: backendFor(pointer),
      sandboxId: pointer.activeSandboxId,
      kind: pointer.activeSandboxId ? "selfhosted" : "modal",
    }),
  });
  const moves = createProvidedSessionMoveTracker(() => proxy);
  return {
    /** One SDK run: "passed", "failed" (the turn fails) or "moved" (recovery). */
    async run(): Promise<"passed" | "failed" | "moved"> {
      moves.runStarting();
      const refusal = await applyManifestToProvidedSession(proxy, input.agentManifest).catch(
        (error: unknown) => error,
      );
      if (refusal === undefined) return "passed";
      if (!isProvidedSessionManifestRefusal(refusal)) throw refusal;
      return moves.movedSincePreviousRun() ? "moved" : "failed";
    },
    /** A tool call during the run: the proxy resolves the active route. */
    async operate(): Promise<void> {
      await proxy.exec({ cmd: "pwd" });
    },
  };
}

describe("provided session move proof", () => {
  const agentManifest = new Manifest({ root: "/workspace", entries: agentEntries() });

  test("a lazy turn's vacuous first check never proves a move for the box's own conflict", async () => {
    // The provisioned box conflicts with the agent's manifest from the start.
    const backends = { home: box(conflictingEntries()) };
    const pointer = (): ActivePointer => ({ activeSandboxId: null, activeEpoch: 0 });
    for (let freshAttempt = 0; freshAttempt < 2; freshAttempt += 1) {
      const current = attempt({ agentManifest, backends, pointer, lazy: true });
      // Run 1 checks the placeholder (the agent's own manifest) and passes.
      expect(await current.run()).toBe("passed");
      await current.operate();
      // Compaction starts run 2 on the real box: its conflict fails the turn.
      expect(await current.run()).toBe("failed");
    }
  });

  test("a refusal on the same real box the previous run checked is not a move", async () => {
    const home = box(agentEntries());
    const backends = { home };
    const pointer = (): ActivePointer => ({ activeSandboxId: null, activeEpoch: 0 });
    const current = attempt({ agentManifest, backends, pointer, lazy: false });
    expect(await current.run()).toBe("passed");
    // The same box's manifest changes under the attempt without a route move.
    (home as unknown as { state: { manifest: Manifest } }).state.manifest = new Manifest({
      root: "/workspace",
      entries: conflictingEntries(),
    });
    expect(await current.run()).toBe("failed");
  });

  test("a swap between runs after a real check is a move, and the fresh attempt cannot repeat it", async () => {
    // The incident's shape: the home box, a mid-run swap to a Connected
    // Machine whose session the agent's manifest conflicts with, then a later
    // run of the same attempt.
    const backends = {
      home: box(agentEntries(), { OPENGENI_DEPLOY_REVISION: "old" }),
      machine: box(conflictingEntries(), { OPENGENI_DEPLOY_REVISION: "new" }),
    };
    let activeSandboxId: string | null = null;
    const pointer = (): ActivePointer => ({
      activeSandboxId,
      activeEpoch: activeSandboxId ? 1 : 0,
    });
    const lazyTurn = attempt({ agentManifest, backends, pointer, lazy: true });
    expect(await lazyTurn.run()).toBe("passed");
    await lazyTurn.operate();
    // A final-reply nudge runs again on the real home box, whose environment
    // differs from the agent's: the live session keeps its own, no refusal.
    expect(await lazyTurn.run()).toBe("passed");
    activeSandboxId = "machine";
    await lazyTurn.operate();
    // Compaction starts another run on the moved route.
    expect(await lazyTurn.run()).toBe("moved");

    // The fresh attempt is built for the committed route. Its conflict with
    // that route is its own, so it fails rather than recovering again.
    for (const lazy of [true, false]) {
      const fresh = attempt({ agentManifest, backends, pointer, lazy });
      if (lazy) {
        expect(await fresh.run()).toBe("passed");
        await fresh.operate();
      }
      expect(await fresh.run()).toBe("failed");
    }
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
   * run (1-based) that throws `refusal` at run start. */
  async function runTurn(refuseRun: number, refusal: () => Promise<Error> = sdkRefusal) {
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
        if (runStreamCalls === refuseRun) throw await refusal();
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

  test("a refusal proven to follow a move continues the same turn in a fresh attempt", async () => {
    // What the stream loop raises once the move is proven (see above).
    const run = await runTurn(
      2,
      async () => new ProvidedSandboxSessionChangedError(await sdkRefusal()),
    );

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

  test("a later run's refusal without a proven move fails the turn as before", async () => {
    // This turn has no live session that could have moved between its runs.
    const run = await runTurn(2);

    expect(run.runStreamCalls).toBe(2);
    expect(run.result).toMatchObject({ status: "failed", attemptId: run.attemptId });
    expect(run.events.map((event) => event.type)).toContain("turn.failed");
    expect(run.events.map((event) => event.type)).not.toContain("turn.recovery.requested");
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
