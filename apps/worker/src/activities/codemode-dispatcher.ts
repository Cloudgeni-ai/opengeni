import { randomUUID } from "node:crypto";
import {
  bindMcpTelemetry,
  measureMcpPhase,
  withMcpCallIdentity,
  recordToolApproval,
} from "@opengeni/observability";
import {
  AttemptToolApprovalRequiredError,
  AttemptToolCatalogStaleError,
  AttemptToolInputValidationError,
  AttemptToolNotFoundError,
  codemodeDispatchSubject,
  decodeCodemodeDispatchRequest,
  encodeCodemodeDispatchAck,
  type AttemptToolCatalogEntry,
  type AttemptToolEnvironment,
} from "@opengeni/codemode";
import {
  CODEMODE_CLAIM_LEASE_MS,
  CODEMODE_CLAIM_HEARTBEAT_MS,
  CODEMODE_MAX_CONCURRENT_CALLS_PER_ATTEMPT,
  CodemodeOperation,
  isSecretReferenceError,
  type AttemptToolResult,
  type SessionEvent,
  type ToolDisplayMetadata,
  type ToolFamily,
  UNATTENDED_APPROVAL_REFUSAL_TEXT,
} from "@opengeni/contracts";
import {
  cancelQueuedCodemodeOperationsForAttempt,
  waitForCodemodeApproval,
  bindCodemodePreparation,
  listTurnCodemodeApprovals,
  adoptCodemodeApprovalWithOutput,
  readTurnCodemodeOperation,
  claimCodemodeOperation,
  failCodemodeOperation,
  getSessionEventByClientEventId,
  getSessionToolCallCreatedEventByOperationId,
  markCodemodeOperationExecutionStarted,
  renewCodemodeOperationClaim,
  codemodeSettlementOutput,
  isDatabaseConnectionLoss,
  isRetryableDatabaseTransportFailure,
  settleCodemodeOperationWithOutput,
  type Database,
} from "@opengeni/db";
import {
  appendAndPublishTurnEventsFenced,
  publishDurableSessionEvents,
  type EventBus,
} from "@opengeni/events";
import { isMcpAccountParameterChoiceError } from "@opengeni/runtime";
import { OpenGeniApiError } from "@opengeni/sdk";

export type CodemodeDispatcherScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

export type CodemodeDispatcherTimings = {
  claimLeaseMs?: number;
  claimHeartbeatMs?: number;
};

const RESUMABLE_STATES: readonly CodemodeOperation["state"][] = [
  "waiting_for_approval",
  "queued",
  "running",
];

/**
 * Owns the only Codemode execution edge for one exact attempt. NATS carries a
 * wake-up only; the durable row is claimed before any side effect and the call
 * is executed by the same AttemptToolEnvironment already bound to model MCP.
 */
export class CodemodeAttemptDispatcher {
  private readonly stopController = new AbortController();
  private readonly inFlight = new Map<string, Promise<void>>();
  private pendingClaims = 0;
  private unsubscribe: (() => void) | null = null;
  private closing = false;
  private readonly claimLeaseMs: number;
  private readonly claimHeartbeatMs: number;

