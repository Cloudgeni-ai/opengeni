import {
  claimSandboxSizeFallbackNote,
  deliverPendingSandboxRestoreNotice,
  getSandboxRecoveryDiscontinuity,
  getSandboxSessionEnvelope,
  getSessionTurnHistoryPage,
  listSessionSystemUpdatesForTurn,
  nextSessionHistoryPosition,
  readSandboxReducedSave,
  readUnseenSandboxStop,
  resolveSessionPermissionMode,
} from "@opengeni/db";
import { readToolFailureHistory, seedToolFailureLoopGuard } from "@opengeni/runtime";
import { recordTurnStartupPhase } from "../../../observability-metrics/turn-startup";
import {
  STANDARD_SIZE_SANDBOX_NOTE,
  loadActiveHistoryForTurn,
  reducedWorkspaceSaveNote,
  turnExecutionInterrupted,
  turnInput,
  unseenSandboxStopNote,
} from "../../run-input";
import { EarlyRead } from "../early-reads";
import { replayedToolOutputTruncationTokens } from "../prompt-epoch";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import { readWaitingCards } from "../waiting-cards-line";
import type { TurnStream } from "./turn-stream";

export async function attachPendingUpdatesBeforePreparingModelInput(input: {
  shouldAttach: boolean;
  attachPendingUpdates: () => Promise<boolean>;
  prepareModelInput: () => Promise<void>;
}): Promise<boolean> {
  if (input.shouldAttach && !(await input.attachPendingUpdates())) return false;
  await input.prepareModelInput();
  return true;
}

/** History loads faster than this in nearly every turn; only slower loads get a visible phase. */
export const HISTORY_STARTUP_PHASE_VISIBLE_AFTER_MS = 1_000;

type HistoryStartupPhaseEvent = {
  type: "turn.startup.phase.started" | "turn.startup.phase.completed" | "turn.startup.phase.failed";
  payload: { phase: "history"; durationMs?: number };
};

/**
 * Loads the conversation history for the first model request and, when that
 * takes longer than `visibleAfterMs` (for example slow screenshot reads),
 * shows it as the `history` startup phase. A fast load publishes nothing, so
 * the common path adds no event and no timeline row.
 */
export async function prepareHistoryWithStartupPhase(input: {
  publish: (events: HistoryStartupPhaseEvent[]) => Promise<unknown>;
  prepare: () => Promise<void>;
  visibleAfterMs?: number;
}): Promise<void> {
  const startedAt = performance.now();
  const reveal: { published: Promise<unknown> | null } = { published: null };
  const timer = setTimeout(() => {
    reveal.published = input.publish([
      { type: "turn.startup.phase.started", payload: { phase: "history" } },
    ]);
    // Awaited below; this only keeps an early rejection from being unhandled.
    reveal.published.catch(() => undefined);
  }, input.visibleAfterMs ?? HISTORY_STARTUP_PHASE_VISIBLE_AFTER_MS);
  let outcome: "completed" | "failed" = "completed";
  try {
    await input.prepare();
  } catch (error) {
    outcome = "failed";
    throw error;
  } finally {
    clearTimeout(timer);
    if (reveal.published) {
      await reveal.published;
      await input.publish([
        {
          type:
            outcome === "completed" ? "turn.startup.phase.completed" : "turn.startup.phase.failed",
          payload: {
            phase: "history",
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          },
        },
      ]);
    }
  }
}

/** The stored rows one model input is built from, read together. */
function startModelInputReads(run: TurnStream) {
  const { input, db } = run.deps;
  const { workspaceId, sessionId } = input;
  return {
    discontinuity: new EarlyRead(() =>
      getSandboxRecoveryDiscontinuity(db, workspaceId, sessionId, "explicit_notice"),
    ).start(),
    systemUpdates: new EarlyRead(() =>
      listSessionSystemUpdatesForTurn(db, workspaceId, sessionId, run.activeTurnId),
    ).start(),
    history: new EarlyRead(() => loadActiveHistoryForTurn(db, workspaceId, sessionId)).start(),
    sandboxEnvelope: new EarlyRead(() =>
      getSandboxSessionEnvelope(db, workspaceId, sessionId),
    ).start(),
    toolFailures: new EarlyRead(() =>
      readToolFailureHistory(
        async (beforePosition, limit) =>
          await getSessionTurnHistoryPage(db, {
            workspaceId,
            sessionId,
            turnId: run.activeTurnId,
            limit,
            types: ["function_call", "function_call_result"],
            ...(beforePosition === undefined ? {} : { beforePosition }),
          }),
      ),
    ).start(),
  };
}

