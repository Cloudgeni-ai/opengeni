import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { ToolCallError } from "@openai/agents";
import * as db from "@opengeni/db";
import * as events from "@opengeni/events";
import { ToolCallCommandNotStartedError } from "@opengeni/runtime";
import { ComputeControlError, SelfhostedControlError } from "@opengeni/runtime/sandbox";
import { ModalCommandStartPreDispatchUnavailableError } from "../../../packages/runtime/src/sandbox/providers/modal-command-router-wire";
import * as parentWake from "../src/activities/parent-wake";
import { settleTurnFailure } from "../src/activities/agent-turn/failure-settlement/settle";
import {
  createSandboxSetupReplayGuard,
  SandboxMachineReplacingError,
  sandboxSetupFailure,
} from "../src/activities/agent-turn/sandbox-setup-agent-failure";
import { createCoreSubscriptionRequests } from "../src/activities/agent-turn/subscription-core-requests";
import type { SubscriptionCoreTurn } from "../src/activities/agent-turn/turn-context";

// The exact production sequence: a subscription-core model answered with an
// exec_command call, and the command router was not ready before the command
// was sent. The answered request is still in the lane's custody while the
// tool runs, so recovery must checkpoint it, settle the call as not started,
// and use the connectivity backoff and limit.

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
// Setup retries carry a positive jitter; pin it so delays below stay exact.
beforeEach(() => {
  spy(Math, "random").mockReturnValue(0);
});

const identity: db.SubscriptionCoreTurnIdentity = {
  accountId: "account-1",
  workspaceId: "workspace-1",
  sessionId: "session-1",
  turnId: "turn-1",
  sessionOwnerSubjectId: "user:owner",
  sessionOwnerMembershipId: "00000000-0000-4000-8000-000000000001",
  initiatingHumanSubjectId: "user:owner",
  acceptedAuthorityV2: { version: 2, personal: [] },
};

async function notStartedExecFailure(): Promise<Error> {
  const proof = await ModalCommandStartPreDispatchUnavailableError.ensureReady({
    waitForReady: (_deadline: number, callback: (error: Error) => void) =>
      callback(new Error("router not ready")),
  } as never).catch((failure: Error) => failure);
  // The SDK rethrows the tool's failure in its own wrapper.
  return new ToolCallError(
    "Error running tool",
    new ToolCallCommandNotStartedError("call-exec", proof),
  );
}

/** A lane holding the answered request that asked for the tool. */
async function answeredLane(settles: string[]) {
  const lane = createCoreSubscriptionRequests({
    reserve: async (request) => ({ operationId: request.requestId }),
    settle: async ({ operationId, outcome }) => {
      settles.push(`${operationId}:${outcome}`);
    },
    displayName: "Provider",
    outcomeUnknown: () =>
      Object.assign(new Error("unknown"), { code: "subscription_core_request_outcome_unknown" }),
    isOutcomeUnknown: () => false,
  });
  const first = { requestId: "first", transportAttempt: 1 };
  await lane.reserve(first);
  await lane.observe({ ...first, outcome: "response_received" });
  expect(lane.canRecover()).toBe(false);
  return lane;
}

type Provider = "Codex" | "SuperGrok" | "Claude";

function deps(error: unknown, provider: Provider, requests: SubscriptionCoreTurn["requests"]) {
  const settle = mock(async (_input: unknown) => true);
  const core: SubscriptionCoreTurn = {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 4,
    personal: false,
    productModelId: "organization-subscription/model",
    requests,
  };
  const reconcile = mock(async (_options?: unknown) => undefined);
  return {
    settle,
    reconcile,
    deps: {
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
        turnMetricOutcome: null,
        activityError: null,
      },
      attempt: {
        turnId: "turn-1",
        dispatchId: "dispatch-1",
        triggerEventId: "trigger-1",
        executionGeneration: 3,
        // The model response that requested the tool reset the budget.
        providerRecoveryCount: 0,
        modelRequestStarted: true,
        redispatchesAtDispatch: 0,
        triggerType: "user",
      },
      billingState: {
        isCodexTurn: provider === "Codex",
        isXaiTurn: provider === "SuperGrok",
        isClaudeTurn: provider === "Claude",
      },
      eventing: { publish: async () => [], turnStartedPublished: true, settle },
      providerTurn: {
        codexSubscriptionCore: provider === "Codex" ? core : null,
        xaiSubscriptionCore: provider === "SuperGrok" ? core : null,
        claudeSubscriptionCore: provider === "Claude" ? core : null,
        latestClaudeUsage: new Map(),
      },
      leases: {
        codex: { lost: false },
        xai: { lost: false },
        claude: { lost: false, held: true, stopHeartbeat: () => undefined },
      },
      historySink: { reconcileConversationTruth: reconcile },
      claimedResult: (value: Record<string, unknown>) => ({ ...value, turnId: "turn-1" }),
      flushRuntimeBatcher: async () => undefined,
      acknowledgeLostAttemptOwnership: () => undefined,
      acknowledgeRecoveryQuiescence: () => undefined,
    },
  };
}