  constructor(
    private readonly db: Database,
    private readonly bus: EventBus,
    private readonly environment: AttemptToolEnvironment,
    private readonly scope: CodemodeDispatcherScope,
    private readonly turnSignal?: AbortSignal,
    private readonly maxConcurrentCalls = CODEMODE_MAX_CONCURRENT_CALLS_PER_ATTEMPT,
    timings: CodemodeDispatcherTimings = {},
    private readonly toolDisplayMetadata?: (modelName: string) => ToolDisplayMetadata | undefined,
    /** Content-free analytics family for a catalog entry; event enrichment only. */
    private readonly toolFamily?: (entry: AttemptToolCatalogEntry) => ToolFamily | null,
    private readonly approvalWait?: { beginWait(): (accepted: boolean) => void },
    /**
     * No person answers during this session: a call that needs approval is
     * refused at once (prepared like a non-waiting client, so no approval
     * request is opened) instead of durably waiting for a decision.
     */
    private readonly unattended = false,
    /**
     * The stored event's copy of a settled call with saved secret values
     * redacted (docs/secrets.md, "Secret values in tool output"); the
     * program itself reads the real result.
     */
    private readonly redactEventOutput?: (
      output: AttemptToolResult,
      operation: CodemodeOperation,
    ) => Promise<AttemptToolResult>,
  ) {
    if (
      environment.catalog.accountId !== scope.accountId ||
      environment.catalog.workspaceId !== scope.workspaceId ||
      environment.catalog.sessionId !== scope.sessionId ||
      environment.catalog.turnId !== scope.turnId ||
      environment.catalog.attemptId !== scope.attemptId ||
      environment.catalog.executionGeneration !== scope.executionGeneration
    ) {
      throw new Error("Codemode dispatcher scope does not match its tool environment");
    }
    if (!Number.isSafeInteger(maxConcurrentCalls) || maxConcurrentCalls < 1) {
      throw new Error("Codemode dispatcher concurrency must be a positive safe integer");
    }
    this.claimLeaseMs = timings.claimLeaseMs ?? CODEMODE_CLAIM_LEASE_MS;
    this.claimHeartbeatMs = timings.claimHeartbeatMs ?? CODEMODE_CLAIM_HEARTBEAT_MS;
    if (
      !Number.isSafeInteger(this.claimLeaseMs) ||
      this.claimLeaseMs < 1_000 ||
      this.claimLeaseMs > 10 * 60_000
    ) {
      throw new Error("Codemode dispatcher claim lease must be between 1 second and 10 minutes");
    }
    if (
      !Number.isSafeInteger(this.claimHeartbeatMs) ||
      this.claimHeartbeatMs < 1 ||
      this.claimHeartbeatMs >= this.claimLeaseMs
    ) {
      throw new Error("Codemode dispatcher heartbeat must be positive and shorter than its lease");
    }
  }

  start(): void {
    if (this.unsubscribe || this.closing)
      throw new Error("Codemode dispatcher cannot be restarted");
    this.unsubscribe = this.bus.subscribeRequests(
      codemodeDispatchSubject(this.scope.workspaceId, this.scope.attemptId),
      bindMcpTelemetry(async (payload) => {
        const request = decodeCodemodeDispatchRequest(payload);
        if (request.catalogDigest !== this.environment.catalog.digest || this.closing) {
          return encodeCodemodeDispatchAck({
            version: 1,
            operationId: request.operationId,
            status: "rejected",
          });
        }
        if (
          !this.inFlight.has(request.operationId) &&
          this.inFlight.size + this.pendingClaims >= this.maxConcurrentCalls
        ) {
          return encodeCodemodeDispatchAck({
            version: 1,
            operationId: request.operationId,
            status: "unavailable",
          });
        }
        this.pendingClaims += 1;
        try {
          const claim = await claimCodemodeOperation(this.db, {
            ...this.scope,
            catalogDigest: request.catalogDigest,
            operationId: request.operationId,
            claimId: randomUUID(),
            claimLeaseMs: this.claimLeaseMs,
          });
          if (claim.status === "claimed") {
            const execution = withMcpCallIdentity(claim.operation.operationId, () =>
              this.execute(claim.operation, claim.claimId, claim.reclaimed),
            )
              .catch(() => {
                // Nobody awaits this promise before close(). The row keeps its
                // claim, so the next dispatch settles it once the lease ends.
                console.error("[worker] Code Mode operation ended without a stored outcome", {
                  operationId: request.operationId,
                });
              })
              .finally(() => {
                this.inFlight.delete(request.operationId);
              });
            this.inFlight.set(request.operationId, execution);
            return encodeCodemodeDispatchAck({
              version: 1,
              operationId: request.operationId,
              status: "accepted",
            });
          }
          if (claim.status === "execution_owner_lost") {
            await this.settleWithOutput(claim.operation, claim.claimId, {
              state: "outcome_unknown",
              errorCode: "worker_lost_during_execution",
              errorMessage:
                "The execution owner disappeared after the tool call began. Inspect actual state before retrying.",
            });
            return encodeCodemodeDispatchAck({
              version: 1,
              operationId: request.operationId,
              status: "terminal",
            });
          }
          return encodeCodemodeDispatchAck({
            version: 1,
            operationId: request.operationId,
            status: claim.status,
          });
        } finally {
          this.pendingClaims -= 1;
        }
      }),
    );
  }

