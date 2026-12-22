import {
  CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE,
  ClaudeProviderAccountAuthoritySnapshotV1,
  type SessionBackgroundCommand,
  type SessionEvent,
  type SystemUpdateClassification,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { sharedPoolSubscriptionAuthoritySnapshotsInTransaction } from "../accepted-subscription-authority";
import type { Database, SessionActivityDatabase } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import {
  DEADLINE_COMMAND_CONTAINMENT_REASON,
  IDLE_COMMAND_CONTAINMENT_REASON,
} from "../sandbox/command-containment";
import {
  type ConnectedCommandOutputReceipt,
  recordConnectedCommandOutputConsumption,
} from "../session-background-commands/connected-output";
import {
  type ConnectedMachineBackgroundCommandClaim,
  type ConnectedMachineBackgroundCommandProof,
  recordConnectedMachineBackgroundCommandProof,
  settleClaimedConnectedMachineBackgroundCommandWithMutation,
} from "../session-background-commands/connected-claims";
import { UNREACHABLE_MACHINE_STOP_REQUESTER } from "../session-background-commands/admission";
import { backgroundCommandResultOutputInTransaction } from "../session-background-commands/results";
import { boundedSessionBackgroundCommandReason } from "../session-background-commands/identity";
import { getSessionBackgroundCommand } from "../session-background-commands/commands";
import { settleConnectedMachineSessionBackgroundCommandWithMutation } from "../session-background-commands/settlement";
import { SessionControlInvariantError } from "../session-control/errors";
import { evaluateSessionWriteAdmissionControl } from "../session-control/write-admission";
import {
  lockSessionEventWriteRows,
  selectSequencedSessionRows,
} from "../session-control/write-lock";
import { registerInternalUpdateWakeInTransaction } from "../session-control/wakes";
import { autoResumeGoalPausedByCapInTransaction } from "../session-goal-pacing";
import { sessionRealtimeIsActiveInTransaction } from "../session-realtime";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { systemUpdateMayWakeSession } from "../system-update-wake-policy";
import { mapEvent } from "./event-rows";
import { sessionInputWaitStateTx } from "./input-wait-state";
import { internalUpdateEventMember } from "./system-update-batches";
import { frozenSubscriptionAuthorityV2 } from "./system-update-outbox";
import type { SessionWorkflowWake } from "./workflow-wakes";

export async function sameSessionCausalAuthorityTx(
  tx: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
) {
  const [turn] = await tx
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.accountId, input.accountId),
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.turnId),
      ),
    )
    .limit(1);
  if (!turn) return null;
  const personalConnectionDelegations = parsedPersonalConnectionDelegations(
    turn.personalConnectionDelegations,
    `session_turns:${turn.id}`,
  );
  const xaiProviderAccountAuthoritySnapshot = XaiProviderAccountAuthoritySnapshotV1.parse(
    turn.xaiProviderAccountAuthoritySnapshot,
  );
  const claudeProviderAccountAuthoritySnapshot = ClaudeProviderAccountAuthoritySnapshotV1.parse(
    turn.claudeProviderAccountAuthoritySnapshot,
  );
  const human =
    turn.initiatingHumanSubjectId ??
    (turn.initiatorKind === "subject" ? turn.initiatorSubjectId : null);
  if (
    !human &&
    (personalConnectionDelegations.length > 0 ||
      xaiProviderAccountAuthoritySnapshot.scope === "user" ||
      claudeProviderAccountAuthoritySnapshot.scope === "user")
  ) {
    throw new SessionControlInvariantError("Causal turn lost its personal execution authority");
  }
  return {
    personalConnectionDelegations,
    xaiProviderAccountAuthoritySnapshot,
    claudeProviderAccountAuthoritySnapshot,
    // Codex v2 (M3 PR 3b): the causal turn's frozen value, copied.
    subscriptionAuthority: frozenSubscriptionAuthorityV2(turn.subscriptionAuthority),
    lineage: {
      causalTurnId: turn.id,
      ...(human && personalConnectionDelegations.length > 0
        ? { connectionAuthoritySubjectId: human }
        : {}),
      ...(human && xaiProviderAccountAuthoritySnapshot.scope === "user"
        ? { xaiAuthoritySubjectId: human }
        : {}),
      ...(human && claudeProviderAccountAuthoritySnapshot.scope === "user"
        ? { claudeAuthoritySubjectId: human }
        : {}),
    },
    mcpAccountBindings: parseAcceptedMcpAccountBindings(turn.mcpAccountBindings),
  };
}