function coreRuntime() {
  spy(db, "subscriptionCoreSettlement").mockReturnValue({
    applySubscriptionCoreRefusal: async () => ({ receipt: false, health: false }),
  } as never);
  spy(db, "subscriptionCoreTurns").mockReturnValue({
    countSubscriptionCoreTurnRefusals: async () => 0,
    touchSubscriptionCoreBinding: async () => true,
  } as never);
  spy(db, "subscriptionCoreRequests").mockReturnValue({
    isSubscriptionCoreSourceDisconnected: async () => false,
  } as never);
  spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
  spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
}

function toolProgress(toolInterruptedRecoveries: number, toolCallInFlight = true) {
  return spy(db, "readSessionTurnToolProgressRecoveryState").mockResolvedValue({
    toolCallInFlight,
    toolInterruptedRecoveries,
  });
}

describe("a command that never started inside a tool call", () => {
  for (const provider of ["Codex", "SuperGrok", "Claude"] as const) {
    test(`recovers the same turn on a ${provider} core lane and settles the call as not started`, async () => {
      coreRuntime();
      toolProgress(0);
      const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      const settles: string[] = [];
      const { deps: input, settle } = deps(
        await notStartedExecFailure(),
        provider,
        await answeredLane(settles),
      );
      expect(await settleTurnFailure(input as never)).toMatchObject({
        status: "recovering",
        continueDelayMs: 2_000,
      });
      // The answered request is checkpointed after its history commits.
      expect(settles).toEqual(["first:response_received"]);
      expect(settle).not.toHaveBeenCalled();
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(recovery.mock.calls[0]![2]).toMatchObject({
        turnId: "turn-1",
        attemptId: "attempt-1",
        reason: "sandbox_command_start_unavailable",
        providerRecoveryCount: 1,
        notStartedToolCallIds: ["call-exec"],
        detail: {
          code: "sandbox_command_start_unavailable",
          retryable: true,
          continueDelayMs: 2_000,
          maxProviderRecoveryCount: 5,
        },
      });
    });
  }

  test("recoveries since the last tool progress keep the connectivity backoff and limit", async () => {
    coreRuntime();
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    for (const [prior, continueDelayMs] of [2_000, 5_000, 15_000, 30_000, 60_000].entries()) {
      toolProgress(prior);
      const { deps: input } = deps(await notStartedExecFailure(), "Codex", await answeredLane([]));
      expect(await settleTurnFailure(input as never)).toMatchObject({
        status: "recovering",
        continueDelayMs,
      });
      expect(recovery.mock.calls.at(-1)![2]).toMatchObject({
        providerRecoveryCount: prior + 1,
      });
    }
  });

  test("exhaustion fails the turn with a not-started call, so Retry stays available", async () => {
    coreRuntime();
    toolProgress(5);
    const recovery = spy(db, "requestSessionTurnRecovery");
    const { deps: input, settle } = deps(
      await notStartedExecFailure(),
      "Codex",
      await answeredLane([]),
    );
    expect(await settleTurnFailure(input as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ type: string; payload: Record<string, unknown> }>;
      notStartedToolCallIds?: string[];
    };
    expect(settled.notStartedToolCallIds).toEqual(["call-exec"]);
    expect(settled.events[0]).toMatchObject({
      type: "turn.failed",
      payload: {
        code: "sandbox_command_start_unavailable",
        retryable: false,
        recoveryExhausted: true,
        providerRecoveryCount: 5,
        maxProviderRecoveryCount: 5,
      },
    });
    expect(String(settled.events[0]!.payload.error)).toBe(
      "The sandbox isn't ready yet. Retried 5 times without success. Try again in a few minutes.",
    );
  });

  test("a turn without an in-flight tool keeps the model-response budget", async () => {
    coreRuntime();
    toolProgress(4, false);
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const { deps: input } = deps(await notStartedExecFailure(), "Codex", await answeredLane([]));
    expect(await settleTurnFailure(input as never)).toMatchObject({ continueDelayMs: 2_000 });
    expect(recovery.mock.calls[0]![2]).toMatchObject({ providerRecoveryCount: 1 });
  });

  test("a lane that cannot be made replay safe fails without promising a retry", async () => {
    coreRuntime();
    toolProgress(0);
    const recovery = spy(db, "requestSessionTurnRecovery");
    const unrecoverable = {
      checkpoint: async () => undefined,
      canRecover: () => false,
      hasUnknownOutcome: () => false,
      unknownIsOwnAndSettled: () => false,
    } as unknown as SubscriptionCoreTurn["requests"];
    const { deps: input, settle } = deps(await notStartedExecFailure(), "Codex", unrecoverable);
    expect(await settleTurnFailure(input as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ type: string; payload: Record<string, unknown> }>;
      notStartedToolCallIds?: string[];
    };
    expect(settled.notStartedToolCallIds).toEqual(["call-exec"]);
    expect(settled.events[0]!.payload).toMatchObject({
      code: "sandbox_command_start_unavailable",
      retryable: false,
      automaticRecovery: "unavailable",
      error:
        "The sandbox isn't ready yet. This turn couldn't be retried automatically. Try again, or send a message to continue.",
    });
    expect(String(settled.events[0]!.payload.error)).not.toContain("will retry");
  });
});

