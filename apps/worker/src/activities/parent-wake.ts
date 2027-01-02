import type { Settings } from "@opengeni/config";
import type { Session, SessionGoal, SessionSystemUpdatePayload } from "@opengeni/contracts";
import {
  getSession,
  getSessionGoal,
  addSessionSystemUpdateWithSourceMutation,
  claimPendingSessionSystemUpdateOutbox,
  claimPendingSessionWorkflowWakes,
  reconcileSessionWork,
  type SessionWorkReconcileCursor,
  childFailedTurnDedupeKey,
  childRequiresActionDedupeKey,
  getSessionSystemUpdateOutboxByDedupeKey,
  getOrCreateSessionSystemUpdateOutbox,
  claimAutomaticSessionTitleFanout,
  markSessionWorkflowWakeFailed,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  markSessionSystemUpdateOutboxFailed,
  markAutomaticSessionTitleFanoutDelivered,
  markAutomaticSessionTitleFanoutFailed,
  sessionSystemUpdateOutboxKindPayload,
  type Database,
  type SessionSystemUpdateOutboxDelivery,
} from "@opengeni/db";
import { requireSessionEventDurableFanoutCapability, type EventBus } from "@opengeni/events";
import type { ActivityServices, WakeSessionWorkflowSignal } from "./types";
import { resolveWorkerShutdownTiming } from "../worker-shutdown";
import { errorMessage } from "@opengeni/contracts/values";

export type NotifyServices = {
  db: Database;
  bus: EventBus;
  settings: Settings;
  observability: ActivityServices["observability"];
  wakeSessionWorkflow: WakeSessionWorkflowSignal | null;
};

export type ReconcileParentSystemUpdateOverrides = Partial<{
  claimPendingSessionSystemUpdateOutbox: typeof claimPendingSessionSystemUpdateOutbox;
}>;

export type ReconcileSessionWorkflowWakeOverrides = Partial<{
  claimPendingSessionWorkflowWakes: typeof claimPendingSessionWorkflowWakes;
}>;

export type RepairSessionWorkflowWakeOverrides = Partial<{
  reconcileSessionWork: typeof reconcileSessionWork;
}>;

const sessionWorkCursors = new WeakMap<Database, SessionWorkReconcileCursor>();

export type ReconcileAutomaticSessionTitleFanoutOverrides = Partial<{
  claimAutomaticSessionTitleFanout: typeof claimAutomaticSessionTitleFanout;
  markAutomaticSessionTitleFanoutDelivered: typeof markAutomaticSessionTitleFanoutDelivered;
  markAutomaticSessionTitleFanoutFailed: typeof markAutomaticSessionTitleFanoutFailed;
}>;

/**
 * Complete the durable idle-boundary row written by
 * settleSessionIdleWithParentOutbox. Idle has no single owning turn, so its
 * stable episode identity is the newest non-status event sequence. Returns the
 * row that is still to be delivered, or null when there is none. It writes only
 * the row, so the caller can run it in the settlement's own transaction.
 */
export async function completeChildIdleOutbox(
  db: Database,
  workspaceId: string,
  childSessionId: string,
  episodeKey: string,
): Promise<SessionSystemUpdateOutboxDelivery | null> {
  const child = await getSession(db, workspaceId, childSessionId);
  if (!child || !child.parentSessionId) return null;
  const committed = await getSessionSystemUpdateOutboxByDedupeKey(db, {
    accountId: child.accountId,
    workspaceId,
    dedupeKey: `child-completion:${childSessionId}:${episodeKey}`,
  });
  if (!committed) throw new Error("Committed idle child-result outbox disappeared");
  if (committed.status === "delivered") return null;
  // The settlement found that the child's last input was refused: its notice
  // is final as committed, never rewritten into a finished child's result.
  if (committed.payload.type === "child_terminal_result" && committed.payload.status === "failed") {
    return committed;
  }
  const goal = await getSessionGoal(db, workspaceId, childSessionId);
  // The idle settlement committed this row with the child's frozen final
  // answer. This adds the goal facts; the upsert keeps the frozen content.
  const payload = childCompletionPayload(child, goal);
  const outbox = await getOrCreateSessionSystemUpdateOutbox(db, {
    // Lifecycle settlement owns the complete accepted authority. Enrichment
    // changes only goal facts, never reconstructs or drops frozen lineage.
    ...committed,
    kind: "child_terminal_result",
    classification: goal?.status === "paused" ? "action_required" : "success",
    summary: childCompletionSummary(child, goal, "idle"),
    payload,
  });
  return outbox.status === "delivered" ? null : outbox;
}