/** Resolve only the immutable launch receipt, including pre-0419 managed rows.
 * Legacy Connected Machine rows have no durable launch identity and stay
 * unattributed. Neither a current session owner nor its latest turn is a substitute. */
export async function backgroundCommandCausalAuthorityTx(
  tx: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; commandId: string },
) {
  const [command] = await tx
    .select()
    .from(schema.sessionBackgroundCommands)
    .where(
      and(
        eq(schema.sessionBackgroundCommands.accountId, input.accountId),
        eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
        eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
        eq(schema.sessionBackgroundCommands.id, input.commandId),
      ),
    )
    .limit(1);
  if (!command || !["exited", "lost"].includes(command.state) || !command.settledAt) return null;
  let turnId = command.launchTurnId;
  let attemptId = command.launchAttemptId;
  let generation = command.launchExecutionGeneration;
  if (!turnId && command.provider === "managed" && command.retainedProcessId) {
    const [process] = await tx
      .select()
      .from(schema.sandboxRetainedProcesses)
      .where(
        and(
          eq(schema.sandboxRetainedProcesses.id, command.retainedProcessId),
          eq(schema.sandboxRetainedProcesses.accountId, input.accountId),
          eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
          eq(schema.sandboxRetainedProcesses.sessionId, input.sessionId),
        ),
      )
      .limit(1);
    if (process?.ownerActorKind === "turn" && process.ownerActorId === process.ownerAttemptId) {
      turnId = process.ownerTurnId;
      attemptId = process.ownerAttemptId;
      generation = process.ownerExecutionGeneration;
    }
  }
  if (!turnId || !attemptId || !generation) return null;
  const [attempt] = await tx
    .select({ id: schema.sessionTurnAttempts.id })
    .from(schema.sessionTurnAttempts)
    .where(
      and(
        eq(schema.sessionTurnAttempts.id, attemptId),
        eq(schema.sessionTurnAttempts.accountId, input.accountId),
        eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
        eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
        eq(schema.sessionTurnAttempts.turnId, turnId),
        eq(schema.sessionTurnAttempts.executionGeneration, generation),
      ),
    )
    .limit(1);
  if (!attempt) return null;
  const authority = await sameSessionCausalAuthorityTx(tx, { ...input, turnId });
  return authority
    ? {
        ...authority,
        lineage: {
          ...authority.lineage,
          causalAttemptId: attemptId,
          causalExecutionGeneration: generation,
        },
      }
    : null;
}

/** Loss reasons that mean the whole sandbox box is gone, not just one exec. */
const SANDBOX_GONE_COMMAND_REASONS: ReadonlySet<string> = new Set([
  "provider_instance_lost",
  "provider_instance_not_found",
  "provider_instance_terminated",
]);