describe("a command waiting for its sandbox when the turn fails", () => {
  test("is settled as not started, so Retry stays available", async () => {
    coreRuntime();
    toolProgress(0);
    const { deps: input, settle } = deps(
      new Error("The sandbox did not start"),
      "Codex",
      await answeredLane([]),
    );
    let settledByFence = 0;
    (input.eventing as Record<string, unknown>).toolCancellationFenceRef = {
      current: {
        settleCommandCallsNotStarted: () => {
          settledByFence += 1;
          return ["call-waiting"];
        },
      },
    };
    expect(await settleTurnFailure(input as never)).toMatchObject({ status: "failed" });
    expect(settledByFence).toBe(1);
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ type: string }>;
      notStartedToolCallIds?: string[];
    };
    expect(settled.events[0]!.type).toBe("turn.failed");
    expect(settled.notStartedToolCallIds).toEqual(["call-waiting"]);
  });
});

describe("no sandbox capacity while a tool call waits for its sandbox", () => {
  // A standard-size session unless a test says otherwise.
  let sessionSize: "large" | null = null;
  beforeEach(() => {
    sessionSize = null;
    spy(db, "getSession").mockImplementation(async () => ({ sandboxSize: sessionSize }) as never);
  });
  // Staging: a Claude subscription turn's exec_command lazily created its
  // compute sandbox, and compute-control answered 503 no_capacity. The SDK
  // wraps the tool's failure on `.error`.
  function noCapacity(refusedSize?: "large"): Error {
    const refusal = new ComputeControlError({
      kind: "no_capacity",
      status: 503,
      message: "compute control service POST /v1/sandboxes: no host can take it now",
    });
    if (refusedSize) refusal.refusedSize = refusedSize;
    return new ToolCallError(
      "Failed to run function tools: ComputeControlError: compute control service POST /v1/sandboxes: no host can take it now",
      refusal,
    );
  }
  const route = {
    model: "claude-opus-5-5",
    modelLabel: "Claude Opus 5.5",
    providerLabel: "Claude subscription",
  };
  function withWaitingCall(input: Record<string, unknown>) {
    (input.attempt as Record<string, unknown>).modelRoutePresentation = route;
    (input.eventing as Record<string, unknown>).toolCancellationFenceRef = {
      current: { settleCommandCallsNotStarted: () => ["call-waiting"] },
    };
    return input;
  }

  test("parks the same turn in the capacity line, not a model outage", async () => {
    coreRuntime();
    toolProgress(0);
    const line = spy(db, "recordCapacityReleaseRefusal").mockResolvedValue({
      ticket: 42,
      holdMs: 17_000,
    });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const { deps: input, settle } = deps(noCapacity(), "Claude", await answeredLane([]));
    const result = (await settleTurnFailure(withWaitingCall(input) as never)) as {
      status: string;
      continueDelayMs: number;
    };
    expect(result).toMatchObject({ status: "recovering", continueDelayMs: 17_000 });
    expect(settle).not.toHaveBeenCalled();
    // A first refusal takes a new place at the back of the compute line.
    expect(line.mock.calls[0]![1]).toEqual({ line: "sandbox:compute" });
    const request = recovery.mock.calls[0]![2] as Record<string, unknown> & {
      detail: Record<string, unknown>;
    };
    expect(request).toMatchObject({
      reason: "sandbox_capacity_unavailable",
      retryAfterMs: 17_000,
      sandboxCapacityWait: { backend: "compute", ticket: 42 },
      notStartedToolCallIds: ["call-waiting"],
      detail: {
        code: "sandbox_capacity_unavailable",
        retryable: true,
        error:
          "No sandbox capacity is available right now. The same turn will retry after a short delay.",
        continueDelayMs: 17_000,
      },
    });
    // A dependency wait: no retry budget is spent or shown.
    expect(request).not.toHaveProperty("providerRecoveryCount");
    expect(request.detail).not.toHaveProperty("providerRecoveryCount");
    expect(request.detail).not.toHaveProperty("maxProviderRecoveryCount");
    expect(request.detail).not.toHaveProperty("modelLabel");
    expect(request.detail).not.toHaveProperty("providerCondition");
  });

  test("a turn refused again keeps its place in line and never exhausts", async () => {
    coreRuntime();
    // The staging storm: five budgeted recoveries used to fail the turn here.
    toolProgress(5);
    const line = spy(db, "recordCapacityReleaseRefusal").mockResolvedValue({
      ticket: 7,
      holdMs: 30_000,
      slowedAtMs: 1_700_000_000_000,
      slows: 2,
    });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const { deps: input, settle } = deps(noCapacity(), "Claude", await answeredLane([]));
    const attempt = input.attempt as Record<string, unknown>;
    attempt.providerRecoveryCount = 5;
    // The previous attempt parked with ticket 7; this claim is the next generation.
    attempt.sandboxCapacityWait = {
      version: 1,
      backend: "compute",
      ticket: 7,
      executionGeneration: (attempt.executionGeneration as number) - 1,
      slowedAt: 1_700_000_000_000,
      slows: 2,
    };
    expect(await settleTurnFailure(withWaitingCall(input) as never)).toMatchObject({
      status: "recovering",
      continueDelayMs: 30_000,
    });
    expect(settle).not.toHaveBeenCalled();
    // It continues its wait: its place, and when its refusal last slowed the
    // line (which this refusal then does not do again).
    expect(line.mock.calls[0]![1]).toEqual({
      line: "sandbox:compute",
      ticket: 7,
      slowedAtMs: 1_700_000_000_000,
      slows: 2,
    });
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      sandboxCapacityWait: {
        backend: "compute",
        ticket: 7,
        slowedAt: 1_700_000_000_000,
        slows: 2,
      },
    });

    // An older place (another wait since) is not continued.
    line.mockClear();
    attempt.sandboxCapacityWait = {
      version: 1,
      backend: "compute",
      ticket: 3,
      executionGeneration: (attempt.executionGeneration as number) - 2,
    };
    const again = deps(noCapacity(), "Claude", await answeredLane([]));
    Object.assign(again.deps.attempt as Record<string, unknown>, {
      sandboxCapacityWait: attempt.sandboxCapacityWait,
    });
    await settleTurnFailure(withWaitingCall(again.deps) as never);
    expect(line.mock.calls[0]![1]).toEqual({ line: "sandbox:compute" });

    // A large session whose box is standard (its large create fell back) was
    // refused by the standard fleet: it waits with standard turns, never
    // ahead of them in the large line.
    line.mockClear();
    recovery.mockClear();
    sessionSize = "large";
    const fellBack = deps(noCapacity(), "Claude", await answeredLane([]));
    await settleTurnFailure(withWaitingCall(fellBack.deps) as never);
    expect(line.mock.calls[0]![1]).toEqual({ line: "sandbox:compute" });
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      sandboxCapacityWait: { backend: "compute", ticket: 7 },
    });
    expect(
      (recovery.mock.calls[0]![2] as { sandboxCapacityWait: object }).sandboxCapacityWait,
    ).not.toHaveProperty("size");

    // A box created large waits in its own line, so its refusals never hold
    // standard turns back; the standard place it held is not continued there.
    line.mockClear();
    recovery.mockClear();
    const large = deps(noCapacity("large"), "Claude", await answeredLane([]));
    const largeAttempt = large.deps.attempt as Record<string, unknown>;
    largeAttempt.sandboxCapacityWait = {
      version: 1,
      backend: "compute",
      ticket: 7,
      executionGeneration: (largeAttempt.executionGeneration as number) - 1,
    };
    await settleTurnFailure(withWaitingCall(large.deps) as never);
    expect(line.mock.calls[0]![1]).toEqual({ line: "sandbox:compute:large" });
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      sandboxCapacityWait: { backend: "compute", size: "large", ticket: 7 },
    });
    // Refused again, it keeps its place in the large line.
    line.mockClear();
    largeAttempt.sandboxCapacityWait = {
      ...(largeAttempt.sandboxCapacityWait as Record<string, unknown>),
      size: "large",
    };
    const largeAgain = deps(noCapacity("large"), "Claude", await answeredLane([]));
    Object.assign(largeAgain.deps.attempt as Record<string, unknown>, {
      sandboxCapacityWait: largeAttempt.sandboxCapacityWait,
      executionGeneration: largeAttempt.executionGeneration,
    });
    await settleTurnFailure(withWaitingCall(largeAgain.deps) as never);
    expect(line.mock.calls[0]![1]).toEqual({ line: "sandbox:compute:large", ticket: 7 });
  });

  test("a turn its subscription line just released slows that line when the fleet is full", async () => {
    coreRuntime();
    toolProgress(0);
    const line = spy(db, "recordCapacityReleaseRefusal").mockResolvedValue({
      ticket: 9,
      holdMs: 20_000,
    });
    const slow = spy(db, "slowCapacityReleaseLine").mockResolvedValue(undefined);
    spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const pool = "subscription:codex:049d0b24-7665-4dbe-a7d8-4c2dc8e5674c";
    const { deps: input } = deps(noCapacity(), "Claude", await answeredLane([]));
    const attempt = input.attempt as Record<string, unknown>;
    // Released at the previous generation: this attempt is the release.
    attempt.subscriptionCapacityRelease = {
      version: 1,
      line: pool,
      ticket: 31,
      executionGeneration: (attempt.executionGeneration as number) - 1,
    };
    await settleTurnFailure(withWaitingCall(input) as never);
    // The turn joins the sandbox line; its pool's line only slows (it never
    // moves back over tickets it already released).
    expect(line.mock.calls.map((call) => call[1])).toEqual([{ line: "sandbox:compute" }]);
    expect(slow.mock.calls.map((call) => call[1])).toEqual([{ line: pool, ticket: 31 }]);

    // A later attempt of the same turn is not that release: one refusal each.
    line.mockClear();
    slow.mockClear();
    const later = deps(noCapacity(), "Claude", await answeredLane([]));
    const laterAttempt = later.deps.attempt as Record<string, unknown>;
    laterAttempt.subscriptionCapacityRelease = {
      version: 1,
      line: pool,
      ticket: 31,
      executionGeneration: (laterAttempt.executionGeneration as number) - 2,
    };
    await settleTurnFailure(withWaitingCall(later.deps) as never);
    expect(line.mock.calls.map((call) => call[1])).toEqual([{ line: "sandbox:compute" }]);
    expect(slow).not.toHaveBeenCalled();
  });

  test("without the line the turn still waits, at the usual backpressure pace", async () => {
    coreRuntime();
    toolProgress(0);
    spy(db, "recordCapacityReleaseRefusal").mockRejectedValue(new Error("database unavailable"));
    const warn = spy(console, "warn").mockImplementation(() => {});
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const { deps: input } = deps(noCapacity(), "Claude", await answeredLane([]));
    const result = (await settleTurnFailure(withWaitingCall(input) as never)) as {
      status: string;
      continueDelayMs: number;
    };
    expect(result.status).toBe("recovering");
    expect(result.continueDelayMs).toBeGreaterThanOrEqual(60_000);
    expect(result.continueDelayMs).toBeLessThanOrEqual(65_000);
    expect(warn).toHaveBeenCalled();
    const request = recovery.mock.calls[0]![2] as Record<string, unknown>;
    expect(request).not.toHaveProperty("sandboxCapacityWait");
    expect(request).not.toHaveProperty("providerRecoveryCount");
  });
});