/**
 * Hand a completed, committed child result to the parent. This is the only step
 * that takes the parent's write lock, in its own transaction.
 */
export async function deliverChildIdleOutbox(
  svc: NotifyServices,
  outbox: SessionSystemUpdateOutboxDelivery,
): Promise<void> {
  try {
    await deliverParentSystemUpdateOutbox(svc, outbox);
  } catch (error) {
    reportIdleDeliveryFailure(svc, outbox.sourceSessionId, error);
  }
}

/** A durable pending outbox row survives this boundary. The workflow's own idle
 * settlement and the global worker reaper retry it. */
function reportIdleDeliveryFailure(
  svc: NotifyServices,
  childSessionId: string,
  error: unknown,
): void {
  svc.observability.error("Failed to wake parent session on worker idle boundary", {
    childSessionId,
    error,
  });
}

/** Complete and deliver the row of an idle settlement that already committed. */
export async function notifyParentOfChildIdle(
  svc: NotifyServices,
  workspaceId: string,
  childSessionId: string,
  episodeKey: string,
): Promise<void> {
  let outbox: SessionSystemUpdateOutboxDelivery | null;
  try {
    outbox = await completeChildIdleOutbox(svc.db, workspaceId, childSessionId, episodeKey);
  } catch (error) {
    return reportIdleDeliveryFailure(svc, childSessionId, error);
  }
  if (outbox) await deliverChildIdleOutbox(svc, outbox);
}

/**
 * Deliver one exact child-lifecycle outbox row already committed by the
 * child's own lifecycle transaction (turn failure, requires_action freeze,
 * ...). This layer deliberately cannot create or rewrite the row: the
 * producing transaction is the sole owner of its payload and lineage, and the
 * global reconciler remains the recovery path if immediate delivery fails.
 */
export async function deliverChildLifecycleOutboxToParent(
  svc: NotifyServices,
  workspaceId: string,
  childSessionId: string,
  dedupeKey: string,
  options: { requireRow?: boolean } = {},
): Promise<void> {
  try {
    const child = await getSession(svc.db, workspaceId, childSessionId);
    if (!child || !child.parentSessionId) return;
    const outbox = await getSessionSystemUpdateOutboxByDedupeKey(svc.db, {
      accountId: child.accountId,
      workspaceId,
      dedupeKey,
    });
    if (!outbox) {
      if (options.requireRow === false) return;
      throw new Error(`Committed child-lifecycle outbox disappeared: ${dedupeKey}`);
    }
    if (outbox.status === "delivered") return;
    await deliverParentSystemUpdateOutbox(svc, outbox);
  } catch (error) {
    svc.observability.error("Failed to deliver committed child-lifecycle notice", {
      childSessionId,
      dedupeKey,
      error,
    });
  }
}

/**
 * Deliver the exact failure row already committed by turn settlement. This
 * layer deliberately cannot create or rewrite the row: the settlement
 * transaction is the sole owner of the failed turn id, payload, and lineage.
 */
export async function deliverFailedChildTurnToParent(
  svc: NotifyServices,
  workspaceId: string,
  childSessionId: string,
  turnId: string,
): Promise<void> {
  await deliverChildLifecycleOutboxToParent(
    svc,
    workspaceId,
    childSessionId,
    childFailedTurnDedupeKey(childSessionId, turnId),
  );
}

