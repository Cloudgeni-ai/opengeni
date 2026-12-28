import { describe, expect, mock, test } from "bun:test";
import { createSessionStateActivities } from "../src/activities/session-state";

const fakeDb = {};
const publishedEvents: Array<{ type: string; turnId?: string | null; payload: unknown }> = [];
const controlApplications: Array<{
  workspaceId: string;
  sessionId: string;
  attemptId: string;
}> = [];
const quiescenceReceipts: Array<{
  accountId?: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  temporalWorkflowId: string;
  temporalWorkflowRunId?: string;
  temporalActivityId?: string;
  allowUninterrupted?: boolean;
}> = [];

describe("session-state interrupt settlement", () => {
  test("expires through the durable first-writer transaction and publishes its response event", async () => {
    publishedEvents.length = 0;
    const expireCalls: unknown[] = [];
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        expireSessionHumanInputRequest: mock(async (_db, input) => {
          expireCalls.push(input);
          return {
            action: "conflict" as const,
            request: { status: "expired" },
            workflowWakeRevision: 4,
            events: [
              {
                type: "user.humanInputResponse",
                payload: { requestId: "request-1", response: { outcome: "expired" } },
              },
            ],
          } as any;
        }),
        publishDurableSessionEvents: mock(
          async (_bus, _workspaceId, _sessionId, events: typeof publishedEvents) => {
            publishedEvents.push(...events);
          },
        ),
      },
    );

    expect(
      await activities.expireSessionHumanInput({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        requestId: "request-1",
      }),
    ).toEqual({ action: "expired" });
    expect(expireCalls).toEqual([
      {
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        requestId: "request-1",
      },
    ]);
    expect(publishedEvents).toEqual([
      {
        type: "user.humanInputResponse",
        payload: { requestId: "request-1", response: { outcome: "expired" } },
      },
    ]);
  });

  test("expires an interaction wait through its exact approval and publishes the decision", async () => {
    publishedEvents.length = 0;
    const expireCalls: unknown[] = [];
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        expireSessionInteractionIntervention: mock(async (_db, input) => {
          expireCalls.push(input);
          return {
            action: "expired" as const,
            events: [
              {
                type: "user.approvalDecision",
                payload: { approvalId: "interaction-call-1", decision: "reject" },
              },
            ],
          };
        }),
        publishDurableSessionEvents: mock(
          async (_bus, _workspaceId, _sessionId, events: typeof publishedEvents) => {
            publishedEvents.push(...events);
          },
        ),
      },
    );

    expect(
      await activities.expireSessionInteractionIntervention({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        interventionId: "intervention-1",
      }),
    ).toEqual({ action: "expired" });
    expect(expireCalls).toEqual([
      {
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        interventionId: "intervention-1",
      },
    ]);
    expect(publishedEvents).toEqual([
      {
        type: "user.approvalDecision",
        payload: { approvalId: "interaction-call-1", decision: "reject" },
      },
    ]);
  });

  test("publishes the already-atomic durable pause recovery batch", async () => {
    publishedEvents.length = 0;
    controlApplications.length = 0;
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        settleSessionAttemptInterruptions: mock(
          async (_db, workspaceId: string, sessionId: string, attemptId: string) => {
            controlApplications.push({ workspaceId, sessionId, attemptId });
            return {
              action: "paused" as const,
              attemptId,
              turnId: "turn-1",
              outcome: "interrupted_recoverable" as const,
              events: [
                {
                  id: "event-recovery",
                  workspaceId,
                  sessionId,
                  sequence: 1,
                  type: "turn.recovery.requested",
                  turnId: "turn-1",
                  payload: { reason: "user_pause" },
                  occurredAt: "2026-07-10T00:00:00.000Z",
                  clientEventId: null,
                },
                {
                  id: "event-status",
                  workspaceId,
                  sessionId,
                  sequence: 2,
                  type: "session.status.changed",
                  turnId: "turn-1",
                  payload: { status: "recovering" },
                  occurredAt: "2026-07-10T00:00:00.000Z",
                  clientEventId: null,
                },
              ],
            };
          },
        ),
        publishDurableSessionEvents: mock(
          async (_bus, _workspaceId, _sessionId, events: typeof publishedEvents) => {
            publishedEvents.push(...events);
          },
        ),
        countQueuedTurns: mock(async () => 0),
        recordTurnsQueuedGauge: mock(() => undefined),
      },
    );

    await activities.settleSessionInterruptions({
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
      workflowId: "workflow-1",
      turnId: "turn-1",
    });

    expect(controlApplications).toEqual([
      {
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
      },
    ]);
    expect(publishedEvents.map((event) => event.type)).toEqual([
      "turn.recovery.requested",
      "session.status.changed",
    ]);
    expect(publishedEvents[0]).toMatchObject({
      type: "turn.recovery.requested",
      turnId: "turn-1",
      payload: { reason: "user_pause" },
    });
  });

  test.each([
    ["never confirms", () => new Promise<void>(() => undefined)],
    ["refuses", () => Promise.reject(new Error("broker unavailable"))],
  ])(
    "a broker that %s the live event does not hold back the cancellation",
    async (_case, publish) => {
      const published = mock(publish);
      const warned = mock(() => undefined);
      const activities = createSessionStateActivities(
        async () =>
          ({
            db: fakeDb,
            bus: { publish: async () => undefined },
            settings: {},
            observability: { warn: warned },
            wakeSessionWorkflow: null,
          }) as any,
        {
          settleSessionAttemptInterruptions: mock(async () => ({
            action: "paused",
            events: [{ type: "turn.recovery.requested" }],
          })) as any,
          publishDurableSessionEvents: published,
          countQueuedTurns: mock(async () => 0),
          recordTurnsQueuedGauge: mock(() => undefined),
        },
      );

      const settled = activities.settleSessionInterruptions({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "workflow-1",
        turnId: "turn-1",
      });

      expect(await Promise.race([settled, Bun.sleep(1_000)])).toEqual({ action: "paused" });
      expect(published).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledTimes(_case === "refuses" ? 1 : 0);
    },
  );

  test("persists and publishes an exact activity-owned quiescence proof", async () => {
    quiescenceReceipts.length = 0;
    publishedEvents.length = 0;
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        markSessionAttemptQuiesced: mock(async (_db, input) => {
          quiescenceReceipts.push(input);
          return [
            {
              type: "session.queue.changed",
              payload: { operation: "attempt_quiesced" },
            },
          ] as any;
        }),
        publishDurableSessionEvents: mock(
          async (_bus, _workspaceId, _sessionId, events: typeof publishedEvents) => {
            publishedEvents.push(...events);
          },
        ),
      },
    );

    await activities.persistSessionAttemptQuiescence({
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
      workflowId: "workflow-1",
      workflowRunId: "run-1",
      activityId: "activity-1",
    });

    expect(quiescenceReceipts).toEqual([
      {
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        temporalWorkflowId: "workflow-1",
        temporalWorkflowRunId: "run-1",
        temporalActivityId: "activity-1",
        allowUninterrupted: true,
      },
    ]);
    expect(publishedEvents).toEqual([
      {
        type: "session.queue.changed",
        payload: { operation: "attempt_quiesced" },
      },
    ]);
  });

  test("does not retry an authoritative receipt because NATS fanout failed", async () => {
    quiescenceReceipts.length = 0;
    const fanoutErrors: unknown[] = [];
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {
            error: (_message: string, attributes: unknown) => fanoutErrors.push(attributes),
          },
          wakeSessionWorkflow: null,
        }) as any,
      {
        markSessionAttemptQuiesced: mock(async (_db, input) => {
          quiescenceReceipts.push(input);
          return [];
        }),
        publishDurableSessionEvents: mock(async () => {
          throw new Error("NATS unavailable after receipt commit");
        }),
      },
    );

    await expect(
      activities.persistSessionAttemptQuiescence({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "workflow-1",
        workflowRunId: "run-1",
        activityId: "activity-1",
      }),
    ).resolves.toBeUndefined();
    expect(quiescenceReceipts).toHaveLength(1);
    expect(fanoutErrors).toHaveLength(1);
  });

  test("publishes a writer-set quiescence recovery and returns its exact state", async () => {
    publishedEvents.length = 0;
    const reconcileCalls: unknown[] = [];
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
          inspectSessionAttemptActivity: async () => "settled",
        }) as any,
      {
        getSessionAttemptActivityRef: mock(async () => ({
          workflowId: "session-session-1",
          workflowRunId: "run-1",
          activityId: "activity-1",
          quiesced: false,
        })),
        reconcileSessionAttemptQuiescence: mock(async (_db, input) => {
          reconcileCalls.push(input);
          return {
            action: "quiesced" as const,
            events: [{ type: "session.queue.changed", payload: { operation: "attempt_quiesced" } }],
          } as any;
        }),
        publishDurableSessionEvents: mock(
          async (_bus, _workspaceId, _sessionId, events: typeof publishedEvents) => {
            publishedEvents.push(...events);
          },
        ),
      },
    );

    expect(
      await activities.reconcileSessionAttemptQuiescence({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "session-session-1",
      }),
    ).toEqual({ action: "quiesced" });
    expect(reconcileCalls).toEqual([
      {
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        temporalWorkflowId: "session-session-1",
        temporalWorkflowRunId: "run-1",
        temporalActivityId: "activity-1",
        activitySettled: true,
        workerProcessExitDeadlineMs: 115_000,
      },
    ]);
    expect(publishedEvents).toEqual([
      { type: "session.queue.changed", payload: { operation: "attempt_quiesced" } },
    ]);
  });

  test("settles an already-quiesced paused projection without inspecting Temporal", async () => {
    let inspected = false;
    const reconcileCalls: unknown[] = [];
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
          inspectSessionAttemptActivity: async () => {
            inspected = true;
            return "pending";
          },
        }) as any,
      {
        getSessionAttemptActivityRef: mock(async () => ({
          workflowId: "session-session-1",
          workflowRunId: "run-quiesced",
          activityId: "activity-quiesced",
          quiesced: true,
        })),
        reconcileSessionAttemptQuiescence: mock(async (_db, input) => {
          reconcileCalls.push(input);
          return {
            action: "quiesced" as const,
            events: [
              {
                type: "session.status.changed",
                payload: { status: "idle", reason: "paused_recovery_settled" },
              },
            ],
          } as any;
        }),
      },
    );

    expect(
      await activities.reconcileSessionAttemptQuiescence({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "session-session-1",
      }),
    ).toEqual({ action: "quiesced" });
    expect(inspected).toBe(false);
    expect(reconcileCalls).toEqual([
      {
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        temporalWorkflowId: "session-session-1",
        temporalWorkflowRunId: "run-quiesced",
        temporalActivityId: "activity-quiesced",
        activitySettled: true,
        workerProcessExitDeadlineMs: 115_000,
      },
    ]);
  });

  test("keeps admission closed while the exact Temporal activity lease is live", async () => {
    let reconciled = false;
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
          inspectSessionAttemptActivity: async () => "pending",
        }) as any,
      {
        getSessionAttemptActivityRef: mock(async () => ({
          workflowId: "session-session-1",
          workflowRunId: "run-live",
          activityId: "activity-live",
          quiesced: false,
        })),
        reconcileSessionAttemptQuiescence: mock(async () => {
          reconciled = true;
          return { action: "quiesced", events: [] };
        }),
      },
    );

    expect(
      await activities.reconcileSessionAttemptQuiescence({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "session-session-1",
      }),
    ).toEqual({ action: "pending" });
    expect(reconciled).toBe(false);
  });

  test("reads the decision a settlement already applied for the exact attempt", async () => {
    const reads: unknown[] = [];
    const activities = createSessionStateActivities(
      async () =>
        ({
          db: fakeDb,
          bus: { publish: async () => undefined },
          settings: {},
          observability: {},
          wakeSessionWorkflow: null,
        }) as any,
      {
        appliedSessionAttemptInterruptionDecision: mock(
          async (_db, workspaceId, sessionId, attemptId) => {
            reads.push({ workspaceId, sessionId, attemptId });
            return "paused" as const;
          },
        ),
      },
    );

    expect(
      await activities.readAppliedSessionInterruption({
        accountId: "account-1",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        attemptId: "attempt-1",
        workflowId: "session-session-1",
      }),
    ).toEqual({ applied: "paused" });
    expect(reads).toEqual([
      { workspaceId: "workspace-1", sessionId: "session-1", attemptId: "attempt-1" },
    ]);
  });
});
