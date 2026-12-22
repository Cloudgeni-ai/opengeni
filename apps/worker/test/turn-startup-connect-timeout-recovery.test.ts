import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { goalContinuationFailedRationale, turnFailureRecoveryHint } from "@opengeni/contracts";
import * as db from "@opengeni/db";
import * as events from "@opengeni/events";
import { PrefixedMcpServer } from "@opengeni/runtime";
import { RoutingMutationOutcomeUnknownError } from "@opengeni/runtime/sandbox";
import type { MCPServer } from "@openai/agents";
import * as parentWake from "../src/activities/parent-wake";
import { settleTurnFailure } from "../src/activities/agent-turn/failure-settlement/settle";
import {
  FIRST_PARTY_MCP_SETUP_RETRY_MS,
  FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
} from "../src/activities/agent-turn/provider-recovery-policy";

// A goal continuation's turn failed in its "tools" startup step after 10.5 s
// with undici's connect timeout to the internal API: no model call, no tool
// call. The required first-party setup wait did not recognize the code, so the
// turn fell through to an unclassified failure, stopped the chat and paused
// the goal with nobody retrying it.

const restores: Array<{ mockRestore(): void }> = [];
function spy<T extends object, K extends keyof T>(target: T, key: K) {
  // oxlint-disable-next-line typescript/no-explicit-any
  const handle = spyOn(target as any, key as any);
  restores.push(handle);
  return handle;
}
afterEach(() => {
  while (restores.length > 0) restores.pop()!.mockRestore();
});

/** Undici's class: `code` UND_ERR_CONNECT_TIMEOUT, thrown while the socket was opening. */
class ConnectTimeoutError extends Error {
  readonly code = "UND_ERR_CONNECT_TIMEOUT";
  constructor() {
    super("Connect Timeout Error (attempted address: api.internal:8000, timeout: 10000ms)");
    this.name = "ConnectTimeoutError";
  }
}

/** As the pinned request transport throws it, and as fetch wraps it. */
const connectTimeouts = (): Error[] => [
  new ConnectTimeoutError(),
  new TypeError("fetch failed", { cause: new ConnectTimeoutError() }),
];

/** The required first-party server, as turn startup connects it. */
function firstPartyServer(failures: Error[]) {
  const counts = { connects: 0, calls: 0 };
  const inner: MCPServer = {
    name: "internal-api",
    cacheToolsList: false,
    async connect() {
      counts.connects += 1;
      const failure = failures.shift();
      if (failure) throw failure;
    },
    async close() {},
    async listTools() {
      return [];
    },
    async callTool() {
      counts.calls += 1;
      return [];
    },
  };
  const server = new PrefixedMcpServer(
    inner,
    "opengeni",
    undefined,
    false,
    undefined,
    "opengeni",
    true,
  );
  return { server, counts };
}

async function setupFailure(server: PrefixedMcpServer): Promise<unknown> {
  const publicError = await server.connect().then(
    () => {
      throw new Error("expected setup to fail");
    },
    (error: unknown) => error,
  );
  return server.unwrapLifecycleError(publicError as Error, "connect");
}

function failureDeps(
  error: unknown,
  options: {
    triggerType?: string;
    providerRecoveryCount?: number;
    modelRequestStarted?: boolean;
  } = {},
) {
  const settle = mock(async (_input: unknown) => true);
  const reconcile = mock(async (_options?: { requireDurable?: boolean }) => undefined);
  const order: string[] = [];
  reconcile.mockImplementation(async (reconcileOptions?: { requireDurable?: boolean }) => {
    order.push(reconcileOptions?.requireDurable ? "checkpoint:durable" : "checkpoint");
  });
  const deps = {
    error,
    input: {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
      workflowId: "session-session-1",
    },
    settings: {},
    db: {},
    bus: {},
    observability: {
      incrementCounter: () => undefined,
      observeHistogram: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      info: () => undefined,
    },
    wakeSessionWorkflow: async () => undefined,
    cancellationSignal: undefined,
    sandboxRotationController: new AbortController(),
    noteCancellationRequested: () => undefined,
    codexWorkspaceKey: "workspace-key",
    control: {
      cancellationRequestedAt: null,
      activityStatus: "unknown",
      turnMetricOutcome: null as string | null,
      activityError: null as unknown,
    },
    attempt: {
      turnId: "turn-1",
      dispatchId: "dispatch-1",
      triggerEventId: "trigger-1",
      executionGeneration: 1,
      providerRecoveryCount: options.providerRecoveryCount ?? 0,
      modelRequestStarted: options.modelRequestStarted ?? false,
      redispatchesAtDispatch: 0,
      triggerType: options.triggerType ?? "system.update.delivered",
    },
    billingState: { isCodexTurn: false, isXaiTurn: false, isClaudeTurn: false },
    eventing: { publish: async () => [], turnStartedPublished: true, settle },
    providerTurn: {
      effectiveCodexCredentialId: null,
      codexCredentialFailoverLimit: 0,
      latestCodexUsage: null,
    } as Record<string, unknown>,
    leases: {
      codex: { lost: false, held: false },
      xai: { lost: false },
      claude: { lost: false },
    },
    historySink: { reconcileConversationTruth: reconcile },
    claimedResult: (value: Record<string, unknown>) => ({ ...value, turnId: "turn-1" }),
    flushRuntimeBatcher: async () => {
      order.push("flush");
    },
    acknowledgeLostAttemptOwnership: () => undefined,
    acknowledgeRecoveryQuiescence: () => undefined,
  };
  return { deps, settle, reconcile, order };
}