/**
 * Deliver the child_requires_action notice a requires_action settlement
 * committed for this exact (child, turn, generation). When the rollout flag is
 * off no row exists and this is a no-op; the reaper covers crashes after commit.
 */
export async function deliverChildRequiresActionToParent(
  svc: NotifyServices,
  workspaceId: string,
  childSessionId: string,
  input: { turnId: string; turnGeneration: number },
): Promise<void> {
  if (!svc.settings.childLifecycleNoticesEnabled) return;
  await deliverChildLifecycleOutboxToParent(
    svc,
    workspaceId,
    childSessionId,
    childRequiresActionDedupeKey({
      childSessionId,
      turnId: input.turnId,
      turnGeneration: input.turnGeneration,
    }),
    // A requires_action freeze without any human-input/approval request (or a
    // child without a parent) commits no row; that is not an error.
    { requireRow: false },
  );
}

/** The last delivery to each parent that this process has started or queued. */
const deliveriesByParent = new Map<string, Promise<void>>();

/**
 * Deliveries to one parent run one at a time anyway: each needs the parent's
 * row. Here they wait for it in memory instead of each on a database connection
 * that the worker's other chats need (`queueWithOtherDeliveries` does the same
 * between processes). Never call it inside a transaction: the delivery ahead
 * may need a row that the transaction holds.
 */
async function inTurnForParent<T>(parentSessionId: string, deliver: () => Promise<T>): Promise<T> {
  const ahead = deliveriesByParent.get(parentSessionId) ?? Promise.resolve();
  const delivery = ahead.then(deliver);
  const settled = delivery.then(
    () => undefined,
    () => undefined,
  );
  deliveriesByParent.set(parentSessionId, settled);
  try {
    return await delivery;
  } finally {
    if (deliveriesByParent.get(parentSessionId) === settled) {
      deliveriesByParent.delete(parentSessionId);
    }
  }
}

async function deliverParentSystemUpdateOutbox(
  svc: NotifyServices,
  outbox: SessionSystemUpdateOutboxDelivery,
): Promise<void> {
  try {
    const result = await inTurnForParent(outbox.targetSessionId, () =>
      addSessionSystemUpdateWithSourceMutation(
        svc.db,
        {
          accountId: outbox.accountId,
          workspaceId: outbox.workspaceId,
          sessionId: outbox.targetSessionId,
          ...sessionSystemUpdateOutboxKindPayload(outbox),
          classification: outbox.classification,
          sourceId: outbox.sourceId,
          dedupeKey: outbox.dedupeKey,
          summary: outbox.summary,
          lineage: outbox.lineage,
          personalConnectionDelegations: outbox.personalConnectionDelegations,
          mcpAccountBindings: outbox.mcpAccountBindings,
          xaiProviderAccountAuthoritySnapshot: outbox.xaiProviderAccountAuthoritySnapshot,
          claudeProviderAccountAuthoritySnapshot: outbox.claudeProviderAccountAuthoritySnapshot,
          subscriptionAuthority: outbox.subscriptionAuthority,
        },
        async (tx) => {
          await markSessionSystemUpdateOutboxDeliveredInTransaction(tx, outbox);
        },
        { queueWithOtherDeliveries: true },
      ),
    );
    if (result.reason === "session_cancelled") {
      return;
    }
    if (result.added && result.events.length > 0) {
      await svc.bus.publish(outbox.workspaceId, outbox.targetSessionId, result.events);
    }
    if (result.shouldWake && svc.wakeSessionWorkflow) {
      if (result.workflowWakeRevision === null) {
        throw new Error("Runnable system update has no workflow wake revision");
      }
      await svc.wakeSessionWorkflow({
        accountId: outbox.accountId,
        workspaceId: outbox.workspaceId,
        sessionId: outbox.targetSessionId,
        workflowId: result.temporalWorkflowId ?? `session-${outbox.targetSessionId}`,
        wakeRevision: result.workflowWakeRevision,
      });
    }
    svc.observability.info("Delivered child lifecycle notice to parent session", {
      childSessionId: outbox.sourceSessionId,
      parentSessionId: outbox.targetSessionId,
      kind: outbox.kind,
      dedupeKey: outbox.dedupeKey,
      woke: result.shouldWake,
    });
  } catch (error) {
    await markSessionSystemUpdateOutboxFailed(svc.db, outbox, errorMessage(error)).catch(
      () => undefined,
    );
    throw error;
  }
}