describe("the sandbox's agent does not answer during setup", () => {
  // Production: the first sandbox tool call of a compute turn lazily set up its
  // sandbox, and the machine agent was replaced while the credential seed ran.
  // Nothing the model asked for reached the box.
  function agentReplaced() {
    return new SelfhostedControlError({
      message:
        "The machine's agent was replaced before this command's outcome was known: it may not have started, may still be running, or may have finished. A stop has been requested for it.",
      code: 0 as never,
      reason: "agent_offline",
      retryable: false,
      agentOffline: true,
      connectionReplaced: true,
    });
  }
  function waitingCall(input: Record<string, unknown>) {
    (input.eventing as Record<string, unknown>).toolCancellationFenceRef = {
      current: { settleCommandCallsNotStarted: () => ["call-waiting"] },
    };
    return input;
  }

  test("recovers the same turn after a short delay and settles the call as not started", async () => {
    coreRuntime();
    toolProgress(0);
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const setupFailure = sandboxSetupFailure(createSandboxSetupReplayGuard(), agentReplaced());
    const { deps: input, settle } = deps(
      new ToolCallError(
        `Failed to run function tools: ${String(agentReplaced())}`,
        setupFailure as Error,
      ),
      "Codex",
      await answeredLane([]),
    );
    expect(await settleTurnFailure(waitingCall(input) as never)).toMatchObject({
      status: "recovering",
      continueDelayMs: 2_000,
    });
    expect(settle).not.toHaveBeenCalled();
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      reason: "sandbox_command_start_unavailable",
      providerRecoveryCount: 1,
      notStartedToolCallIds: ["call-waiting"],
      detail: {
        code: "sandbox_command_start_unavailable",
        retryable: true,
        continueDelayMs: 2_000,
        maxProviderRecoveryCount: 5,
      },
    });
  });

  test("the same failure from a model command that may have run still fails the turn", async () => {
    coreRuntime();
    toolProgress(0);
    const recovery = spy(db, "requestSessionTurnRecovery");
    const { deps: input, settle } = deps(
      new ToolCallError(
        `Failed to run function tools: ${String(agentReplaced())}`,
        agentReplaced(),
      ),
      "Codex",
      await answeredLane([]),
    );
    expect(await settleTurnFailure(input as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    expect(settled.events[0]!.type).toBe("turn.failed");
    expect(settled.events[0]!.payload.code).not.toBe("sandbox_command_start_unavailable");
  });
});