function runtime(toolProgress = { toolCallInFlight: false, toolInterruptedRecoveries: 0 }) {
  spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
  spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
  spy(db, "readSessionTurnToolProgressRecoveryState").mockResolvedValue(toolProgress);
  return spy(db, "requestSessionTurnRecovery").mockResolvedValue({
    action: "recovering",
    events: [],
  } as never);
}

function settledFailure(settle: ReturnType<typeof failureDeps>["settle"]) {
  return settle.mock.calls[0]![0] as {
    events: Array<{ type: string; payload: Record<string, unknown> }>;
    sessionStatus: string;
  };
}

describe("a connect timeout to the internal API during turn startup", () => {
  test("recovers the same accepted turn for every origin, then the next attempt connects", async () => {
    // A goal continuation, a person's message and a scheduled run's trigger.
    for (const triggerType of ["system.update.delivered", "user.message", "session.scheduled"]) {
      for (const timeout of connectTimeouts()) {
        const recovery = runtime();
        const { server, counts } = firstPartyServer([timeout]);
        const exact = await setupFailure(server);
        expect(exact).toBe(timeout);
        const { deps, settle } = failureDeps(exact, { triggerType });

        expect(await settleTurnFailure(deps as never)).toMatchObject({
          status: "recovering",
          continueDelayMs: FIRST_PARTY_MCP_SETUP_RETRY_MS,
        });
        // Nothing failed: no terminal event, no stopped chat, no goal pause.
        expect(settle).not.toHaveBeenCalled();
        expect(recovery).toHaveBeenCalledTimes(1);
        expect(recovery.mock.calls[0]![2]).toMatchObject({
          turnId: "turn-1",
          triggerEventId: "trigger-1",
          reason: FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
          retryAfterMs: FIRST_PARTY_MCP_SETUP_RETRY_MS,
        });
        // The replacement attempt reaches the API and starts normally.
        await server.connect();
        expect(await server.listTools()).toEqual([]);
        expect(counts).toEqual({ connects: 2, calls: 0 });
        while (restores.length > 0) restores.pop()!.mockRestore();
      }
    }
  });

  test("is retried where a non-transient startup failure still fails the turn", async () => {
    const recovery = runtime();
    const { server: timedOut } = firstPartyServer([new ConnectTimeoutError()]);
    const { deps: retried } = failureDeps(await setupFailure(timedOut));
    expect(await settleTurnFailure(retried as never)).toMatchObject({ status: "recovering" });

    // Not transient: a permission refusal, a protocol fault and a programming
    // error. Each fails the turn as before, without a retry.
    for (const failure of [
      Object.assign(new Error("Forbidden"), { status: 403 }),
      new TypeError("invalid protocol"),
      new TypeError("Cannot read properties of undefined (reading 'tools')"),
    ]) {
      const { server } = firstPartyServer([failure]);
      const { deps, settle } = failureDeps(await setupFailure(server));
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
      expect(settledFailure(settle).sessionStatus).toBe("failed");
    }
    expect(recovery).toHaveBeenCalledTimes(1);
  });
});