export async function reconcilePendingParentSystemUpdates(
  svc: NotifyServices,
  limit = 100,
  overrides: ReconcileParentSystemUpdateOverrides = {},
): Promise<{ claimed: number; delivered: number; failed: number }> {
  const claimPendingSessionSystemUpdateOutboxFn =
    overrides.claimPendingSessionSystemUpdateOutbox ?? claimPendingSessionSystemUpdateOutbox;
  const rows = await claimPendingSessionSystemUpdateOutboxFn(svc.db, limit);
  let delivered = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await deliverParentSystemUpdateOutbox(svc, row);
      delivered += 1;
    } catch {
      failed += 1;
    }
  }
  return { claimed: rows.length, delivered, failed };
}

/**
 * Publish migration-created safe title events through the configured session
 * event bus. The outbox is durable and deployment-global; a crash after publish
 * but before acknowledgement can duplicate a notification, which is safe
 * because SSE consumers sequence-fence and gap-fill from the durable log.
 *
 * Managed NATS exposes the stronger bounded flush acknowledgement through
 * publishConfirmed. Embedding buses predate that optional capability, so their
 * required publish promise remains the delivery acknowledgement: resolve only
 * after accepting the batch, and reject a real transport failure so the durable
 * row stays retryable. Every supported bus also provides the mandatory paired
 * recovery capability used by API SSE streams after subscriber reconnect.
 */
export async function reconcileAutomaticSessionTitleFanout(
  svc: NotifyServices,
  limit = 100,
  overrides: ReconcileAutomaticSessionTitleFanoutOverrides = {},
  /** Called before each delivery; may throw to stop a cancelled attempt. */
  progress: (stage: string) => void = () => undefined,
): Promise<{ claimed: number; delivered: number; failed: number }> {
  requireSessionEventDurableFanoutCapability(svc.bus);
  const claim = overrides.claimAutomaticSessionTitleFanout ?? claimAutomaticSessionTitleFanout;
  const markDelivered =
    overrides.markAutomaticSessionTitleFanoutDelivered ?? markAutomaticSessionTitleFanoutDelivered;
  const markFailed =
    overrides.markAutomaticSessionTitleFanoutFailed ?? markAutomaticSessionTitleFanoutFailed;
  const rows = await claim(svc.db, limit);
  let delivered = 0;
  let failed = 0;
  const queue = [...rows];
  const workers = Array.from({ length: Math.min(20, queue.length) }, async () => {
    for (;;) {
      const row = queue.shift();
      if (!row) return;
      // Outside the per-row catch, so a cancelled attempt stops here.
      progress("title-fanout");
      try {
        if (svc.bus.isConnected?.() === false) {
          throw new Error("session event bus is disconnected");
        }
        if (svc.bus.publishConfirmed) {
          await svc.bus.publishConfirmed(row.event.workspaceId, row.event.sessionId, [row.event]);
        } else {
          await svc.bus.publish(row.event.workspaceId, row.event.sessionId, [row.event]);
        }
        await markDelivered(svc.db, row);
        delivered += 1;
      } catch (error) {
        failed += 1;
        await markFailed(svc.db, row, errorMessage(error)).catch(() => undefined);
      }
    }
  });
  await Promise.all(workers);
  return { claimed: rows.length, delivered, failed };
}