export function backgroundCommandTerminalMutation(input: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  /** Idle window named in an idle-containment notice, when known. */
  idleContainmentMinutes?: number | null;
}): {
  events: SessionEvent[];
  wakes: SessionWorkflowWake[];
  prepare: (tx: SessionActivityDatabase) => Promise<void>;
  commit: (tx: SessionActivityDatabase, command: SessionBackgroundCommand) => Promise<void>;
} {
  let controlActive = false;
  const events: SessionEvent[] = [];
  const wakes: SessionWorkflowWake[] = [];
  return {
    events,
    wakes,
    prepare: async (tx: SessionActivityDatabase): Promise<void> => {
      const locks = await lockSessionEventWriteRows(tx, {
        rowProjection: "event",
        workspaceId: input.workspaceId,
        controlLock: "share",
        sessionIds: [input.sessionId],
      });
      const session = locks.sessions[0];
      if (!locks.control || !locks.workspace || !session) {
        throw new Error(`Session not found: ${input.sessionId}`);
      }
      if (session.accountId !== input.accountId) {
        throw new SessionControlInvariantError(
          `Session ${input.sessionId} does not belong to account ${input.accountId}`,
        );
      }
      // Terminal settlement only needs pause/admission state. Recounting all
      // stopping commands here makes draining a backlog quadratic, while each
      // count holds the session write lock and blocks unrelated lifecycle work.
      controlActive =
        (
          await evaluateSessionWriteAdmissionControl(tx, input.workspaceId, input.sessionId, {
            workspaceControl: locks.control,
            lockedSession: session,
          })
        ).state === "active";
    },
    commit: async (
      tx: SessionActivityDatabase,
      command: SessionBackgroundCommand,
    ): Promise<void> => {
      if (
        command.workspaceId !== input.workspaceId ||
        command.sessionId !== input.sessionId ||
        (command.state !== "exited" && command.state !== "lost") ||
        !command.settledAt ||
        !command.settlementReason
      ) {
        throw new SessionControlInvariantError("Background command terminal identity is invalid");
      }
      const [session] = await selectSequencedSessionRows(tx, input.workspaceId, [input.sessionId]);
      if (!session) throw new Error(`Session not found: ${input.sessionId}`);
      // An operation abandoned on an unreachable machine already failed in the
      // turn that launched it; its later stop is audit, not new model input.
      const [stopRequest] = await tx
        .select({
          requestedBy: schema.sessionBackgroundCommands.cancelRequestedBy,
          purpose: schema.sessionBackgroundCommands.purpose,
        })
        .from(schema.sessionBackgroundCommands)
        .where(
          and(
            eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
            eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
            eq(schema.sessionBackgroundCommands.id, command.id),
          ),
        )
        .limit(1);
      // An internal operation the platform owns (a workspace transfer job)
      // settles silently: no session event, model input or wake. Whoever
      // started it learns its result from the job itself.
      if (stopRequest?.purpose) return;
      const abandonedOnUnreachableMachine =
        stopRequest?.requestedBy === UNREACHABLE_MACHINE_STOP_REQUESTER;
      const terminalOccurredAt = new Date(command.settledAt);
      const now = new Date();
      const reason = boundedSessionBackgroundCommandReason(
        command.settlementReason,
        "Stored background command settlement reason",
      );
      const outputLocator = {
        eventType: "sandbox.command.output.delta" as const,
        commandId: command.id,
      };
      const [finishedEvent] = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              sequence: session.lastSequence + 1,
              type: "session.command.finished",
              payload: {
                commandId: command.id,
                provider: command.provider,
                state: command.state,
                exitCode: command.exitCode,
                reason,
                ...(command.failure ? { failure: command.failure } : {}),
                settledAt: command.settledAt,
                outputLocator,
              },
              occurredAt: terminalOccurredAt,
            },
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      if (!finishedEvent) throw new Error("Failed to append session.command.finished event");
      // Failed/cancelled sessions are terminal and cannot claim another model
      // turn. Their terminal transition has already drained pending machine
      // input, so reopening one here would violate cancellation authority. The
      // exact command event remains durable audit/read truth; live sessions get
      // the typed model input below unless a terminal read already observed it.
      // An archived (or archiving) or imported chat is read-only: the database
      // refuses its model input and wakes, so its command settles the same way.
      // Otherwise the reaper could never settle the process or drain its box.
      if (
        session.status === "cancelled" ||
        session.status === "failed" ||
        session.contentArchiveState !== null ||
        session.importedArchiveImportId !== null ||
        command.completionObservedAt ||
        abandonedOnUnreachableMachine
      ) {
        events.push(mapEvent(finishedEvent));
        return;
      }
      // A command stopped on request (a person's Stop, the agent's own stop, or
      // a session Pause/Cancel) did not finish on its own; its exit code says
      // only how it ended (a terminal wrapper can even report 0).
      const stoppedOnRequest =
        command.state === "exited" && command.cancelRequestedAt !== null && !command.failure;
      const classification: SystemUpdateClassification = stoppedOnRequest
        ? "info"
        : command.state === "exited" && command.exitCode === 0 && !command.failure
          ? "success"
          : "failure";
      const commandLabel = command.commandPreview || "Background command";
      const idleMinutes = input.idleContainmentMinutes;
      const summary = command.failure
        ? `${commandLabel}: output delivery failed (${command.failure.code}); process exit code ${command.exitCode ?? "unknown"} is not a successful command result.`
        : command.state === "lost" && reason === IDLE_COMMAND_CONTAINMENT_REASON
          ? `\`${commandLabel}\` was stopped because nobody used this session${idleMinutes ? ` for ${idleMinutes} minute${idleMinutes === 1 ? "" : "s"} and it printed no output in that time` : " and it printed no output"}; the workspace was saved. Restart it if you still need it.`
          : command.state === "lost" && reason === DEADLINE_COMMAND_CONTAINMENT_REASON
            ? `\`${commandLabel}\` was stopped because the sandbox reached its maximum lifetime; the workspace was saved. Restart it if you still need it.`
            : command.state === "lost" && SANDBOX_GONE_COMMAND_REASONS.has(reason)
              ? `\`${commandLabel}\` is no longer running because its sandbox was shut down or lost; whether it finished is unknown. Check its effects before running it again.`
              : command.state === "lost"
                ? `${commandLabel}: result unavailable. Its exit status could not be confirmed.`
                : stoppedOnRequest
                  ? `\`${commandLabel}\` was stopped.`
                  : command.exitCode === 0
                    ? `${commandLabel}: completed successfully.`
                    : `${commandLabel}: exited with code ${command.exitCode ?? "unknown"}.`;
      // The result carries the start and end of the output, so the turn it
      // wakes or reaches needs no extra read to learn what the command did.
      // A lost command (its sandbox gone, or contained) carries none: those
      // settle in bulk under lease locks, and its output stays readable.
      const output =
        command.state === "lost"
          ? null
          : await backgroundCommandResultOutputInTransaction(tx, {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              commandId: command.id,
            });
      const payload = {
        type: "background_command_result" as const,
        commandId: command.id,
        state: command.state,
        exitCode: command.exitCode,
        reason,
        ...(command.failure ? { failure: command.failure } : {}),
        outputLocator,
        ...(output !== null ? { output } : {}),
        ...(command.backgroundChildrenStopped
          ? { notice: CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE }
          : {}),
      };
      const causalAuthority = await backgroundCommandCausalAuthorityTx(tx as unknown as Database, {
        ...input,
        commandId: command.id,
      });
      const sharedCommandPool = causalAuthority
        ? null
        : await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(
            tx as unknown as Database,
            input.workspaceId,
          );
      const [insertedUpdate] = await tx
        .insert(schema.sessionSystemUpdates)
        .values(
          withLosslessContentWriteVersion(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                kind: "background_command_result",
                classification,
                sourceId: command.id,
                dedupeKey: `background-command-result:${command.id}`,
                summary,
                payload,
                personalConnectionDelegations: causalAuthority?.personalConnectionDelegations ?? [],
                mcpAccountBindings: causalAuthority?.mcpAccountBindings ?? null,
                xaiProviderAccountAuthoritySnapshot:
                  causalAuthority?.xaiProviderAccountAuthoritySnapshot ?? sharedCommandPool!.xai,
                claudeProviderAccountAuthoritySnapshot:
                  causalAuthority?.claudeProviderAccountAuthoritySnapshot ??
                  sharedCommandPool!.claude,
                subscriptionAuthority: causalAuthority?.subscriptionAuthority ?? null,
                lineage: {
                  commandId: command.id,
                  provider: command.provider,
                  ...causalAuthority?.lineage,
                },
                state: "pending",
              },
              "summary",
              "summaryCodecVersion",
            ),
            "payload",
            "payloadCodecVersion",
          ),
        )
        .onConflictDoNothing({
          target: [
            schema.sessionSystemUpdates.workspaceId,
            schema.sessionSystemUpdates.sessionId,
            schema.sessionSystemUpdates.dedupeKey,
          ],
        })
        .returning();
      if (!insertedUpdate) {
        throw new SessionControlInvariantError(
          `Background command ${command.id} terminal input already exists before settlement`,
        );
      }
      await copySubscriptionAuthorityCompatInTransaction(tx as unknown as Database, [
        { kind: "session_system_update", workspaceId: input.workspaceId, id: insertedUpdate.id },
      ]);
      const preview = internalUpdateEventMember(insertedUpdate);
      const [pendingEvent] = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              sequence: session.lastSequence + 2,
              type: "system.update.pending",
              payload: {
                updateId: preview.id,
                kind: preview.kind,
                classification: preview.classification,
                sourceId: preview.sourceId,
                sourceIdTruncated: preview.sourceIdTruncated,
                summary: preview.summary,
                summaryTruncated: preview.summaryTruncated,
              },
              occurredAt: now,
            },
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      if (!pendingEvent) throw new Error("Failed to append background command pending event");
      const commandWait = await sessionInputWaitStateTx(
        tx,
        input.workspaceId,
        input.sessionId,
        session,
      );
      // An idle-containment notice never wakes a wait: nothing used the box,
      // and waking would end a wait for a person, spend a model turn and
      // invite a restart every window. It is delivered with the next turn.
      const waitingForInput =
        commandWait.disposition === "held" &&
        !(command.state === "lost" && reason === IDLE_COMMAND_CONTAINMENT_REASON);
      const autoResumed = waitingForInput
        ? await autoResumeGoalPausedByCapInTransaction(tx, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            cause: { kind: "background_command_result", updateId: insertedUpdate.id },
            now,
          })
        : null;
      const [resumedEvent] = autoResumed
        ? await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: session.lastSequence + 3,
                  type: "goal.resumed",
                  payload: autoResumed.payload,
                  occurredAt: now,
                },
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning()
        : [];
      if (autoResumed && !resumedEvent) {
        throw new Error("Failed to append goal.resumed event for background command");
      }
      const realtimeActive = await sessionRealtimeIsActiveInTransaction(
        tx,
        input.workspaceId,
        input.sessionId,
      );
      // The same rule the session-work reconciler applies to a pending result.
      const shouldWake =
        systemUpdateMayWakeSession({
          kind: "background_command_result",
          passive: command.state === "lost" && reason === IDLE_COMMAND_CONTAINMENT_REASON,
          waitHeld: commandWait.disposition === "held",
          goalStatus: null,
          sessionFailed: session.status === "failed",
        }) &&
        !session.admissionBlock &&
        session.activeTurnId === null &&
        controlActive &&
        !realtimeActive;
      if (shouldWake) {
        const temporalWorkflowId = session.temporalWorkflowId ?? `session-${session.id}`;
        const wake = await registerInternalUpdateWakeInTransaction(tx, {
          accountId: session.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          temporalWorkflowId,
        });
        // The caller signals this after commit; the dispatcher remains the
        // repair path when it cannot. The wake is a passive queue change: this
        // branch requires an idle session, so there is no turn to interrupt.
        wakes.push({
          accountId: session.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          temporalWorkflowId,
          wakeRevision: wake.wakeRevision,
          interruptionRequested: false,
        });
      }
      await tx
        .update(schema.sessions)
        .set({
          ...(shouldWake ? { status: "queued" as const } : {}),
          updatedAt: now,
        })
        .where(eq(schema.sessions.id, session.id));
      events.push(
        mapEvent(finishedEvent),
        mapEvent(pendingEvent),
        ...(resumedEvent ? [mapEvent(resumedEvent)] : []),
      );
    },
  };
}