  /**
   * Join-on-use recovery before the first model request. The journal read needs
   * no tool environment, so a turn with nothing unfinished returns at once and
   * never waits on lazy MCP preparation. Only a stored waiting/queued/running
   * operation awaits the prepared dispatcher to adopt and execute it.
   */
  static async resumeApproved(
    db: Database,
    scope: CodemodeDispatcherScope,
    callerSubjectId: string,
    decisionOperationId: string | undefined,
    prepared: () => Promise<CodemodeAttemptDispatcher | null>,
  ): Promise<CodemodeOperation[]> {
    const operations = await listTurnCodemodeApprovals(db, scope);
    if (
      decisionOperationId &&
      // Model-tool approval IDs are opaque strings. Only programmatic UUIDs
      // can address the Codemode operation journal.
      CodemodeOperation.shape.operationId.safeParse(decisionOperationId).success &&
      !operations.some((operation) => operation.operationId === decisionOperationId)
    ) {
      const decided = await readTurnCodemodeOperation(db, {
        ...scope,
        callerSubjectId,
        operationId: decisionOperationId,
      });
      if (decided) operations.push(decided);
    }
    if (!operations.some((operation) => RESUMABLE_STATES.includes(operation.state))) {
      return operations;
    }
    return (await (await prepared())?.resumeOperations(operations, callerSubjectId)) ?? [];
  }

  async resumeApproved(
    callerSubjectId: string,
    decisionOperationId?: string,
  ): Promise<CodemodeOperation[]> {
    return await CodemodeAttemptDispatcher.resumeApproved(
      this.db,
      this.scope,
      callerSubjectId,
      decisionOperationId,
      async () => this,
    );
  }

  private async resumeOperations(
    operations: CodemodeOperation[],
    callerSubjectId: string,
  ): Promise<CodemodeOperation[]> {
    for (const operation of operations) {
      if (!RESUMABLE_STATES.includes(operation.state)) continue;
      let effectDigest: string | null = null;
      try {
        effectDigest = this.environment.effectDigest(operation.identity);
      } catch {
        /* Removed tool: stale. */
      }
      const continuation = await adoptCodemodeApprovalWithOutput(this.db, {
        ...this.scope,
        operationId: operation.operationId,
        callerSubjectId,
        catalogDigest: this.environment.catalog.digest,
        effectDigest,
      });
      await publishDurableSessionEvents(
        this.bus,
        this.scope.workspaceId,
        this.scope.sessionId,
        continuation.events,
      );
      const adopted = continuation.operation;
      if (adopted && adopted.state !== operation.state) {
        const outcome =
          adopted.state === "queued"
            ? "resumed"
            : adopted.state === "outcome_unknown"
              ? "unknown"
              : adopted.errorCode === "approval_stale"
                ? "stale"
                : "rejected";
        recordToolApproval(
          outcome,
          "continuation",
          operation.state === "waiting_for_approval"
            ? Math.max(0, Date.now() - Date.parse(operation.updatedAt))
            : undefined,
        );
      }
      if (adopted?.state !== "queued") continue;
      const claim = await claimCodemodeOperation(this.db, {
        ...this.scope,
        operationId: adopted.operationId,
        claimId: randomUUID(),
        catalogDigest: this.environment.catalog.digest,
        claimLeaseMs: this.claimLeaseMs,
      });
      if (claim.status === "claimed") {
        const execution = this.execute(claim.operation, claim.claimId, true);
        this.inFlight.set(adopted.operationId, execution);
        try {
          await execution;
        } finally {
          this.inFlight.delete(adopted.operationId);
        }
      }
    }
    const receipts: CodemodeOperation[] = [];
    for (const operation of operations) {
      const receipt = await readTurnCodemodeOperation(this.db, {
        ...this.scope,
        callerSubjectId,
        operationId: operation.operationId,
      });
      if (receipt) receipts.push(receipt);
    }
    return receipts;
  }

  async close(reason = "Execution attempt ended"): Promise<void> {
    if (this.closing) {
      await Promise.allSettled([...this.inFlight.values()]);
      return;
    }
    this.closing = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.stopController.abort(reason);
    await cancelQueuedCodemodeOperationsForAttempt(this.db, {
      accountId: this.scope.accountId,
      workspaceId: this.scope.workspaceId,
      attemptId: this.scope.attemptId,
      reason,
    });
    await Promise.allSettled([...this.inFlight.values()]);
  }