export type WorkflowWakeReconciliationResult = {
  claimed: number;
  /** Transport acceptance is not durable admission. */
  signaled: number;
  /** Revisions acknowledged by the durable admission guard. */
  delivered: number;
  pendingAdmission: number;
  /** Legacy/embedding signalers may not return an acknowledgment receipt. */
  unconfirmed: number;
  failed: number;
  pendingAdmissionBlockers: Partial<
    Record<
      Extract<
        import("@opengeni/db").SessionWorkflowWakeDeliveryResult,
        { action: "pending_admission" }
      >["blocker"],
      number
    >
  >;
};

/**
 * Wake sessions that have work but no wake: the one session-work reconciler
 * (`reconcileSessionWork`, over the one definition `sessionHasWork`).
 * Registration is idempotent and lock fenced, writes only when it finds a
 * session with work and no pending or recent wake, and never delivers. The
 * worker runs this on an independent maintenance cadence. Discovery must not
 * stand between an already committed wake and its delivery.
 */
export async function repairMissedSessionWorkflowWakes(
  svc: Pick<NotifyServices, "db" | "observability" | "settings">,
  limit = 100,
  overrides: RepairSessionWorkflowWakeOverrides = {},
): Promise<void> {
  const reconcile = overrides.reconcileSessionWork ?? reconcileSessionWork;
  // Reconciliation must never block delivery of already-pending wakes.
  try {
    const inventory = await reconcile(
      svc.db,
      limit,
      sessionWorkCursors.get(svc.db) ?? null,
      // The same deadline the reconciliation applies to a dead worker's requests.
      {
        workerProcessExitDeadlineMs: resolveWorkerShutdownTiming("turn", svc.settings)
          .processExitDeadlineMs,
      },
    );
    if (inventory.cursor) sessionWorkCursors.set(svc.db, inventory.cursor);
    else sessionWorkCursors.delete(svc.db);
    if (inventory.failed > 0) {
      svc.observability.error("Session work reconciliation failed", {
        examined: inventory.examined,
        registered: inventory.registered,
        failed: inventory.failed,
      });
      // Content-free per row: class name and SQLSTATE only, never IDs or the
      // error message, which can quote row values.
      for (const failure of inventory.failures) {
        svc.observability.error("Session work reconciliation row failed", {
          errorName: failure.errorName,
          sqlState: failure.sqlState,
          sqlStateClass: failure.sqlStateClass,
        });
      }
    }
  } catch (error) {
    svc.observability.error("Session work reconciliation failed", { error });
  }
}