export type SessionBackgroundCommandTerminalSettlement = {
  command: SessionBackgroundCommand;
  events: SessionEvent[];
  /** Committed wakes of a session waiting on this result. Signal them after
   * commit so the wait resumes now instead of on the dispatcher's next tick. */
  wakes: SessionWorkflowWake[];
};

export async function settleConnectedMachineSessionBackgroundCommand(
  db: Database,
  input: {
    failure?: SessionBackgroundCommand["failure"];
    backgroundChildrenStopped?: boolean | undefined;
    accountId: string;
    workspaceId: string;
    sessionId: string;
    commandId: string;
    controlWorkspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    opId: string;
    outcome: "exited" | "lost";
    exitCode: number | null;
    reason: string;
  },
): Promise<SessionBackgroundCommandTerminalSettlement | null> {
  const mutation = backgroundCommandTerminalMutation(input);
  const command = await settleConnectedMachineSessionBackgroundCommandWithMutation(
    db,
    input,
    mutation,
  );
  return command ? { command, events: [...mutation.events], wakes: [...mutation.wakes] } : null;
}

export async function settleClaimedConnectedMachineBackgroundCommand(
  db: Database,
  input: { claim: ConnectedMachineBackgroundCommandClaim },
): Promise<{ settled: boolean; events: SessionEvent[]; wakes: SessionWorkflowWake[] }> {
  const mutation = backgroundCommandTerminalMutation({
    accountId: input.claim.accountId,
    workspaceId: input.claim.workspaceId,
    sessionId: input.claim.sessionId,
  });
  const settled = await settleClaimedConnectedMachineBackgroundCommandWithMutation(
    db,
    input,
    mutation,
  );
  return {
    settled,
    events: settled ? [...mutation.events] : [],
    wakes: settled ? [...mutation.wakes] : [],
  };
}