describe("a connect timeout to another internal service", () => {
  const escaped = () => new Error("Turn setup failed", { cause: new ConnectTimeoutError() });

  test("is retried with the bounded connectivity backoff", async () => {
    const recovery = runtime();
    const delays: number[] = [];
    for (let prior = 0; prior < 5; prior += 1) {
      const { deps, settle } = failureDeps(escaped(), { providerRecoveryCount: prior });
      const result = (await settleTurnFailure(deps as never)) as {
        status: string;
        continueDelayMs: number;
      };
      expect(result.status).toBe("recovering");
      expect(settle).not.toHaveBeenCalled();
      delays.push(result.continueDelayMs);
      expect(recovery.mock.calls.at(-1)![2]).toMatchObject({
        reason: "provider_unavailable",
        providerRecoveryCount: prior + 1,
      });
    }
    // Positive jitter of at most 20% on top of 2, 5, 15, 30 and 60 seconds.
    for (const [index, base] of [2_000, 5_000, 15_000, 30_000, 60_000].entries()) {
      expect(delays[index]).toBeGreaterThanOrEqual(base);
      expect(delays[index]).toBeLessThanOrEqual(base * 1.2);
    }
  });

  test("once exhausted, stops the chat so the person is told, and pauses the goal", async () => {
    const recovery = runtime();
    const { deps, settle } = failureDeps(escaped(), { providerRecoveryCount: 5 });
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
    const settled = settledFailure(settle);
    // The `turn.failed` of a top-level session is what sends the person's
    // phone "The agent ran into a problem. Open the session to retry."
    expect(settled.sessionStatus).toBe("failed");
    const failed = settled.events.find((event) => event.type === "turn.failed")!;
    expect(failed.payload).toMatchObject({
      code: "provider_unavailable",
      retryable: false,
      recoveryExhausted: true,
      providerRecoveryCount: 5,
      maxProviderRecoveryCount: 5,
    });
    // The settlement commit stamps this hint and, for a goal continuation,
    // pauses the goal with this rationale in the same transaction.
    expect(turnFailureRecoveryHint(failed.payload, { sessionFailed: true })).toBe("user");
    expect(goalContinuationFailedRationale(failed.payload, { sessionFailed: true })).toBe(
      "The goal's last automatic turn failed and stopped the chat. Send a message to continue.",
    );
  });

  test("after the model already ran, resumes only from durably saved history", async () => {
    const recovery = runtime();
    const { deps, order } = failureDeps(escaped(), { modelRequestStarted: true });
    recovery.mockImplementation((async () => {
      order.push("recover");
      return { action: "recovering", events: [] };
    }) as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    // Completed model and tool output is committed before the same turn is
    // re-queued, so the next attempt continues from it instead of replaying.
    expect(order).toEqual(["flush", "checkpoint:durable", "recover"]);
  });

  test("a tool call cut off mid-run shares the turn's budget instead of resetting it", async () => {
    // A running tool may already have acted. Each such interruption counts
    // since the turn's last tool progress, so repeated failures still end.
    const recovery = runtime({ toolCallInFlight: true, toolInterruptedRecoveries: 4 });
    const { deps: last } = failureDeps(escaped(), { modelRequestStarted: true });
    expect(await settleTurnFailure(last as never)).toMatchObject({ status: "recovering" });
    expect(recovery.mock.calls.at(-1)![2]).toMatchObject({ providerRecoveryCount: 5 });
    while (restores.length > 0) restores.pop()!.mockRestore();

    const after = runtime({ toolCallInFlight: true, toolInterruptedRecoveries: 5 });
    const { deps: exhausted, settle } = failureDeps(escaped(), { modelRequestStarted: true });
    expect(await settleTurnFailure(exhausted as never)).toMatchObject({ status: "failed" });
    expect(after).not.toHaveBeenCalled();
    expect(settledFailure(settle).events[0]).toMatchObject({
      type: "turn.failed",
      payload: { recoveryExhausted: true },
    });
  });

  test("never replays a mutation whose outcome is unknown, whatever transport failed", async () => {
    // A routed write was admitted, then settling it lost its connection: the
    // write may have happened, so the turn fails instead of running it again.
    const recovery = runtime();
    for (const code of ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED"]) {
      const unknown = new RoutingMutationOutcomeUnknownError(
        "writeFile",
        "mutation settlement unknown",
        { cause: Object.assign(new Error("transport failed"), { code }) },
      );
      for (const error of [
        unknown,
        new Error("Failed to run function tools", { cause: unknown }),
      ]) {
        const { deps, settle } = failureDeps(error, { modelRequestStarted: true });
        expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
        expect(settledFailure(settle).events[0]).toMatchObject({
          type: "turn.failed",
          payload: { retryable: false, automaticRecovery: "unavailable" },
        });
      }
    }
    expect(recovery).not.toHaveBeenCalled();
  });
});