export async function reconcilePendingSessionWorkflowWakes(
  svc: NotifyServices,
  limit = 1_000,
  overrides: ReconcileSessionWorkflowWakeOverrides = {},
  onProgress: (stage: "claim_wakes" | "deliver_wakes") => void = () => {},
): Promise<WorkflowWakeReconciliationResult> {
  const claimPendingSessionWorkflowWakesFn =
    overrides.claimPendingSessionWorkflowWakes ?? claimPendingSessionWorkflowWakes;
  if (!svc.wakeSessionWorkflow) {
    return {
      claimed: 0,
      signaled: 0,
      delivered: 0,
      pendingAdmission: 0,
      unconfirmed: 0,
      failed: 0,
      pendingAdmissionBlockers: {},
    };
  }
  onProgress("claim_wakes");
  const repairs = await claimPendingSessionWorkflowWakesFn(svc.db, limit);
  onProgress("deliver_wakes");
  let signaled = 0;
  let pendingAdmission = 0;
  let unconfirmed = 0;
  const pendingAdmissionBlockers: WorkflowWakeReconciliationResult["pendingAdmissionBlockers"] = {};
  let delivered = 0;
  let failed = 0;
  const queue = [...repairs];
  const workers = Array.from({ length: Math.min(20, queue.length) }, async () => {
    for (;;) {
      onProgress("deliver_wakes");
      const repair = queue.shift();
      if (!repair) return;
      let signalAccepted = false;
      const onSignalAccepted = () => {
        if (signalAccepted) return;
        signalAccepted = true;
        signaled += 1;
      };
      try {
        const receipt = await svc.wakeSessionWorkflow!({
          accountId: repair.accountId,
          workspaceId: repair.workspaceId,
          sessionId: repair.sessionId,
          workflowId: repair.temporalWorkflowId,
          wakeRevision: repair.wakeRevision,
          ...(repair.interruptionRequested ? { interruptionRequested: true } : {}),
          onSignalAccepted,
        });
        // Older embeddings do not invoke the optional transport observer.
        // Their successful return still proves a signal call, never an ACK.
        onSignalAccepted();
        if (receipt?.action === "acknowledged") {
          delivered += 1;
        } else if (receipt?.action === "pending_admission") {
          pendingAdmission += 1;
          pendingAdmissionBlockers[receipt.blocker] =
            (pendingAdmissionBlockers[receipt.blocker] ?? 0) + 1;
        } else {
          // A successful legacy signal is not proof of acknowledgment. The
          // committed outbox obligation remains owned by the existing guard.
          unconfirmed += 1;
        }
      } catch (error) {
        onProgress("deliver_wakes");
        failed += 1;
        await markSessionWorkflowWakeFailed(svc.db, repair, errorMessage(error)).catch(
          () => undefined,
        );
      }
      onProgress("deliver_wakes");
    }
  });
  await Promise.all(workers);
  return {
    claimed: repairs.length,
    signaled,
    delivered,
    pendingAdmission,
    unconfirmed,
    failed,
    pendingAdmissionBlockers,
  };
}

function childCompletionPayload(
  child: Session,
  goal: SessionGoal | null,
): Extract<SessionSystemUpdatePayload, { type: "child_terminal_result" }> {
  return {
    type: "child_terminal_result",
    childSessionId: child.id,
    status: "idle",
    ...(goal
      ? {
          goal: {
            status: goal.status,
            text: goal.text,
            ...(goal.evidence ? { evidence: goal.evidence } : {}),
            ...(goal.rationale ? { rationale: goal.rationale } : {}),
            ...(goal.pausedReason ? { pausedReason: goal.pausedReason } : {}),
          },
        }
      : {}),
  };
}

/**
 * The short status line for one child (what happened + its goal). It is also
 * the timeline preview, so it carries no instructions: the parent reads the
 * child's answer from the typed payload, and the operational contract says how
 * to use it. N completions coalesce into one internal-update inference.
 */
export function childCompletionSummary(
  child: Session,
  goal: SessionGoal | null,
  terminalStatus: "idle" | "failed",
): string {
  const lines: string[] = [];
  if (terminalStatus === "failed") {
    lines.push(`A worker session you spawned has FAILED. Worker session id: ${child.id}.`);
  } else if (goal?.status === "completed") {
    lines.push(
      `A worker session you spawned has COMPLETED its goal. Worker session id: ${child.id}.`,
    );
  } else if (goal?.status === "paused") {
    lines.push(
      `A worker session you spawned has PAUSED its goal and gone idle. Worker session id: ${child.id}.`,
    );
  } else {
    lines.push(
      `A worker session you spawned has finished its work and gone idle. Worker session id: ${child.id}.`,
    );
  }
  if (goal) {
    lines.push(`Worker goal: ${goal.text}`);
    if (goal.status === "completed" && goal.evidence) {
      lines.push(`Completion evidence: ${goal.evidence}`);
    }
    if (goal.status === "paused" && goal.rationale) {
      lines.push(`Pause rationale: ${goal.rationale}`);
    }
  }
  return lines.join("\n");
}