/** Shared push/reaper terminal commit after output capture. A concurrent attached
 * owner finishing the same command is success, not a reconciliation failure. */
export async function settleCollectedConnectedMachineBackgroundCommand(
  db: Database,
  input: {
    claim: ConnectedMachineBackgroundCommandClaim;
    proof: ConnectedMachineBackgroundCommandProof;
    receipt?: ConnectedCommandOutputReceipt | undefined;
    publish?: ((events: SessionEvent[]) => Promise<void>) | undefined;
    /** Signals a committed wake of a session waiting on this result. */
    wake?: ((wake: SessionWorkflowWake) => Promise<unknown>) | undefined;
  },
): Promise<boolean> {
  const terminal = async () => {
    const command = await getSessionBackgroundCommand(db, input.claim);
    return command?.state === "exited" || command?.state === "lost" ? command : null;
  };
  let alreadyTerminal = false;
  if (!input.claim.proof) {
    try {
      await recordConnectedMachineBackgroundCommandProof(db, input);
    } catch (error) {
      if (!(await terminal())) throw error;
      alreadyTerminal = true;
    }
  }
  const settlement = alreadyTerminal
    ? { settled: false, events: [], wakes: [] }
    : await settleClaimedConnectedMachineBackgroundCommand(db, input);
  const command = settlement.settled ? null : await terminal();
  if (!settlement.settled && !command)
    throw new Error("Connected command settlement lost its exact claim or proof");
  try {
    if (
      input.proof.outcome === "exited" &&
      input.receipt &&
      input.proof.exitCode !== null &&
      (settlement.settled ||
        (command?.state === "exited" && command.exitCode === input.proof.exitCode))
    ) {
      await recordConnectedCommandOutputConsumption(db, {
        ...input.claim,
        receipt: input.receipt,
        exitCode: input.proof.exitCode,
      });
    }
  } finally {
    // A custody-checkpoint error must never suppress already committed fanout.
    try {
      if (settlement.events.length) await input.publish?.(settlement.events);
    } finally {
      await signalBackgroundCommandWakes(settlement.wakes, input.wake);
    }
  }
  return settlement.settled;
}

