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
import { eq } from "drizzle-orm";
import type { Model } from "@openai/agents";
import { dir, file, Manifest } from "@openai/agents/sandbox";
import { ControlRequest, ControlResponse } from "@opengeni/agent-proto";
import {
  bootstrapWorkspace,
  claimEnrollmentConnection,
  createDb,
  createEnrollment,
  createSandbox,
  createSession,
  getSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
  setActiveSandbox,
  setEnrollmentOpStreamState,
  withWorkspaceRls,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import type { OpStreamConnection } from "@opengeni/events";
import {
  CompactionNeededError,
  createProductionAgentRuntime,
  createMockSelfhostedOpStream,
  MockAgentResponder,
  subjectFor,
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
} from "../src/activities/agent-turn/errors/sandbox-failures";
import { createProvidedSessionMoveTracker } from "../src/activities/agent-turn/turn-sandbox-access";
import { UNPROVISIONED_BACKEND_KIND } from "../src/sandbox-routing/wrap-lazy-turn-box";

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
      return moves.movedUnderAttempt() ? "moved" : "failed";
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

  test("a lazy turn that moves away and back is not a move when the home box conflicts with itself", async () => {
    const home = box(agentEntries());
    const backends = { home, machine: box(agentEntries()) };
    let activeSandboxId: string | null = null;
    let activeEpoch = 0;
    const pointer = (): ActivePointer => ({ activeSandboxId, activeEpoch });
    const lazyTurn = attempt({ agentManifest, backends, pointer, lazy: true });
    // Run 1 checks the placeholder; a home operation sets the baseline
    // without any SDK check of the home box.
    expect(await lazyTurn.run()).toBe("passed");
    await lazyTurn.operate();
    activeSandboxId = "machine";
    activeEpoch = 1;
    await lazyTurn.operate();
    expect(await lazyTurn.run()).toBe("passed");
    activeSandboxId = null;
    activeEpoch = 2;
    await lazyTurn.operate();
    // Back on the baseline, the home box's own conflict refuses run 3.
    (home as unknown as { state: { manifest: Manifest } }).state.manifest = new Manifest({
      root: "/workspace",
      entries: conflictingEntries(),
    });
    expect(await lazyTurn.run()).toBe("failed");
  });

  test("the incident's sequence is a move: lazy run 1, home box, swap, machine, compaction run", async () => {
    // Exactly what happened: the lazy turn's first run checked the
    // placeholder, then provisioned the home box, swapped to a Connected
    // Machine and worked there, all inside run 1. Compaction started run 2.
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
    activeSandboxId = "machine";
    await lazyTurn.operate();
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

  test("a swap after a real check on the home box is a move, and the fresh attempt cannot repeat it", async () => {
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

  type TurnOptions = {
    /** The SDK run (1-based) whose start throws `refusal` instead of running. */
    refuseRun?: number;
    refusal?: () => Promise<Error>;
    /** A real lazy local home box behind the turn's routing proxy, and
     * optionally a Connected Machine (answered in memory) to swap to. */
    routed?: {
      machine: boolean;
      /** Runs inside run 1, after the SDK checked the proxy, before the first
       * model response. */
      duringFirstRun: (input: {
        proxy: RoutingSandboxSession;
        swapToMachine: () => Promise<void>;
      }) => Promise<void>;
    };
  };

  /** A MemoryEventBus whose in-memory Connected Machine answers control and
   * op-stream requests. */
  function busWithMachine(
    workspaceId: string,
    agentId: string,
    connectionInstanceId: string,
  ): MemoryEventBus {
    const bus = new MemoryEventBus();
    const stream = createMockSelfhostedOpStream({
      responder: new MockAgentResponder({ hostname: "the-laptop" }),
      workspaceId,
      agentId,
      connectionInstanceId,
    });
    bus.subscribeRequests(
      subjectFor(workspaceId, agentId, connectionInstanceId),
      async (payload, subject) => {
        const response = await stream.controlRpc.request(subject, ControlRequest.decode(payload), {
          timeoutMs: 0,
        });
        return ControlResponse.encode(response).finish();
      },
    );
    const transport = stream.transport;
    const connection: OpStreamConnection = {
      subscribe(subject) {
        const values: Array<{ data: Uint8Array }> = [];
        const readers: Array<(result: IteratorResult<{ data: Uint8Array }>) => void> = [];
        let done = false;
        let release: (() => void) | undefined;
        void transport
          .subscribe(subject, (data) => {
            const reader = readers.shift();
            if (reader) reader({ done: false, value: { data } });
            else values.push({ data });
          })
          .then((subscription) => {
            if (done) subscription.unsubscribe();
            else release = subscription.unsubscribe;
          });
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                const value = values.shift();
                if (value) return Promise.resolve({ done: false as const, value });
                if (done) return Promise.resolve({ done: true as const, value: undefined });
                return new Promise<IteratorResult<{ data: Uint8Array }>>((resolve) =>
                  readers.push(resolve),
                );
              },
            };
          },
          unsubscribe() {
            if (done) return;
            done = true;
            release?.();
            for (const reader of readers.splice(0)) reader({ done: true, value: undefined });
          },
        };
      },
      publish(subject, payload) {
        void transport.publish(subject, payload);
      },
      async flush() {},
    };
    Object.assign(bus, { getOpStreamConnection: () => connection });
    return bus;
  }

  /** One user turn whose first run needs compaction, so the attempt starts a
   * second SDK run. */
  async function runTurn(turn: TurnOptions) {
    const { refuseRun, refusal = sdkRefusal, routed } = turn;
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
      sandboxBackend: routed ? "local" : "none",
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

    let machineSandboxId: string | null = null;
    let machineEnrollmentId: string | null = null;
    let bus = new MemoryEventBus();
    if (routed?.machine) {
      const enrollment = await createEnrollment(client.db, {
        accountId: grant.accountId,
        workspaceId,
        pubkey: `ed25519:${crypto.randomUUID()}`,
        exposure: "whole-machine",
        hasDisplay: false,
        allowScreenControl: false,
        os: "linux",
        arch: "x86_64",
      });
      const machine = await createSandbox(client.db, {
        accountId: grant.accountId,
        workspaceId,
        kind: "selfhosted",
        name: "laptop",
        enrollmentId: enrollment.id,
      });
      machineSandboxId = machine.id;
      const connectionInstanceId = crypto.randomUUID();
      const claimed = await claimEnrollmentConnection(client.db, {
        accountId: grant.accountId,
        workspaceId,
        enrollmentId: enrollment.id,
        credentialGeneration: enrollment.credentialGeneration,
        connectionInstanceId,
        leaseMs: 120_000,
      });
      expect(claimed.claimed).toBe(true);
      await setEnrollmentOpStreamState(client.db, {
        accountId: grant.accountId,
        workspaceId,
        enrollmentId: enrollment.id,
        opStream: true,
        connectionInstanceId,
      });
      machineEnrollmentId = enrollment.id;
      bus = busWithMachine(workspaceId, enrollment.id, connectionInstanceId);
    }

    const scriptedModel = new ScriptedModel([
      {
        error: new CompactionNeededError({
          signalTokens: 250_000,
          thresholdTokens: 225_000,
          signalSource: "provider",
        }),
      },
      // The route's model writes the checkpoint summary on the agent's own
      // prepared request (the same model as the turn on this route).
      {
        outputText: "Earlier work is done; continue on the moved session.",
        providerData: { finish_reason: "stop" },
      },
      { outputText: "Continued on the moved session." },
    ]);
    let proxy: RoutingSandboxSession | null = null;
    const model: Model = {
      getResponse: async (request) => await scriptedModel.getResponse(request),
      async *getStreamedResponse(request) {
        if (routed && scriptedModel.calls === 0) {
          if (!proxy) throw new Error("the turn has no routed live session");
          await routed.duringFirstRun({
            proxy,
            swapToMachine: async () => {
              // The machine reports the home box's root (a different root is
              // its own route fence), so the swap itself is accepted.
              const homeRoot = (proxy!.state as { manifest: Manifest }).manifest.root;
              await withWorkspaceRls(client.db, workspaceId, async (db) => {
                await db
                  .update(schema.enrollments)
                  .set({ workspaceRoot: homeRoot })
                  .where(eq(schema.enrollments.id, machineEnrollmentId!));
              });
              const swapped = await setActiveSandbox(client.db, {
                accountId: grant.accountId,
                workspaceId,
                sessionId: session.id,
                targetSandboxId: machineSandboxId,
                expectedEpoch: 0,
              });
              expect(swapped.swapped).toBe(true);
            },
          });
        }
        yield* scriptedModel.getStreamedResponse(request);
      },
    };
    const productionRuntime = createProductionAgentRuntime({ model });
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
        model,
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
        const owned = options?.ownedSandbox?.session;
        if (owned instanceof RoutingSandboxSession) proxy = owned;
        // The SDK refuses at run start, before any model request.
        if (runStreamCalls === refuseRun) throw await refusal();
        return await productionRuntime.runStream(agent, preparedInput, settings, options);
      },
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        ...(routed
          ? {
              sandboxBackend: "local" as const,
              sandboxOwnershipEnabled: true,
              sandboxLazyProvisionEnabled: true,
              sandboxSelfhostedEnabled: true,
              selfhostedRelayUrl: "wss://relay.example",
            }
          : { sandboxBackend: "none" as const }),
      }),
      db: client.db,
      bus,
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
    return {
      workspaceId,
      session,
      attemptId,
      result,
      events,
      runStreamCalls,
      modelCalls: scriptedModel.calls,
      proxy,
    };
  }

  /** The checkpoint stored the route model's summary: one overflowed turn
   * request plus one summary request, never a trim fallback. */
  function expectStoredSummary(run: {
    events: Awaited<ReturnType<typeof listSessionEvents>>;
    modelCalls: number;
  }): void {
    expect(run.modelCalls).toBe(2);
    const compacted = run.events.filter((event) => event.type === "session.context.compacted");
    expect(compacted).toHaveLength(1);
    expect(compacted[0]?.payload).not.toHaveProperty("fallback");
    expect(compacted[0]?.payload).not.toMatchObject({ implementation: "deterministic_trim" });
  }

  test("a refusal proven to follow a move continues the same turn in a fresh attempt", async () => {
    // What the stream loop raises once the move is proven (see above).
    const run = await runTurn({
      refuseRun: 2,
      refusal: async () => new ProvidedSandboxSessionChangedError(await sdkRefusal()),
    });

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
    expectStoredSummary(run);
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
    const run = await runTurn({ refuseRun: 2 });

    expect(run.runStreamCalls).toBe(2);
    expect(run.result).toMatchObject({ status: "failed", attemptId: run.attemptId });
    expect(run.events.map((event) => event.type)).toContain("turn.failed");
    expect(run.events.map((event) => event.type)).not.toContain("turn.recovery.requested");
  }, 120_000);

  test("a refused first run is not a move and fails the turn as before (no recovery loop)", async () => {
    const run = await runTurn({ refuseRun: 1 });

    expect(run.runStreamCalls).toBe(1);
    expect(run.result).toMatchObject({ status: "failed", attemptId: run.attemptId });
    expect(await getSessionTurn(client.db, run.workspaceId, run.result.turnId)).toMatchObject({
      status: "failed",
    });
    expect(run.events.map((event) => event.type)).toContain("turn.failed");
    expect(run.events.map((event) => event.type)).not.toContain("turn.recovery.requested");
  }, 120_000);

  // The two tests below go through the real stream loop with the turn's own
  // lazy routing proxy and the Agents SDK's own run-start check; only the
  // model is scripted. Both give the live backend the same conflict with the
  // agent's manifest; only whether the session moved differs.

  /** The live backend's manifest now conflicts with the agent's (a root the
   * SDK refuses to change), so the next SDK run is refused at its start. */
  function conflictWithAgent(proxy: RoutingSandboxSession): void {
    const state = proxy.state as { manifest: Manifest };
    state.manifest = new Manifest({ root: "/conflicting-root" });
  }

  test("the incident's sequence on a real routing proxy: the SDK refuses the compaction run and the turn continues", async () => {
    const run = await runTurn({
      routed: {
        machine: true,
        // Run 1 checked the lazy placeholder. Inside it the first command
        // provisions the home box, the chat moves to the Connected Machine and
        // the next command runs there.
        duringFirstRun: async ({ proxy, swapToMachine }) => {
          await proxy.exec({ cmd: "true" });
          expect(proxy.stateBackend()?.kind).toBe("unix_local");
          await swapToMachine();
          await proxy.exec({ cmd: "pwd" });
          expect(proxy.stateBackend()?.kind).toBe("selfhosted");
          conflictWithAgent(proxy);
        },
      },
    });

    // Compaction started run 2, which the SDK refused on the machine.
    expect(run.runStreamCalls).toBe(2);
    expect(run.result).toMatchObject({ status: "recovering", attemptId: run.attemptId });
    expect(run.events.map((event) => event.type)).not.toContain("turn.failed");
    expectStoredSummary(run);
    expect(run.events).toContainEqual(
      expect.objectContaining({
        type: "turn.recovery.requested",
        payload: expect.objectContaining({
          reason: "sandbox_route_transition",
          code: "provided_session_changed_this_attempt",
        }),
      }),
    );
  }, 180_000);

  test("a real refusal on the same box the attempt has stood on fails the turn", async () => {
    const run = await runTurn({
      routed: {
        machine: false,
        duringFirstRun: async ({ proxy }) => {
          await proxy.exec({ cmd: "true" });
          expect(proxy.stateBackend()?.kind).toBe("unix_local");
          // The same conflict as above, on the box the attempt stood on.
          conflictWithAgent(proxy);
        },
      },
    });

    expect(run.runStreamCalls).toBe(2);
    expect(run.result).toMatchObject({ status: "failed", attemptId: run.attemptId });
    const types = run.events.map((event) => event.type);
    expectStoredSummary(run);
    expect(types).toContain("turn.failed");
    expect(types).not.toContain("turn.recovery.requested");
    expect(JSON.stringify(run.events.find((event) => event.type === "turn.failed"))).toContain(
      "cannot change manifest.root",
    );
  }, 180_000);
});