describe("a command waiting for a workspace machine that is being replaced", () => {
  // Staging: a Modal box's /bin/sh was removed. The next turn's exec_command
  // lazily set up the box, setup found it could not start programs and asked
  // for its replacement, and the turn waits on that rotation. The command
  // never reached the box.
  function replacing(): Error {
    const transition = new db.SandboxLeaseTransitionError(
      "group-1",
      1,
      "rotation_in_progress",
      "modal",
      "sb-1",
      "warm",
    );
    return new ToolCallError(
      "Failed to run function tools: SandboxMachineReplacingError",
      new SandboxMachineReplacingError(transition),
    );
  }
  function rotatingLease() {
    spy(db, "readLease").mockResolvedValue({
      leaseEpoch: 1,
      rotationRequestedAt: new Date(),
      rotationReason: "operator",
    } as never);
  }
  function withFence(input: Record<string, unknown>, settled: string[]) {
    (input.eventing as Record<string, unknown>).toolCancellationFenceRef = {
      current: { settleCommandCallsNotStarted: () => settled },
    };
    return input;
  }

  test("settles the waiting call as not started while the same turn waits", async () => {
    coreRuntime();
    rotatingLease();
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const { deps: input, settle } = deps(replacing(), "Codex", await answeredLane([]));
    expect(await settleTurnFailure(withFence(input, ["call-waiting"]) as never)).toMatchObject({
      status: "recovering",
    });
    expect(settle).not.toHaveBeenCalled();
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      reason: "sandbox_lifecycle_transition",
      notStartedToolCallIds: ["call-waiting"],
      sandboxLifecycleWait: {
        sandboxGroupId: "group-1",
        leaseEpoch: 1,
        reason: "rotation_in_progress",
      },
    });
  });

  test("a command that reached the box keeps its unknown outcome", async () => {
    coreRuntime();
    rotatingLease();
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    const { deps: input } = deps(replacing(), "Codex", await answeredLane([]));
    expect(await settleTurnFailure(withFence(input, []) as never)).toMatchObject({
      status: "recovering",
    });
    expect(recovery.mock.calls[0]![2]).toMatchObject({ reason: "sandbox_lifecycle_transition" });
    expect(recovery.mock.calls[0]![2]).not.toHaveProperty("notStartedToolCallIds");
  });
});
