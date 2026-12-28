import { describe, expect, mock, test } from "bun:test";
import { CancelledFailure } from "@temporalio/activity";
import { createSessionStateActivities } from "../src/activities/session-state";

describe("failSessionAttempt child-terminal identity", () => {
  test("DB-only overload recovery keeps its exact next count and timer without widening other causes", async () => {
    const recovery = mock(async () => ({ action: "recovering", events: [] }) as any);
    const terminal = mock(async () => ({ action: "settled", events: [] }) as any);
    const activities = createSessionStateActivities(
      async () => ({ db: {}, bus: {}, settings: {}, observability: {} }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-1",
              triggerEventId: "trigger-1",
              executionGeneration: 4,
              metadata: { providerRecoveryCount: 5 },
            }) as any,
        ),
        requestSessionTurnRecovery: recovery as any,
        applySessionTurnSettlement: terminal as any,
        publishDurableSessionEvents: mock(async () => undefined),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
      },
    );
    const input = {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
      postClaimDatabaseRecovery: {
        turnId: "turn-1",
        triggerEventId: "trigger-1",
        executionGeneration: 4,
        code: "db_failure" as const,
        providerFailureCode: "provider_overloaded",
        providerRecoveryCount: 6,
        providerRecoveryContinueDelayMs: 85_000,
      },
    };
    expect(await activities.failSessionAttempt(input)).toEqual({
      action: "recovering",
      continueDelayMs: 85_000,
    });
    expect(recovery.mock.calls[0]?.[2]).toMatchObject({
      reason: "provider_overloaded",
      providerRecoveryCount: 6,
      detail: {
        code: "provider_unavailable",
        providerCondition: "overloaded",
        maxProviderRecoveryCount: 15,
        continueDelayMs: 85_000,
      },
    });
    for (const delta of [
      { providerFailureCode: "provider_unavailable", providerRecoveryContinueDelayMs: undefined },
      { providerRecoveryContinueDelayMs: undefined },
      { providerRecoveryContinueDelayMs: 900_000 },
      { providerRecoveryCount: 7 },
      { executionGeneration: 3 },
      { triggerEventId: "other-trigger" },
    ]) {
      expect(
        await activities.failSessionAttempt({
          ...input,
          postClaimDatabaseRecovery: { ...input.postClaimDatabaseRecovery, ...delta },
        } as any),
      ).toEqual({ action: "stale" });
    }
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(terminal).not.toHaveBeenCalled();
  });
  test("DB-only sandbox capacity wait spends no budget and backs off instead of asking a full fleet at once", async () => {
    const recovery = mock(async () => ({ action: "recovering", events: [] }) as any);
    const terminal = mock(async () => ({ action: "settled", events: [] }) as any);
    const activities = createSessionStateActivities(
      async () => ({ db: {}, bus: {}, settings: {}, observability: {} }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-1",
              triggerEventId: "trigger-1",
              executionGeneration: 4,
              metadata: { providerRecoveryCount: 12 },
            }) as any,
        ),
        requestSessionTurnRecovery: recovery as any,
        applySessionTurnSettlement: terminal as any,
        publishDurableSessionEvents: mock(async () => undefined),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
      },
    );
    const input = {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
      postClaimDatabaseRecovery: {
        turnId: "turn-1",
        triggerEventId: "trigger-1",
        executionGeneration: 4,
        code: "db_failure" as const,
        providerFailureCode: "sandbox_capacity_unavailable",
        providerRecoveryCount: 13,
      },
    };
    const result = (await activities.failSessionAttempt(input)) as {
      action: string;
      continueDelayMs?: number;
    };
    expect(result.action).toBe("recovering");
    expect(result.continueDelayMs).toBeGreaterThanOrEqual(60_000);
    expect(result.continueDelayMs).toBeLessThanOrEqual(65_000);
    const request = recovery.mock.calls[0]?.[2];
    expect(request).toMatchObject({
      reason: "sandbox_capacity_unavailable",
      retryAfterMs: result.continueDelayMs,
      detail: { code: "sandbox_capacity_unavailable" },
    });
    expect(request).not.toHaveProperty("providerRecoveryCount");
    expect(request.detail).not.toHaveProperty("providerRecoveryCount");
    // The wire still carries an exact-attempt count, and a delay this code
    // never sends is refused.
    for (const delta of [
      { providerRecoveryCount: 14 },
      { providerRecoveryContinueDelayMs: 1_000 },
    ]) {
      expect(
        await activities.failSessionAttempt({
          ...input,
          postClaimDatabaseRecovery: { ...input.postClaimDatabaseRecovery, ...delta },
        } as any),
      ).toEqual({ action: "stale" });
    }
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(terminal).not.toHaveBeenCalled();
  });
  test("DB-only internal MCP wait preserves pacing and exact-attempt CAS after many retries", async () => {
    const recovery = mock(async () => ({ action: "recovering", events: [] }) as any);
    const terminal = mock(async () => ({ action: "settled", events: [] }) as any);
    const activities = createSessionStateActivities(
      async () => ({ db: {}, bus: {}, settings: {}, observability: {} }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-1",
              triggerEventId: "trigger-1",
              executionGeneration: 4,
              metadata: { providerRecoveryCount: 120 },
            }) as any,
        ),
        requestSessionTurnRecovery: recovery as any,
        applySessionTurnSettlement: terminal as any,
        publishDurableSessionEvents: mock(async () => undefined),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
      },
    );
    const input = {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
      postClaimDatabaseRecovery: {
        turnId: "turn-1",
        triggerEventId: "trigger-1",
        executionGeneration: 4,
        code: "db_failure" as const,
        providerFailureCode: "first_party_mcp_setup_unavailable",
        providerRecoveryCount: 121,
        providerRecoveryContinueDelayMs: 30_000,
      },
    };
    expect(await activities.failSessionAttempt(input)).toEqual({
      action: "recovering",
      continueDelayMs: 30_000,
    });
    expect(recovery.mock.calls[0]?.[2]).toMatchObject({
      reason: "first_party_mcp_setup_unavailable",
      retryAfterMs: 30_000,
      detail: { code: "first_party_mcp_setup_unavailable" },
    });
    expect(recovery.mock.calls[0]?.[2]).not.toHaveProperty("providerRecoveryCount");
    expect(recovery.mock.calls[0]?.[2].detail).not.toHaveProperty("providerRecoveryCount");
    for (const delta of [
      { providerFailureCode: "provider_unavailable", providerRecoveryContinueDelayMs: undefined },
      { providerRecoveryContinueDelayMs: undefined },
      { providerRecoveryContinueDelayMs: 29_999 },
      { providerRecoveryCount: 122 },
      { executionGeneration: 3 },
      { triggerEventId: "other-trigger" },
    ]) {
      expect(
        await activities.failSessionAttempt({
          ...input,
          postClaimDatabaseRecovery: { ...input.postClaimDatabaseRecovery, ...delta },
        } as any),
      ).toEqual({ action: "stale" });
    }
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(terminal).not.toHaveBeenCalled();
  });
  test.each([true, false])(
    "setup reconciliation re-peeks only after committed completion (%s)",
    async (completed) => {
      const blocked = {
        kind: "admission-blocked" as const,
        reason: "sandbox_setup_outcome_unknown",
        ref: {
          turnId: "turn",
          attemptId: "attempt",
          version: 1,
          reason: "sandbox_command_start_outcome_unknown",
        },
      };
      let reads = 0;
      const peek = mock(async () => (++reads === 1 ? blocked : { kind: "runnable" as const }));
      const reconcile = mock(async () => ({ reconciled: completed, events: [] }));
      const db = {};
      const activities = createSessionStateActivities(
        async () => ({ db, observability: {} }) as any,
        {
          peekSessionWork: peek as any,
          reconcileCompletedSandboxSetup: reconcile,
          countQueuedTurns: mock(async () => 0),
          recordTurnsQueuedGauge: mock(() => undefined),
        },
      );
      expect(
        await activities.peekSessionWork({
          workspaceId: "workspace",
          sessionId: "session",
          observerAccountId: "account",
        }),
      ).toEqual(completed ? { kind: "runnable" } : blocked);
      expect(reconcile).toHaveBeenCalledWith(db, {
        accountId: "account",
        workspaceId: "workspace",
        sessionId: "session",
        turnId: "turn",
        attemptId: "attempt",
      });
      expect(reads).toBe(completed ? 2 : 1);
    },
  );
  test("legacy activity inputs use the workspace account for both owner observations", async () => {
    const owned = {
      kind: "attempt-owned" as const,
      turnId: "turn",
      attemptId: "attempt",
      executionGeneration: 2,
      activityRef: { workflowId: "workflow", workflowRunId: "run", activityId: "activity" },
    };
    const db = {};
    const workspace = mock(async () => ({ accountId: "workspace-account" }) as any);
    const peek = mock(async () => owned);
    const activities = createSessionStateActivities(
      async () =>
        ({
          db,
          inspectSessionAttemptActivity: async () => {
            throw new Error("metadata transport unavailable");
          },
        }) as any,
      { getWorkspace: workspace, peekSessionWork: peek },
    );
    expect(
      await activities.peekSessionWork({
        workspaceId: "workspace",
        sessionId: "session",
        includeAdmissionFence: true,
      }),
    ).toEqual({ ...owned, ownerActivityState: "unknown" });
    expect(workspace).toHaveBeenCalledWith(db, "workspace");
    expect(peek).toHaveBeenCalledTimes(2);
    for (const call of peek.mock.calls) {
      expect(call).toEqual([db, "workspace", "session", true, "workspace-account"]);
    }
  });

  test("explicit observer scope is never replaced by a workspace lookup", async () => {
    const workspace = mock(async () => ({ accountId: "different-account" }) as any);
    const peek = mock(async () => ({ kind: "unavailable" as const }));
    const db = {};
    const activities = createSessionStateActivities(async () => ({ db }) as any, {
      getWorkspace: workspace,
      peekSessionWork: peek,
    });
    expect(
      await activities.peekSessionWork({
        workspaceId: "workspace",
        sessionId: "session",
        observerAccountId: "explicit-account",
      }),
    ).toEqual({ kind: "unavailable" });
    expect(workspace).not.toHaveBeenCalled();
    expect(peek).toHaveBeenCalledWith(db, "workspace", "session", undefined, "explicit-account");
  });

  test("legacy missing workspace is unavailable without owner inspection or queue telemetry", async () => {
    const inspect = mock(async () => "settled" as const);
    const count = mock(async () => 0);
    const peek = mock(async () => ({ kind: "idle" as const }));
    const activities = createSessionStateActivities(
      async () => ({ db: {}, inspectSessionAttemptActivity: inspect }) as any,
      { getWorkspace: mock(async () => null), peekSessionWork: peek, countQueuedTurns: count },
    );
    expect(
      await activities.peekSessionWork({ workspaceId: "workspace", sessionId: "session" }),
    ).toEqual({ kind: "unavailable" });
    expect(peek).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  test("legacy workspace lookup failures still retry", async () => {
    const error = new Error("database unavailable");
    const peek = mock(async () => ({ kind: "idle" as const }));
    const activities = createSessionStateActivities(async () => ({ db: {} }) as any, {
      getWorkspace: mock(async () => {
        throw error;
      }),
      peekSessionWork: peek,
    });
    await expect(
      activities.peekSessionWork({ workspaceId: "workspace", sessionId: "session" }),
    ).rejects.toBe(error);
    expect(peek).not.toHaveBeenCalled();
  });

  test("optional inspection never suppresses activity cancellation", async () => {
    const cancelled = new CancelledFailure("cancelled by control");
    const peek = mock(async () => ({
      kind: "attempt-owned" as const,
      turnId: "t",
      attemptId: "a",
      executionGeneration: 1,
      activityRef: { workflowId: "w", workflowRunId: "r", activityId: "activity", quiesced: false },
    }));
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          inspectSessionAttemptActivity: async () => {
            throw cancelled;
          },
        }) as any,
      { peekSessionWork: peek },
    );
    await expect(
      activities.peekSessionWork({ workspaceId: "w", sessionId: "s", observerAccountId: "a" }),
    ).rejects.toBe(cancelled);
    expect(peek).toHaveBeenCalledTimes(1);
  });

  test("an unavailable inspector returns unknown or fresh Pause, while DB failures still escape", async () => {
    const owned = {
      kind: "attempt-owned" as const,
      turnId: "t",
      attemptId: "a",
      executionGeneration: 2,
      activityRef: { workflowId: "w", workflowRunId: "r", activityId: "activity", quiesced: false },
    };
    for (const outcome of ["owned", "paused", "db_failure"] as const) {
      let reads = 0;
      const dbFailure = new Error("database unavailable");
      const peek = mock(async () => {
        reads += 1;
        if (reads === 1 || outcome === "owned") return owned;
        if (outcome === "db_failure") throw dbFailure;
        return { kind: "idle" as const };
      });
      const activities = createSessionStateActivities(
        async () =>
          ({
            db: {},
            observability: {},
            inspectSessionAttemptActivity: async () => {
              throw new Error("metadata transport unavailable");
            },
          }) as any,
        { peekSessionWork: peek },
      );
      const result = activities.peekSessionWork({
        workspaceId: "ws",
        sessionId: "s",
        observerAccountId: "account",
      });
      if (outcome === "db_failure") await expect(result).rejects.toBe(dbFailure);
      else
        expect(await result).toEqual(
          outcome === "owned" ? { ...owned, ownerActivityState: "unknown" } : { kind: "idle" },
        );
      expect(reads).toBe(2);
    }
  });

  test("safe observation inspects only the exact owner and discards an obsolete inspection", async () => {
    const owned = {
      kind: "attempt-owned" as const,
      turnId: "t",
      attemptId: "a",
      executionGeneration: 2,
      activityRef: { workflowId: "w", workflowRunId: "r", activityId: "activity", quiesced: false },
    };
    for (const state of ["pending", "settled"] as const) {
      const inspect = mock(async () => state);
      let fresh = owned;
      const peek = mock(async () => fresh);
      const activities = createSessionStateActivities(
        async () => ({ db: {}, observability: {}, inspectSessionAttemptActivity: inspect }) as any,
        { peekSessionWork: peek as any },
      );
      const input = { workspaceId: "ws", sessionId: "s", observerAccountId: "account" };
      expect(await activities.peekSessionWork(input)).toEqual({
        ...owned,
        ownerActivityState: state,
      });
      expect(inspect).toHaveBeenCalledWith(owned.activityRef);
      inspect.mockImplementation(async () => {
        fresh = { ...owned, attemptId: "successor", executionGeneration: 3 };
        return state;
      });
      expect(await activities.peekSessionWork(input)).toEqual(fresh);
    }
  });

  test("unavailable observer does not inspect an owner or refresh unscoped queue telemetry", async () => {
    const inspect = mock(async () => "settled" as const);
    const count = mock(async () => 0);
    const activities = createSessionStateActivities(
      async () => ({ db: {}, observability: {}, inspectSessionAttemptActivity: inspect }) as any,
      {
        peekSessionWork: mock(async () => ({ kind: "unavailable" as const })),
        countQueuedTurns: count,
      },
    );
    expect(
      await activities.peekSessionWork({
        workspaceId: "w",
        sessionId: "s",
        observerAccountId: "a",
      }),
    ).toEqual({ kind: "unavailable" });
    expect(inspect).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  test.each([
    ["parks", null, "blocked"],
    ["hands a waiting Steer", { events: [] }, "stale"],
  ])(
    "%s an exact rejected admission without retry wakes or terminal settlement, and tells its parent",
    async (_, handedOver, action) => {
      const block = mock(async () => ({
        action: "blocked" as const,
        events: [],
        parentNoticeKey: "notice",
      }));
      const deliver = mock(async () => undefined);
      const handOver = mock(async () => handedOver as any);
      const wake = mock(async () => undefined);
      const terminal = mock(async () => ({ action: "failed" as const, events: [], turnId: null }));
      const activities = createSessionStateActivities(
        async () => ({ db: {}, bus: {}, settings: {}, observability: {} }) as any,
        {
          requireSession: mock(async () => ({ status: "queued" }) as any),
          getSessionTurnForAttempt: mock(async () => null),
          getSessionAttemptActivityRef: mock(async () => null),
          blockSessionWorkBeforeAttemptClaim: block,
          deliverChildLifecycleOutboxToParent: deliver,
          enqueueSessionWorkflowWake: wake as any,
          failSessionWorkBeforeAttemptClaim: terminal,
          handOverCurrentWaitToSteer: handOver,
          publishDurableSessionEvents: mock(async () => undefined),
        },
      );
      const fence = { lastSequence: 10, controlVersion: 2 };
      expect(
        await activities.failSessionAttempt({
          accountId: "a",
          workspaceId: "w",
          sessionId: "s",
          attemptId: "attempt",
          admissionFence: fence,
          preClaimFailure: {
            disposition: "blocked",
            code: "db_failure",
            sqlState: "42501",
            reason: "database_claim_rejected",
            retryPolicy: "explicit_recheck",
            turnIds: ["turn-refused"],
          },
        }),
      ).toEqual({ action });
      expect(block.mock.calls[0]?.[2]).toMatchObject({
        fence,
        attemptId: "attempt",
        sqlState: "42501",
        turnIds: ["turn-refused"],
      });
      // The chat that started this one hears it at once.
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver.mock.calls[0]?.slice(1)).toEqual(["w", "s", "notice"]);
      // A Steer that waits for the refused turn takes over, if there is one.
      expect(handOver).toHaveBeenCalledTimes(1);
      expect(wake).not.toHaveBeenCalled();
      expect(terminal).not.toHaveBeenCalled();
    },
  );
  test("reports existing failed and cancelled session truth as terminal", async () => {
    for (const status of ["failed", "cancelled"] as const) {
      const getTurn = mock(async () => null);
      const activities = createSessionStateActivities(
        async () =>
          ({
            db: {},
            bus: { publish: async () => undefined },
            settings: {},
            observability: {},
            wakeSessionWorkflow: null,
          }) as any,
        {
          requireSession: mock(async () => ({ status }) as any),
          getSessionTurnForAttempt: getTurn as any,
        },
      );

      expect(
        await activities.failSessionAttempt({
          accountId: "account-1",
          workspaceId: "workspace-1",
          sessionId: "session-1",
          attemptId: "attempt-1",
        }),
      ).toEqual({ action: "terminal" });
      expect(getTurn).not.toHaveBeenCalled();
    }
  });

  test("reuses the failed turn identity already persisted by settlement", async () => {
    const parentWakeCalls: unknown[][] = [];
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () => ({ id: "turn-1", triggerEventId: "trigger-1" }) as any,
        ),
        getSessionEvent: mock(async () => ({ payload: { type: "turn.trigger" } }) as any),
        applySessionTurnSettlement: mock(async () => ({
          action: "settled" as const,
          events: [{ id: "failed-1", type: "turn.failed" }],
          recordingMutationApplied: false,
        })),
        publishDurableSessionEvents: mock(async () => undefined),
        deliverFailedChildTurnToParent: mock(async (...args: unknown[]) => {
          parentWakeCalls.push(args);
        }),
      },
    );

    const result = await activities.failSessionAttempt({
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "child-1",
      attemptId: "attempt-1",
      workflowId: "session-child-1",
      retryDelayMs: 1_000,
      error: "activity transport failed",
    });

    expect(result).toEqual({ action: "failed" });
    expect(parentWakeCalls).toHaveLength(1);
    expect(parentWakeCalls[0]).toEqual(
      expect.arrayContaining(["workspace-1", "child-1", "turn-1"]),
    );
  });

  test("preserves provider recovery authority after an operational database failure", async () => {
    const published: unknown[] = [];
    const recoveryCalls: unknown[] = [];
    const terminalSettlement = mock(async () => ({ action: "settled" as const, events: [] }));
    const parentWake = mock(async () => undefined);
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-1",
              triggerEventId: "trigger-1",
              executionGeneration: 4,
              metadata: { providerRecoveryCount: 1 },
            }) as any,
        ),
        requestSessionTurnRecovery: mock(async (...args: unknown[]) => {
          recoveryCalls.push(args[2]);
          return {
            action: "recovering" as const,
            events: [{ id: "recovery-1", type: "turn.recovery.requested" }],
          } as any;
        }),
        applySessionTurnSettlement: terminalSettlement as any,
        publishDurableSessionEvents: mock(
          async (_bus, _workspaceId, _sessionId, events: unknown[]) => {
            published.push(...events);
          },
        ),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
        deliverFailedChildTurnToParent: parentWake as any,
      },
    );

    expect(
      await activities.failSessionAttempt({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "session-session-1",
        postClaimDatabaseRecovery: {
          turnId: "turn-1",
          triggerEventId: "trigger-1",
          executionGeneration: 4,
          code: "db_failure",
          providerFailureCode: "mcp_transport_unavailable",
          providerRecoveryCount: 2,
        },
      }),
    ).toEqual({ action: "recovering" });
    expect(recoveryCalls).toEqual([
      {
        sessionId: "session-1",
        turnId: "turn-1",
        triggerEventId: "trigger-1",
        attemptId: "attempt-1",
        reason: "mcp_transport_unavailable",
        providerRecoveryCount: 2,
        detail: {
          code: "mcp_transport_unavailable",
          retryable: true,
          databaseFailureCode: "db_failure",
          providerRecoveryCount: 2,
          recoverySource: "workflow_activity_failure",
        },
        fromStatuses: ["running"],
      },
    ]);
    expect(published).toEqual([{ id: "recovery-1", type: "turn.recovery.requested" }]);
    expect(terminalSettlement).not.toHaveBeenCalled();
    expect(parentWake).not.toHaveBeenCalled();

    recoveryCalls.length = 0;
    expect(
      await activities.failSessionAttempt({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "session-session-1",
        postClaimDatabaseRecovery: {
          turnId: "turn-1",
          triggerEventId: "trigger-1",
          executionGeneration: 4,
          code: "db_failure",
          providerFailureCode: "mcp_transport_unavailable",
          providerRecoveryCount: 1,
        },
      }),
    ).toEqual({ action: "stale" });
    expect(recoveryCalls).toHaveLength(0);

    for (const malformedAuthority of [
      { providerFailureCode: "mcp_transport_unavailable" },
      { providerRecoveryCount: 2 },
      { providerFailureCode: "unsafe provider code", providerRecoveryCount: 2 },
    ]) {
      expect(
        await activities.failSessionAttempt({
          accountId: "account-1",
          workspaceId: "workspace-1",
          sessionId: "session-1",
          attemptId: "attempt-1",
          workflowId: "session-session-1",
          postClaimDatabaseRecovery: {
            turnId: "turn-1",
            triggerEventId: "trigger-1",
            executionGeneration: 4,
            code: "db_failure",
            ...malformedAuthority,
          },
        } as any),
      ).toEqual({ action: "stale" });
    }
    expect(recoveryCalls).toHaveLength(0);
  });

  test("DB-only recovery preserves incomplete setup without authorizing a retry or terminal failure", async () => {
    const recovery = mock(async () => ({ action: "recovering", events: [] }) as any);
    const terminal = mock(async () => ({ action: "settled", events: [] }) as any);
    const activities = createSessionStateActivities(
      async () =>
        ({ db: {}, bus: {}, settings: {}, observability: {}, wakeSessionWorkflow: null }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-1",
              triggerEventId: "trigger-1",
              executionGeneration: 4,
              metadata: { providerRecoveryCount: 5 },
            }) as any,
        ),
        requestSessionTurnRecovery: recovery as any,
        applySessionTurnSettlement: terminal as any,
        publishDurableSessionEvents: mock(async () => undefined),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
      },
    );
    expect(
      await activities.failSessionAttempt({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        postClaimDatabaseRecovery: {
          turnId: "turn-1",
          triggerEventId: "trigger-1",
          executionGeneration: 4,
          code: "db_failure",
          sandboxSetupOutcomeUnknown: true,
        },
      }),
    ).toEqual({ action: "recovering" });
    expect(recovery.mock.calls[0]?.[2]).toMatchObject({
      reason: "sandbox_command_start_outcome_unknown",
      sandboxSetupOutcomeUnknown: true,
      detail: { retryable: false, setupOutcome: "unknown", replay: "blocked" },
    });
    expect(recovery.mock.calls[0]?.[2]).not.toHaveProperty("providerRecoveryCount");
    expect(terminal).not.toHaveBeenCalled();
  });

  test.each([
    [0, {}, false],
    [4, {}, false],
    [5, {}, true],
    [6, {}, false],
    [5, { triggerEventId: "other-trigger" }, false],
    [5, { executionGeneration: 8 }, false],
    [5, { sandboxSetupOutcomeUnknown: true }, false],
    [5, { providerRecoveryCount: 6, providerFailureCode: "provider_unavailable" }, false],
  ] as const)(
    "DB-only setup exhaustion preserves only the exact exhausted budget %s with authority %j",
    async (count, authority, parks) => {
      const recovery = mock(async () => ({ action: "recovering", events: [] }) as any);
      const terminal = mock(async () => ({ action: "settled", events: [] }) as any);
      const activities = createSessionStateActivities(
        async () =>
          ({ db: {}, bus: {}, settings: {}, observability: {}, wakeSessionWorkflow: null }) as any,
        {
          requireSession: mock(async () => ({ status: "running" }) as any),
          getSessionTurnForAttempt: mock(
            async () =>
              ({
                id: "turn-1",
                triggerEventId: "trigger-1",
                executionGeneration: 4,
                metadata: { providerRecoveryCount: count },
              }) as any,
          ),
          requestSessionTurnRecovery: recovery as any,
          applySessionTurnSettlement: terminal as any,
          publishDurableSessionEvents: mock(async () => undefined),
          countQueuedTurns: mock(async () => 0),
          recordTurnsQueuedGauge: mock(() => undefined),
        },
      );
      const input = {
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        postClaimDatabaseRecovery: {
          turnId: "turn-1",
          triggerEventId: "trigger-1",
          executionGeneration: 4,
          code: "db_failure",
          sandboxSetupRecoveryExhausted: true,
          ...authority,
        },
      } as const;
      expect(await activities.failSessionAttempt(input)).toEqual({
        action: parks ? "recovering" : "stale",
      });
      if (parks) {
        expect(recovery.mock.calls[0]?.[2]).toMatchObject({
          reason: "sandbox_command_start_recovery_exhausted",
          sandboxSetupRecoveryExhausted: true,
          detail: {
            retryable: false,
            setupOutcome: "not_started",
            replay: "blocked",
            providerRecoveryCount: 5,
          },
        });
        expect(recovery.mock.calls[0]?.[2]).not.toHaveProperty("providerRecoveryCount");
        expect(recovery.mock.calls[0]?.[2]).not.toHaveProperty("sandboxSetupOutcomeUnknown");
      } else {
        expect(recovery).not.toHaveBeenCalled();
      }
      expect(terminal).not.toHaveBeenCalled();
    },
  );

  test("recovers an ambiguously committed claim from retryable pre-claim truth", async () => {
    const recoveryCalls: unknown[] = [];
    const terminalSettlement = mock(async () => ({ action: "settled" as const, events: [] }));
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-claim-commit",
              triggerEventId: "trigger-claim-commit",
              executionGeneration: 1,
            }) as any,
        ),
        requestSessionTurnRecovery: mock(async (...args: unknown[]) => {
          recoveryCalls.push(args[2]);
          return { action: "recovering" as const, events: [] } as any;
        }),
        applySessionTurnSettlement: terminalSettlement as any,
        publishDurableSessionEvents: mock(async () => undefined),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
      },
    );

    expect(
      await activities.failSessionAttempt({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-claim-commit",
        workflowId: "session-session-1",
        preClaimFailureDisposition: "retryable",
        preClaimFailure: { disposition: "retryable", code: "db_deadlock" },
      }),
    ).toEqual({ action: "recovering" });
    expect(recoveryCalls).toEqual([
      expect.objectContaining({
        sessionId: "session-1",
        turnId: "turn-claim-commit",
        triggerEventId: "trigger-claim-commit",
        attemptId: "attempt-claim-commit",
        reason: "claimed_attempt_database_failure",
        detail: expect.objectContaining({ code: "db_deadlock", retryable: true }),
      }),
    ]);
    expect(terminalSettlement).not.toHaveBeenCalled();
  });

  test("recovers an ambiguously committed v3 claim from disposition-only retryable truth", async () => {
    const recoveryCalls: unknown[] = [];
    const terminalSettlement = mock(async () => ({ action: "settled" as const, events: [] }));
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-v3-claim-commit",
              triggerEventId: "trigger-v3-claim-commit",
              executionGeneration: 1,
            }) as any,
        ),
        requestSessionTurnRecovery: mock(async (...args: unknown[]) => {
          recoveryCalls.push(args[2]);
          return { action: "recovering" as const, events: [] } as any;
        }),
        applySessionTurnSettlement: terminalSettlement as any,
        publishDurableSessionEvents: mock(async () => undefined),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
      },
    );

    expect(
      await activities.failSessionAttempt({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-v3-claim-commit",
        workflowId: "session-session-1",
        preClaimFailureDisposition: "retryable",
      }),
    ).toEqual({ action: "recovering" });
    expect(recoveryCalls).toEqual([
      expect.objectContaining({
        sessionId: "session-1",
        turnId: "turn-v3-claim-commit",
        triggerEventId: "trigger-v3-claim-commit",
        attemptId: "attempt-v3-claim-commit",
        reason: "claimed_attempt_database_failure",
        detail: expect.objectContaining({
          code: "legacy_retryable_preclaim_database_failure",
          retryable: true,
        }),
      }),
    ]);
    expect(terminalSettlement).not.toHaveBeenCalled();
  });

  test("durably re-wakes a recovering turn when the activity failed before claim", async () => {
    const wakeCalls: unknown[][] = [];
    const settle = mock(async () => ({ action: "settled" as const, events: [] }));
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(
          async () => ({ status: "recovering", temporalWorkflowId: "session-child-1" }) as any,
        ),
        getSessionTurnForAttempt: mock(async () => null),
        getSessionAttemptActivityRef: mock(async () => null),
        applySessionTurnSettlement: settle as any,
        enqueueSessionWorkflowWake: mock(async (...args: unknown[]) => {
          wakeCalls.push(args);
          return 7;
        }) as any,
      },
    );

    const before = Date.now();
    const result = await activities.failSessionAttempt({
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "child-1",
      attemptId: "attempt-never-created",
      workflowId: "session-child-1",
      retryDelayMs: 4_000,
      preClaimFailureDisposition: "retryable",
      preClaimFailure: { disposition: "retryable", code: "db_failure" },
      error: "Database deadlock while persisting session.turn.attempt_claimed",
    });

    expect(result).toEqual({ action: "unclaimed" });
    expect(settle).not.toHaveBeenCalled();
    expect(wakeCalls).toHaveLength(1);
    const wakeCall = wakeCalls[0];
    if (!wakeCall) throw new Error("Expected one durable workflow wake");
    expect(wakeCall[1]).toMatchObject({
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "child-1",
      temporalWorkflowId: "session-child-1",
      reason: "turn_activity_failed_before_attempt_claim",
    });
    const notBefore = (wakeCall[1] as { notBefore: Date }).notBefore;
    expect(notBefore.getTime()).toBeGreaterThanOrEqual(before + 4_000);
  });

  test("terminally settles an explicitly permanent pre-claim failure", async () => {
    const enqueue = mock(async () => 1);
    const publishCalls: unknown[][] = [];
    const parentWakeCalls: unknown[][] = [];
    const terminalSettlement = mock(async () => ({
      action: "failed" as const,
      turnId: "turn-1",
      events: [
        { id: "failed-1", type: "turn.failed" },
        { id: "status-1", type: "session.status.changed" },
      ],
    }));
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(
          async () => ({ status: "queued", temporalWorkflowId: "session-child-1" }) as any,
        ),
        getSessionTurnForAttempt: mock(async () => null),
        getSessionAttemptActivityRef: mock(async () => null),
        failSessionWorkBeforeAttemptClaim: terminalSettlement as any,
        enqueueSessionWorkflowWake: enqueue as any,
        publishDurableSessionEvents: mock(async (...args: unknown[]) => {
          publishCalls.push(args);
        }),
        deliverFailedChildTurnToParent: mock(async (...args: unknown[]) => {
          parentWakeCalls.push(args);
        }),
      },
    );

    const result = await activities.failSessionAttempt({
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "child-1",
      attemptId: "attempt-never-created",
      workflowId: "session-child-1",
      preClaimFailureDisposition: "permanent",
      preClaimFailure: { disposition: "permanent", code: "claim_invariant" },
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
    });

    expect(result).toEqual({ action: "failed" });
    expect(terminalSettlement).toHaveBeenCalledTimes(1);
    expect(terminalSettlement).toHaveBeenCalledWith(
      expect.anything(),
      "workspace-1",
      expect.objectContaining({
        error: "Agent turn admission failed before attempt claim.",
        admissionFailure: { disposition: "permanent", code: "claim_invariant" },
      }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(publishCalls).toHaveLength(1);
    expect(parentWakeCalls).toHaveLength(1);
  });

  for (const status of ["queued", "failed"]) {
    test(`drops a named refused update of a ${status} chat, logs and counts it, and goes on`, async () => {
      const refusedUpdate = { id: "update-1", kind: "child_terminal_result" };
      const settle = mock(async () => ({
        action: "refused" as const,
        turnId: null,
        events: [{ id: "event-1", type: "system.update.cancelled" }],
      }));
      const warn = mock((_message: string, _attributes: unknown) => undefined);
      const incrementCounter = mock((_counter: unknown) => undefined);
      const notifyParent = mock(async () => undefined);
      const publish = mock(async () => undefined);
      const activities = createSessionStateActivities(
        async () =>
          ({
            db: {},
            bus: { publish: async () => undefined },
            settings: {},
            observability: { warn, incrementCounter },
            wakeSessionWorkflow: null,
          }) as any,
        {
          requireSession: mock(
            async () => ({ status, temporalWorkflowId: "session-child-1" }) as any,
          ),
          getSessionTurnForAttempt: mock(async () => null),
          getSessionAttemptActivityRef: mock(async () => null),
          failSessionWorkBeforeAttemptClaim: settle as any,
          publishDurableSessionEvents: publish,
          deliverFailedChildTurnToParent: notifyParent,
        },
      );
      const input = {
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "child-1",
        attemptId: "attempt-never-created",
        workflowId: "session-child-1",
        preClaimFailureDisposition: "permanent" as const,
        preClaimFailure: {
          disposition: "permanent" as const,
          code: "claim_invariant" as const,
          errorClass: "TypeError",
          refusedUpdate,
        },
        trigger: { kind: "next" } as const,
        error: "Agent turn admission failed before attempt claim.",
      };
      expect(await activities.failSessionAttempt(input)).toEqual({ action: "stale" });
      expect(settle).toHaveBeenCalledWith(
        expect.anything(),
        "workspace-1",
        expect.objectContaining({ refusedUpdate }),
      );
      const dropped = () =>
        warn.mock.calls.filter(([message]) => message.startsWith("Dropped a pending update"));
      expect(dropped()).toHaveLength(1);
      expect(dropped()[0]![1]).toEqual({
        sessionId: "child-1",
        workspaceId: "workspace-1",
        updateId: "update-1",
        updateKind: "child_terminal_result",
        errorClass: "TypeError",
      });
      expect(incrementCounter.mock.calls).toEqual([
        [
          expect.objectContaining({
            name: "opengeni_worker_refused_system_updates_total",
            labels: { kind: "child_terminal_result", error_class: "TypeError" },
          }),
        ],
      ]);
      expect(publish).toHaveBeenCalledTimes(1);
      // The chat has not failed, so no failure is reported to its parent here.
      expect(notifyParent).not.toHaveBeenCalled();

      // The retry finds nothing left to drop: no second line or count.
      settle.mockImplementation(
        async () => ({ action: "stale" as const, turnId: null, events: [] }) as any,
      );
      expect(await activities.failSessionAttempt(input)).toEqual({ action: "stale" });
      expect(dropped()).toHaveLength(1);
      expect(incrementCounter).toHaveBeenCalledTimes(1);
    });
  }

  test("retries contract skew and records a permanent failure's error class", async () => {
    const enqueue = mock(async () => 1);
    const terminalSettlement = mock(async () => ({
      action: "failed" as const,
      turnId: null,
      events: [{ id: "status-1", type: "session.status.changed" }],
    }));
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(
          async () => ({ status: "queued", temporalWorkflowId: "session-child-1" }) as any,
        ),
        getSessionTurnForAttempt: mock(async () => null),
        getSessionAttemptActivityRef: mock(async () => null),
        failSessionWorkBeforeAttemptClaim: terminalSettlement as any,
        enqueueSessionWorkflowWake: enqueue as any,
        publishDurableSessionEvents: mock(async () => undefined),
        deliverFailedChildTurnToParent: mock(async () => undefined),
      },
    );
    const base = {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "child-1",
      attemptId: "attempt-never-created",
      workflowId: "session-child-1",
      retryDelayMs: 2_000,
      trigger: { kind: "next" } as const,
      error: "Activity task failed",
    };

    // An older worker could not read a newer release's data: no failure, no
    // owner notice; the work waits for a worker that can read it.
    expect(
      await activities.failSessionAttempt({
        ...base,
        preClaimFailureDisposition: "retryable",
        preClaimFailure: {
          disposition: "retryable",
          code: "contract_skew",
          errorClass: "ZodError",
        },
      }),
    ).toEqual({ action: "unclaimed" });
    expect(terminalSettlement).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "turn_activity_failed_before_attempt_claim" }),
    );

    // Still unreadable after the rollout window: permanent, with its cause.
    expect(
      await activities.failSessionAttempt({
        ...base,
        preClaimFailureDisposition: "permanent",
        preClaimFailure: {
          disposition: "permanent",
          code: "contract_skew",
          errorClass: "ZodError",
        },
      }),
    ).toEqual({ action: "failed" });
    expect(terminalSettlement).toHaveBeenCalledWith(
      expect.anything(),
      "workspace-1",
      expect.objectContaining({
        admissionFailure: {
          disposition: "permanent",
          code: "contract_skew",
          errorClass: "ZodError",
        },
      }),
    );
  });

  test("does not manufacture a wake when the exact attempt already settled", async () => {
    const enqueue = mock(async () => 1);
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: {},
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        requireSession: mock(async () => ({ status: "recovering" }) as any),
        getSessionTurnForAttempt: mock(async () => null),
        getSessionAttemptActivityRef: mock(
          async () =>
            ({
              workflowId: "session-child-1",
              workflowRunId: "run-1",
              activityId: "activity-1",
              quiesced: true,
            }) as any,
        ),
        enqueueSessionWorkflowWake: enqueue as any,
      },
    );

    const result = await activities.failSessionAttempt({
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "child-1",
      attemptId: "attempt-1",
      workflowId: "session-child-1",
      retryDelayMs: 1_000,
    });

    expect(result).toEqual({ action: "stale" });
    expect(enqueue).not.toHaveBeenCalled();
  });
});