  private async execute(
    operation: CodemodeOperation,
    claimId: string,
    reclaimed: boolean,
  ): Promise<void> {
    const claimAuthority = {
      accountId: this.scope.accountId,
      workspaceId: this.scope.workspaceId,
      attemptId: this.scope.attemptId,
      operationId: operation.operationId,
      claimId,
      claimLeaseMs: this.claimLeaseMs,
    };
    // Preparation may include provider preflight and policy resolution. Keep the
    // durable claim alive from the moment execution is accepted, not only after
    // the provider side-effect marker, so a slow preflight cannot be reclaimed.
    const heartbeat = setInterval(() => {
      void renewCodemodeOperationClaim(this.db, claimAuthority).catch(() => undefined);
    }, this.claimHeartbeatMs);
    heartbeat.unref?.();
    try {
      await this.executeClaimed(operation, claimId, reclaimed, claimAuthority);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async executeClaimed(
    operation: CodemodeOperation,
    claimId: string,
    reclaimed: boolean,
    claimAuthority: Parameters<typeof markCodemodeOperationExecutionStarted>[1],
  ): Promise<void> {
    const entry = this.environment.catalog.entries.find(
      (candidate) =>
        candidate.identity.serverId === operation.identity.serverId &&
        candidate.identity.toolName === operation.identity.toolName,
    );
    if (!entry) {
      await this.failBeforeExecution(
        operation.operationId,
        claimId,
        "tool_not_found",
        "Tool left the active catalog",
      );
      return;
    }
    const signal = combinedSignal(this.stopController.signal, this.turnSignal);
    if (signal.aborted) {
      await this.failBeforeExecution(
        operation.operationId,
        claimId,
        "attempt_cancelled",
        "Execution attempt ended before the Codemode call started",
      );
      return;
    }
    if (
      !(await measureMcpPhase("event_persistence", () =>
        this.ensureToolCallCreated(operation, entry, reclaimed),
      ))
    ) {
      await this.failBeforeExecution(
        operation.operationId,
        claimId,
        "attempt_fence_closed",
        "Execution attempt ended before the Codemode call started",
      );
      return;
    }
    if (signal.aborted) {
      await this.settleWithOutput(operation, claimId, {
        state: "failed",
        errorCode: "attempt_cancelled",
        errorMessage: "Execution attempt ended before the Codemode call started",
      });
      return;
    }

    let preparedCall: Awaited<ReturnType<AttemptToolEnvironment["prepareCall"]>>;
    let releaseWait: ((accepted: boolean) => void) | undefined;
    try {
      if (operation.durableApproval && !this.unattended) {
        if (!this.approvalWait) throw new Error("Durable approval yield is unavailable");
        // The wait gate is sealed while a model request is in flight or the
        // stream is settling. A call arriving then cannot durably wait, but it
        // must not fail outright: prepare it like a non-waiting client, so an
        // allowed call still executes and an Ask settles approval_required.
        try {
          releaseWait = this.approvalWait.beginWait();
        } catch {
          releaseWait = undefined;
        }
      }
      if (releaseWait) {
        if (
          !(await bindCodemodePreparation(this.db, {
            ...this.scope,
            operationId: operation.operationId,
            claimId,
            effectDigest: this.environment.effectDigest(operation.identity),
          }))
        )
          throw new Error("Operation preparation is stale");
      }
      preparedCall = await this.environment.prepareCall(
        {
          operationId: operation.operationId,
          catalogDigest: this.environment.catalog.digest,
          identity: operation.identity,
          arguments: operation.arguments,
          caller: {
            kind: "codemode",
            subjectId:
              operation.caller.subjectId === `sandbox:${operation.attemptId}`
                ? `sandbox:${this.scope.attemptId}`
                : operation.caller.subjectId,
          },
        },
        {
          signal,
          ...(releaseWait ? { transportMeta: { durableApproval: true } } : {}),
        },
      );
      if (preparedCall.waitingForApproval) {
        if (!releaseWait) throw new AttemptToolApprovalRequiredError();
        const waiting = await waitForCodemodeApproval(this.db, {
          ...this.scope,
          operationId: operation.operationId,
          claimId,
          ...preparedCall.waitingForApproval,
          effectDigest: preparedCall.effectDigest!,
        });
        if (!waiting) throw new Error("Approval could not be bound to the operation");
        recordToolApproval("waiting");
        releaseWait?.(true);
        return;
      }
      releaseWait?.(false);
    } catch (error) {
      releaseWait?.(false);
      await this.settleWithOutput(operation, claimId, {
        state: "failed",
        errorCode: errorCode(error, signal, false),
        errorMessage:
          this.unattended && error instanceof AttemptToolApprovalRequiredError
            ? UNATTENDED_APPROVAL_REFUSAL_TEXT
            : safeErrorMessage(error),
      });
      return;
    }
    if (signal.aborted) {
      await this.settleWithOutput(operation, claimId, {
        state: "failed",
        errorCode: "attempt_cancelled",
        errorMessage: "Execution attempt ended before the Codemode call started",
      });
      return;
    }

    const crossedExecutionBoundary = await markCodemodeOperationExecutionStarted(
      this.db,
      claimAuthority,
    );
    if (!crossedExecutionBoundary) return;
    let result: AttemptToolResult;
    try {
      result = await preparedCall.execute();
    } catch (error) {
      const knownPreExecution =
        error instanceof AttemptToolApprovalRequiredError ||
        error instanceof AttemptToolCatalogStaleError ||
        error instanceof AttemptToolNotFoundError ||
        // Secret resolution runs before the executor; nothing was sent.
        isSecretReferenceError(error) ||
        connectorActionWasNotExecuted(error);
      await this.settleWithOutput(operation, claimId, {
        state: knownPreExecution ? "failed" : "outcome_unknown",
        errorCode: errorCode(error, signal, true),
        errorMessage: !knownPreExecution
          ? outcomeUnknownMessage(error, signal)
          : this.unattended && error instanceof AttemptToolApprovalRequiredError
            ? UNATTENDED_APPROVAL_REFUSAL_TEXT
            : safeErrorMessage(error),
      });
      return;
    }
    try {
      await this.settleWithOutput(operation, claimId, { state: "completed", result });
    } catch (error) {
      // The call finished but its result cannot be stored (for example, it is
      // too large), so the program must not read it as a clean failure.
      await this.settleWithOutput(operation, claimId, {
        state: "outcome_unknown",
        errorCode: errorCode(error, signal, true),
        errorMessage: outcomeUnknownMessage(error, signal),
      });
    }
  }

  private async ensureToolCallCreated(
    operation: CodemodeOperation,
    entry: AttemptToolCatalogEntry,
    reclaimed: boolean,
  ): Promise<boolean> {
    const clientEventId = codemodeToolCallCreatedClientEventId(operation.operationId);
    if (reclaimed) {
      const existing = await getSessionEventByClientEventId(
        this.db,
        this.scope.workspaceId,
        this.scope.sessionId,
        clientEventId,
      ).catch(() => null);
      if (existing) {
        assertMatchingCodemodeToolCallCreated(existing, operation, entry, this.scope);
        return true;
      }
      const legacyCreated = await getSessionToolCallCreatedEventByOperationId(this.db, {
        workspaceId: this.scope.workspaceId,
        sessionId: this.scope.sessionId,
        turnId: this.scope.turnId,
        attemptId: this.scope.attemptId,
        operationId: operation.operationId,
      }).catch(() => null);
      if (legacyCreated) {
        assertMatchingCodemodeToolCallCreated(legacyCreated, operation, entry, this.scope);
        return true;
      }
    }
    const toolFamily = this.toolFamily?.(entry) ?? null;
    try {
      const created = await appendAndPublishTurnEventsFenced(
        this.db,
        this.bus,
        this.scope.workspaceId,
        this.scope.sessionId,
        this.scope.turnId,
        this.scope.executionGeneration,
        this.scope.attemptId,
        [
          {
            type: "agent.toolCall.created",
            clientEventId,
            turnId: this.scope.turnId,
            turnGeneration: this.scope.executionGeneration,
            turnAttemptId: this.scope.attemptId,
            producerId: operation.caller.subjectId,
            payload: {
              id: operation.operationId,
              name: entry.modelName,
              display: this.toolDisplayMetadata?.(entry.modelName) ?? {
                toolName: entry.identity.toolName,
                ...(entry.title ? { title: entry.title } : {}),
              },
              arguments: operation.arguments,
              origin: "codemode",
              subjectId: operation.caller.subjectId,
              ...(toolFamily ? { toolFamily } : {}),
              raw: {
                type: "codemode_call",
                serverId: operation.identity.serverId,
                toolName: operation.identity.toolName,
                catalogDigest: operation.catalogDigest,
              },
            },
          },
        ],
      );
      return created.accepted;
    } catch {
      // A concurrent reclaimed claimant can win the unique client-event insert,
      // or a committed append can lose its response. Reconcile durable truth
      // before treating the attempt fence as closed.
      const raced = await getSessionEventByClientEventId(
        this.db,
        this.scope.workspaceId,
        this.scope.sessionId,
        clientEventId,
      ).catch(() => null);
      if (!raced) return false;
      assertMatchingCodemodeToolCallCreated(raced, operation, entry, this.scope);
      return true;
    }
  }

  private async settleWithOutput(
    operation: CodemodeOperation,
    claimId: string,
    settlement:
      | { state: "completed"; result: NonNullable<CodemodeOperation["result"]> }
      | {
          state: "failed" | "outcome_unknown";
          errorCode: string;
          errorMessage: string;
        },
  ): Promise<void> {
    return withMcpCallIdentity(operation.operationId, () =>
      measureMcpPhase("event_persistence", () =>
        this.persistSettlement(operation, claimId, settlement),
      ),
    );
  }

  private async persistSettlement(
    operation: CodemodeOperation,
    claimId: string,
    settlement: Parameters<CodemodeAttemptDispatcher["settleWithOutput"]>[2],
  ): Promise<void> {
    const eventOutput = await this.redactedEventOutput(operation, settlement);
    const result = await retryDatabaseConnectionLoss(() =>
      settleCodemodeOperationWithOutput(this.db, {
        ...this.scope,
        operationId: operation.operationId,
        claimId,
        producerId: operation.caller.subjectId,
        ...(eventOutput ? { eventOutput } : {}),
        settlement,
      }),
    );
    if (!result.committed || result.events.length === 0) return;
    recordToolApproval(settlement.state === "outcome_unknown" ? "unknown" : settlement.state);
    await publishDurableSessionEvents(
      this.bus,
      this.scope.workspaceId,
      this.scope.sessionId,
      result.events,
    );
  }

  /** The event's redacted copy of the settlement, when it differs. */
  private async redactedEventOutput(
    operation: CodemodeOperation,
    settlement: Parameters<CodemodeAttemptDispatcher["settleWithOutput"]>[2],
  ): Promise<AttemptToolResult | undefined> {
    if (!this.redactEventOutput) return undefined;
    const output = codemodeSettlementOutput(settlement);
    try {
      const redacted = await this.redactEventOutput(output, operation);
      return redacted === output ? undefined : redacted;
    } catch {
      // Never fail a settlement over its event copy; the redactor never throws
      // on its own, so this only guards a broken hook.
      return undefined;
    }
  }

  private async failBeforeExecution(
    operationId: string,
    claimId: string,
    failureCode: string,
    failureMessage: string,
  ): Promise<void> {
    await failCodemodeOperation(this.db, {
      accountId: this.scope.accountId,
      workspaceId: this.scope.workspaceId,
      attemptId: this.scope.attemptId,
      operationId,
      claimId,
      state: "failed",
      errorCode: failureCode,
      errorMessage: failureMessage,
    });
  }
}

const SETTLEMENT_RETRY_BUDGET_MS = 15_000;
const SETTLEMENT_RETRY_MAX_DELAY_MS = 4_000;

/**
 * The tool has already run, so a dropped database connection must not lose its
 * outcome. Repeating a settlement is safe: it only applies while the row is
 * still running under this claim, so one that did commit is left alone.
 */
async function retryDatabaseConnectionLoss<T>(write: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + SETTLEMENT_RETRY_BUDGET_MS;
  for (let delayMs = 250; ; delayMs = Math.min(delayMs * 2, SETTLEMENT_RETRY_MAX_DELAY_MS)) {
    try {
      return await write();
    } catch (error) {
      const connectionLost =
        isDatabaseConnectionLoss(error) || isRetryableDatabaseTransportFailure(error);
      if (!connectionLost || Date.now() + delayMs > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export function codemodeToolCallCreatedClientEventId(operationId: string): string {
  return `opengeni:codemode-tool-call-created:${operationId}`;
}

function assertMatchingCodemodeToolCallCreated(
  event: SessionEvent,
  operation: CodemodeOperation,
  entry: AttemptToolCatalogEntry,
  scope: CodemodeDispatcherScope,
): void {
  const payload = recordValue(event.payload);
  const raw = recordValue(payload?.raw);
  if (
    event.type !== "agent.toolCall.created" ||
    event.turnId !== scope.turnId ||
    event.turnGeneration !== operation.executionGeneration ||
    event.turnAttemptId !== operation.attemptId ||
    event.turnAssociation !== "current" ||
    payload?.id !== operation.operationId ||
    payload?.name !== entry.modelName ||
    payload?.origin !== "codemode" ||
    payload?.subjectId !== operation.caller.subjectId ||
    raw?.type !== "codemode_call" ||
    raw?.serverId !== operation.identity.serverId ||
    raw?.toolName !== operation.identity.toolName ||
    raw?.catalogDigest !== operation.catalogDigest
  ) {
    throw new Error("Codemode tool-call creation id is bound to incompatible durable evidence");
  }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function connectorActionWasNotExecuted(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "connectorActionOutcome" in error &&
    (error as { connectorActionOutcome?: unknown }).connectorActionOutcome === "not_executed",
  );
}

function combinedSignal(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  return secondary ? AbortSignal.any([primary, secondary]) : primary;
}

function errorCode(error: unknown, signal: AbortSignal, executionStarted: boolean): string {
  if (signal.aborted) {
    return executionStarted ? "attempt_cancelled_during_execution" : "attempt_cancelled";
  }
  if (connectorActionWasNotExecuted(error)) return "connector_action_not_executed";
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[a-z0-9_]{1,128}$/u.test(code)) return code;
  }
  return "tool_outcome_unknown";
}

/** Codemode journal error messages are bounded (CodemodeOperation.errorMessage). */
const CODEMODE_ERROR_MESSAGE_MAX = 4_096;

const OUTCOME_UNKNOWN_MESSAGE =
  "Tool execution ended without a durable result. Its side-effect outcome is unknown; inspect actual state before retrying.";
const API_FAILURE_OUTCOME_UNKNOWN_PREFIX =
  "The tool failed after it started, so its side-effect outcome is unknown; inspect actual state before retrying. Error: ";

/**
 * A call that threw after execution started stays outcome_unknown, but an
 * error the Opengeni API answered (or the SDK's own transport error) carries a
 * public message and reference that a direct call shows to the model too. Keep
 * it, so a Code Mode failure says what went wrong. Other thrown errors are not
 * public and keep the generic text.
 */
function outcomeUnknownMessage(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return OUTCOME_UNKNOWN_MESSAGE;
  try {
    if (!(error instanceof OpenGeniApiError)) return OUTCOME_UNKNOWN_MESSAGE;
    const detail = error.message.trim();
    if (!detail) return OUTCOME_UNKNOWN_MESSAGE;
    return boundedUtf16(
      `${API_FAILURE_OUTCOME_UNKNOWN_PREFIX}${detail}`,
      CODEMODE_ERROR_MESSAGE_MAX,
    );
  } catch {
    return OUTCOME_UNKNOWN_MESSAGE;
  }
}

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
function boundedUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function safeErrorMessage(error: unknown): string {
  if (isMcpAccountParameterChoiceError(error)) {
    // Nothing was sent; the message names the account's values to choose from.
    return boundedUtf16(error.message, CODEMODE_ERROR_MESSAGE_MAX);
  }
  if (isSecretReferenceError(error)) {
    // References and the ready ask card only; never values.
    const output = error.toModelOutput();
    return output.length <= CODEMODE_ERROR_MESSAGE_MAX
      ? output
      : error.message.slice(0, CODEMODE_ERROR_MESSAGE_MAX);
  }
  if (
    error instanceof AttemptToolApprovalRequiredError ||
    error instanceof AttemptToolCatalogStaleError ||
    error instanceof AttemptToolInputValidationError ||
    error instanceof AttemptToolNotFoundError
  ) {
    return error.message;
  }
  return "Codemode call failed before tool execution";
}