export async function prepareRunAttemptInput(run: TurnStream) {
  const {
    input,
    settings,
    db,
    runtime,
    observability,
    historySink,
    media,
    unavailableSandboxFilesNote,
    unavailableSandboxFileIds,
    runCredentialsNote,
    mcpAvailabilityNote,
    attendanceNote,
    offersAppActions,
    postsDecisionCards,
    unattended,
    fileAuthoritySubjectId,
    activeSandboxBackend,
    groupBoxBackend,
    largeSandboxGroupId,
    turnExecutionPolicy,
    turn,
    trigger,
    agent,
    promptEpoch,
    eventing,
    providerApi,
    generatedImageHistoryProjector,
    modelHistoryProjector,
    searchRecords,
    compactionModeOptions,
    recordingMediaContext,
  } = run.deps;

  const historyPreparationStartedAt = performance.now();
  let historyPreparationOutcome: "completed" | "failed" = "completed";
  let preparedHistoryCount: number | null = null;
  try {
    let reads = startModelInputReads(run);
    // The optional recovery reads are independent: they start together, and
    // the discontinuity read (the only one that can fail the turn) is still
    // awaited first.
    // Repeated each turn while the latest save is a reduced one; a turn
    // never fails because this optional notice could not be read.
    const reducedSaveRead = (async () =>
      await readSandboxReducedSave(db, input.workspaceId, input.sessionId))().catch(() => null);
    // A managed sandbox stopped (or lost) since the model's last output is
    // replaced from its saved /workspace: say so once, before the model
    // relies on anything outside it. Not for compaction maintenance, which
    // writes no model output. Optional: never fails a turn.
    const stopBackend = activeSandboxBackend ?? groupBoxBackend;
    const unseenStopRead =
      stopBackend !== "none" &&
      stopBackend !== "selfhosted" &&
      stopBackend !== "local" &&
      turn.source !== "compaction"
        ? (async () => await readUnseenSandboxStop(db, input.workspaceId, input.sessionId))().catch(
            (error: unknown) => {
              try {
                observability.warn?.("sandbox stop notice read failed", {
                  ...safeErrorDiagnostic(error),
                  origin: "worker",
                });
              } catch {
                // Diagnostics only.
              }
              return null;
            },
          )
        : null;
    // A chat that asked for a large sandbox but whose box is standard (the
    // large size was unavailable when the box was created) is told so once
    // per box; not while it works on a Connected Machine. Optional: never
    // fails a turn.
    const sandboxSizeRead =
      largeSandboxGroupId !== undefined &&
      turn.source !== "compaction" &&
      activeSandboxBackend !== "selfhosted"
        ? claimSandboxSizeFallbackNote(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId: largeSandboxGroupId,
          }).catch(() => false)
        : null;
    // A permanent recovery fact is repeated as a NEW turn-scoped notice. The
    // existing history stays byte-for-byte intact, including after retries;
    // the durable receipt restores the warning after compaction as well.
    // A verified restore's "restored from an older save" notice whose write
    // failed after the restore is delivered now, once. Never fails a turn.
    // It is rarely pending, so the stored rows are read beside it, and again
    // after one that was delivered: the input must include it.
    const restoreNoticeDelivered = await deliverPendingSandboxRestoreNotice(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    }).catch((error: unknown) => {
      // Still pending: a later turn or restore delivers it. The warning
      // itself must never fail the turn either.
      try {
        observability.warn?.("pending restore notice delivery failed", {
          ...safeErrorDiagnostic(error),
          origin: "worker",
        });
      } catch {
        // Diagnostics only.
      }
      return false;
    });
    if (restoreNoticeDelivered) reads = startModelInputReads(run);
    const workspaceRecoveryNote = await reads.discontinuity.take();
    const reducedSave = await reducedSaveRead;
    const workspaceSaveNote = reducedSave ? reducedWorkspaceSaveNote(reducedSave) : undefined;
    const unseenStop = unseenStopRead ? await unseenStopRead : null;
    const sandboxStopNote = unseenStop ? unseenSandboxStopNote(unseenStop) : undefined;
    const sandboxSizeNote =
      sandboxSizeRead && (await sandboxSizeRead) ? STANDARD_SIZE_SANDBOX_NOTE : undefined;
    const prepared = await turnInput(db, runtime, agent, trigger, {
      turnId: run.activeTurnId,
      fileAuthority: {
        accountId: input.accountId,
        subjectId: fileAuthoritySubjectId,
      },
      recovering: turnExecutionInterrupted(turn),
      ...(workspaceRecoveryNote ? { workspaceRecoveryNote } : {}),
      ...(workspaceSaveNote ? { workspaceSaveNote } : {}),
      ...(sandboxStopNote ? { sandboxStopNote } : {}),
      ...(sandboxSizeNote ? { sandboxSizeNote } : {}),
      programmaticApprovalAcknowledged: run.programmaticApprovalAcknowledged,
      ...(run.codemodeContinuationNote
        ? { codemodeContinuationNote: run.codemodeContinuationNote }
        : {}),
      ...(unavailableSandboxFilesNote ? { unavailableSandboxFilesNote } : {}),
      unavailableSandboxFileIds,
      ...(runCredentialsNote ? { runCredentialsNote } : {}),
      ...(mcpAvailabilityNote ? { mcpAvailabilityNote } : {}),
      ...(attendanceNote ? { attendanceNote } : {}),
      // Not for compaction maintenance, whose summary no turn note may join.
      ...(turn.source !== "compaction"
        ? {
            permissionMode: {
              offersAppActions,
              mode: async () => {
                // The line only informs the model; the calls are checked anyway.
                const mode = await resolveSessionPermissionMode(db, {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  turnId: run.activeTurnId,
                }).catch((error: unknown) => {
                  observability.warn("session permission mode could not be read", {
                    ...safeErrorDiagnostic(error),
                    origin: "worker",
                  });
                  return undefined;
                });
                return mode === "approvals" && unattended ? "nobody_confirms" : mode;
              },
            },
            ...(postsDecisionCards
              ? {
                  // The line only informs the model, so a failed read says nothing.
                  waitingCards: async (writtenAt: string) =>
                    await readWaitingCards(db, {
                      workspaceId: input.workspaceId,
                      sessionId: input.sessionId,
                      turnId: run.activeTurnId,
                      writtenAt,
                    }).catch((error: unknown) => {
                      observability.warn("waiting decision cards could not be read", {
                        ...safeErrorDiagnostic(error),
                        origin: "worker",
                      });
                      return [];
                    }),
                }
              : {}),
          }
        : {}),
      mountedFileResources: turn.resources.filter((resource) => resource.kind === "file"),
      toolOutputTruncationTokens: await replayedToolOutputTruncationTokens(
        eventing.modelRunSettings.modelToolOutputTruncationTokens,
        promptEpoch,
      ),
      providerApi,
      ...(compactionModeOptions.isCodexSubscriptionTurn !== true
        ? { omitRemoteCompactionItems: true }
        : {}),
      ...(settings.subscriptionCrossProviderFailoverEnabled &&
      compactionModeOptions.codexCompactionMode === "portable" &&
      turnExecutionPolicy.credentialRestriction === undefined
        ? { servingProviderId: turnExecutionPolicy.providerId }
        : {}),
      loadActiveHistory: () => reads.history.take(),
      loadSystemUpdates: () => reads.systemUpdates.take(),
      loadSandboxEnvelope: () => reads.sandboxEnvelope.take(),
      projectCanonicalHistory: generatedImageHistoryProjector,
      materializeModelHistory: media.materializeScreenshotHistory,
      projectModelHistory: modelHistoryProjector,
      searchRecords,
      ...(recordingMediaContext ? { recordingMediaContext } : {}),
      onPreparationPhase: (measurement) => {
        recordTurnStartupPhase(observability, {
          phase: `history_${measurement.phase}`,
          provider: turnExecutionPolicy.providerId,
          backend: activeSandboxBackend ?? groupBoxBackend,
          outcome: measurement.outcome,
          durationSeconds: measurement.durationSeconds,
        });
      },
    });
    run.runInput = prepared.input;
    // A retried or resumed attempt keeps the turn's failed tool calls
    // (tool-failure-loop-guard.ts), read back far enough to cover every
    // response the guard still counts. Replayed once per attempt; optional:
    // a failed read, or its warning, only loses the earlier counts.
    await (async () => seedToolFailureLoopGuard(agent, await reads.toolFailures.take()))().catch(
      (error: unknown) => {
        try {
          observability.warn("tool failure history read failed", {
            ...safeErrorDiagnostic(error),
            origin: "worker",
          });
        } catch {
          // Diagnostics only.
        }
      },
    );
    historySink.providerArtifactCandidates = prepared.providerArtifactCandidates;
    historySink.seedHistoryFootprint(prepared.historyFootprint, prepared.historyRecovery);
    if (prepared.historyRecovery) {
      observability.warn("active history exceeds the materialization guard; compacting", {
        sessionId: input.sessionId,
        turnId: run.activeTurnId,
        ...prepared.historyRecovery,
      });
    }
    // Slice index = the length of the model-facing (active) history this turn
    // is seeded from; new items beyond it (the trigger message + this turn's
    // generated items) are the ones to persist. After a compaction this is the
    // short [summary, ...tail] active set, NOT the total row count. The
    // absolute write position is tracked separately (next whole number past
    // the max existing position) because the fractional summary row means
    // total rows no longer equal max(position)+1. Pre-compaction both reduce to
    // the old total-count value, so the common path is unchanged.
    //
    // CRITICAL: seed from the structurally repaired active-row length, not the raw active
    // count. `prepareRunInput` builds `state.history` from
    // `sanitizeHistoryItemsForModel(activeRows)`, so when sanitization drops K
    // rows (a legacy orphan/dangling pair), the in-memory history this turn
    // starts from is K shorter than the raw row count. The reconcile slices the
    // repaired `state.history` off `historySink.persistedHistoryCount`; seeding it from
    // the raw count (K too high) skips K genuinely-new items, and a
    // `function_call` left in that skipped region can later have its
    // `function_call_result` persisted alone — the orphan that 400s on replay
    // and bricks the session (issue-61). The repaired seed is already
    // orphan-free, so it is a stable prefix of the re-sanitized history and the
    // slice begins exactly at the first genuinely-new item.
    // prepareInput already sanitized the exact durable prefix represented
    // by state.history. Carry its count forward instead of loading and
    // retaining the full active transcript a second time beside runInput.
    historySink.seedHistory(prepared.input.input, prepared.persistedHistoryCount);
    preparedHistoryCount = prepared.persistedHistoryCount;
    const historyPositionStartedAt = performance.now();
    let historyPositionOutcome: "completed" | "failed" = "completed";
    try {
      historySink.nextHistoryPosition = await nextSessionHistoryPosition(
        db,
        input.workspaceId,
        input.sessionId,
      );
    } catch (error) {
      historyPositionOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "history_position_load",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: historyPositionOutcome,
        durationSeconds: (performance.now() - historyPositionStartedAt) / 1_000,
      });
    }
  } catch (error) {
    historyPreparationOutcome = "failed";
    throw error;
  } finally {
    recordTurnStartupPhase(observability, {
      phase: "history_preparation",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: historyPreparationOutcome,
      durationSeconds: (performance.now() - historyPreparationStartedAt) / 1_000,
      count: preparedHistoryCount,
    });
  }
}