/** How long a settlement caller waits for its wake signals before it moves on. */
export const BACKGROUND_COMMAND_WAKE_SIGNAL_TIMEOUT_MS = 5_000;

/**
 * Signal the committed wakes of a terminal background-command settlement, one
 * per session and revision, concurrently and for at most `timeoutMs`. A failed,
 * slow or missing signal is not an error: the outbox row stays undelivered and
 * the periodic wake dispatcher delivers it. `onError` sees each failure.
 */
export async function signalBackgroundCommandWakes(
  wakes: readonly SessionWorkflowWake[] | undefined,
  wake: ((wake: SessionWorkflowWake) => Promise<unknown>) | null | undefined,
  options: {
    timeoutMs?: number;
    onError?: (error: unknown, wake: SessionWorkflowWake) => void;
  } = {},
): Promise<void> {
  if (!wake || !wakes?.length) return;
  const unique = new Map<string, SessionWorkflowWake>();
  for (const pending of wakes) {
    const key = `${pending.workspaceId}:${pending.sessionId}`;
    const seen = unique.get(key);
    if (!seen || seen.wakeRevision < pending.wakeRevision) unique.set(key, pending);
  }
  const timeoutMs = options.timeoutMs ?? BACKGROUND_COMMAND_WAKE_SIGNAL_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  const report = (error: unknown, pending: SessionWorkflowWake) => {
    try {
      options.onError?.(error, pending);
    } catch {
      // Reporting is best effort too.
    }
  };
  const unsettled = new Set(unique.values());
  try {
    await Promise.race([
      Promise.all(
        [...unique.values()].map((pending) =>
          Promise.resolve()
            .then(() => wake(pending))
            .then(
              () => undefined,
              (error: unknown) => report(error, pending),
            )
            .finally(() => unsettled.delete(pending)),
        ),
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
  for (const pending of unsettled) {
    report(new Error(`wake signal still pending after ${timeoutMs} ms`), pending);
  }
}
