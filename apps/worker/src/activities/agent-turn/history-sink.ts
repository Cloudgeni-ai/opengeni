import { markEventLoopStep } from "@opengeni/observability";
import {
  activeSessionHistoryCompactionPressure,
  addActiveSessionHistoryFootprint,
  appendSessionHistoryItems,
  appendSessionHistoryItemsInTransaction,
  upsertSandboxSessionEnvelope,
  type ActiveSessionHistoryFootprint,
  type ActiveSessionHistoryRecovery,
  type SessionEventMutation,
} from "@opengeni/db";
import {
  sandboxStateEntryFromRunState,
  type HistoryFootprintCompactionSignal,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { sandboxManifestEnvironmentNamePredicate, type Settings } from "@opengeni/config";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import type { SharedActivityServices } from "../types";
import { compactGeneratedImageHistory } from "../generated-images";
import { compactRetainedScreenshotHistory } from "../retained-screenshots/run-state";
import type { turnInput } from "../run-input";
import {
  recordSavedHistoryChanged,
  recordSavedHistoryChecked,
} from "../../observability-metrics/saved-history";
import { safeErrorDiagnostic } from "./errors/diagnostics";
import { historyRows, isModelOrToolProgressHistoryItem } from "./history";
import { runMandatoryHistoryPersistenceStep } from "./quiescence";
import type { TurnMediaArtifacts } from "./media-artifacts";
import { HistoryPrefixGuard, SavedHistoryChangedError } from "./history-prefix";
import { UnsavedHistory } from "./unsaved-history";

export type TurnHistorySinkDeps = {
  db: SharedActivityServices["db"];
  observability: Pick<SharedActivityServices["observability"], "warn" | "incrementCounter">;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  media: TurnMediaArtifacts;
  getTurnId: () => string | undefined;
  getStream: () => Awaited<ReturnType<OpenGeniRuntime["runStream"]>> | undefined;
  getModelRunSettings: () => Settings;
  getExecutionGeneration: () => number;
};

type HistoryCheckpointOptions = {
  skipInputOnlyRows?: boolean;
  requireDurable?: boolean;
  completedToolCallIds?: string[];
  /** Commit the prepared history with a structural event's existing write fence. */
  persist?: (history: SessionEventMutation<"event">) => Promise<boolean>;
};

/**
 * Saves the run's conversation (issue #35): what it gained goes into
 * session_history_items after every model response and at every turn-end path,
 * and the sandbox recovery envelope is upserted alongside. Provider dispatch and
 * settlement require the save to succeed.
 *
 * The run only ever adds to its conversation, and adds a response as one unit
 * (`RunState.addResponse`): an answer before its items are announced, so the save
 * that carries its usage and shows it finds it there; a response with calls once
 * every call has its result. Until then its calls are safe in the turn's pending
 * tool ledger, never in the history, where a call without a result would make
 * every later request invalid.
 *
 * The prefix guard still compares the whole conversation with what was saved, and
 * refuses to save anything after a difference.
 */
export class TurnHistorySink {
  private readonly prefix = new HistoryPrefixGuard();
  private countedCheck = false;
  private countedChange = false;
  private checkpointTail: Promise<void> = Promise.resolve();
  private unsaved = new UnsavedHistory();
  // Serialized form of the envelope this sink last made durable. This sink is
  // the envelope's only writer, and reconcile runs at every model-call and
  // turn boundary, so an unchanged envelope needs no further write.
  private persistedEnvelope: string | null = null;
  // Completed calls whose receipts a history write may not have cleared yet.
  // The database clears a receipt only once the call and its result are both
  // in the turn's history, and a checkpoint can name a call before the
  // conversation holds its pair (a native tool search completes first). Every
  // history write carries these IDs until one makes the result durable, so the
  // write that adds the pair also retires the receipt.
  private readonly unsettledCompletedToolCallIds = new Set<string>();

  seedHistory(input: string | readonly unknown[] | { readonly history: unknown[] }, count: number) {
    const items =
      typeof input === "string" && count === 0
        ? []
        : Array.isArray(input)
          ? input
          : (input as { history?: unknown[] })?.history;
    if (!Array.isArray(items)) throw new Error("Conversation history seed is unavailable");
    this.unsaved = new UnsavedHistory(items, count);
    this.prefix.seed(
      items as Array<Record<string, unknown>>,
      count,
      this.deps.getModelRunSettings().modelToolOutputTruncationTokens,
    );
    this.persistedHistoryCount = count;
  }
  persistedHistoryCount = 0;
  nextHistoryPosition = 0;
  /**
   * Stored active-history footprint: measured by the read that prepared this
   * attempt's input, plus every row this sink has appended since, as measured
   * by PostgreSQL on insert. Rows written by other writers are picked up at
   * the next preparation.
   */
  private historyFootprint: ActiveSessionHistoryFootprint | null = null;
  private historyRecovery: ActiveSessionHistoryRecovery | null = null;

  seedHistoryFootprint(
    footprint: ActiveSessionHistoryFootprint,
    recovery: ActiveSessionHistoryRecovery | null,
  ) {
    this.historyFootprint = footprint;
    this.historyRecovery = recovery;
  }

  /**
   * The stored-size compaction signal for the next model request, or null. A
   * bounded recovery view must never reach ordinary inference, so it always
   * signals.
   */
  historyFootprintCompactionSignal = (): HistoryFootprintCompactionSignal | null => {
    if (this.historyRecovery) {
      return {
        dimension: this.historyRecovery.limitKind,
        actual: this.historyRecovery.actual,
        threshold: this.historyRecovery.maximum,
        exceeded: true,
      };
    }
    const pressure = this.historyFootprint
      ? activeSessionHistoryCompactionPressure(this.historyFootprint)
      : null;
    return pressure
      ? {
          dimension: pressure.limitKind,
          actual: pressure.actual,
          threshold: pressure.threshold,
          ...(pressure.exceeded ? { exceeded: true } : {}),
        }
      : null;
  };

  private recordAppendedFootprint = (delta: ActiveSessionHistoryFootprint) => {
    if (this.historyFootprint) {
      this.historyFootprint = addActiveSessionHistoryFootprint(this.historyFootprint, delta);
    }
  };
  providerArtifactCandidates: Awaited<ReturnType<typeof turnInput>>["providerArtifactCandidates"] =
    {
      knownHistoryItemIds: [],
      historyItemIds: [],
    };

  constructor(private readonly deps: TurnHistorySinkDeps) {}

  reconcileConversationTruth = (options: HistoryCheckpointOptions = {}): Promise<void> => {
    markEventLoopStep("history checkpoint");
    // The provider loop and the stream consumer checkpoint independently.
    // Serialize the complete read/write/acknowledgment boundary, not just the
    // database write: each caller must read history against the latest durable
    // watermark. Keep each caller's durability policy and rejection intact.
    const checkpoint = this.checkpointTail.then(() => this.reconcile(options));
    this.checkpointTail = checkpoint.catch(() => {});
    return checkpoint;
  };

  /** Compares the conversation with what is saved, and counts each turn attempt once. */
  private verifySavedItems(
    conversation: Array<Record<string, unknown>>,
    toolOutputTruncationTokens: number,
    turnId: string,
  ): void {
    const { observability, workspaceId, sessionId } = this.deps;
    if (!this.countedCheck) {
      this.countedCheck = true;
      recordSavedHistoryChecked(observability);
    }
    try {
      this.prefix.verify(conversation, toolOutputTruncationTokens);
    } catch (error) {
      if (error instanceof SavedHistoryChangedError && !this.countedChange) {
        this.countedChange = true;
        recordSavedHistoryChanged(observability, { workspaceId, sessionId, turnId }, error);
      }
      throw error;
    }
  }

  private reconcile = async (options: HistoryCheckpointOptions) => {
    const { media } = this.deps;
    for (const callId of options.completedToolCallIds ?? []) {
      this.unsettledCompletedToolCallIds.add(callId);
    }
    const stream = this.deps.getStream();
    const turnId = this.deps.getTurnId();
    if (!stream || !turnId) {
      return;
    }
    const durableTurnId = turnId;
    let persistenceAttempted = false;
    try {
      const conversation = (stream.state as { history?: unknown }).history;
      if (Array.isArray(conversation)) {
        const toolOutputTruncationTokens =
          this.deps.getModelRunSettings().modelToolOutputTruncationTokens;
        this.verifySavedItems(conversation, toolOutputTruncationTokens, durableTurnId);
        const unsaved = [...this.unsaved.collect(conversation)];
        const identities = this.prefix.identify(unsaved, toolOutputTruncationTokens);
        await media.retainNativeGeneratedImagesFromHistory(unsaved);
        const rows = historyRows(
          compactGeneratedImageHistory(
            compactRetainedScreenshotHistory(unsaved, media.retainedScreenshotReceiptsByCallId),
            media.generatedImageReceiptsByProviderItemId,
          ),
          {
            savedCount: this.persistedHistoryCount,
            firstPosition: this.nextHistoryPosition,
            toolOutputTruncationTokens,
          },
        );
        const hasModelOrToolProgress = rows.some((row) =>
          isModelOrToolProgressHistoryItem(row.item),
        );
        const shouldAppendRows =
          rows.length > 0 && (!options.skipInputOnlyRows || hasModelOrToolProgress);
        let checkpointAccepted = true;
        const completedToolCallIds = [...this.unsettledCompletedToolCallIds];
        const writes =
          shouldAppendRows || Boolean(options.completedToolCallIds?.length) || !!options.persist;
        if (writes) {
          await runMandatoryHistoryPersistenceStep("history_append", async () => {
            const input = {
              accountId: this.deps.accountId,
              workspaceId: this.deps.workspaceId,
              sessionId: this.deps.sessionId,
              turnId: durableTurnId,
              expectedExecutionGeneration: this.deps.getExecutionGeneration(),
              expectedAttemptId: this.deps.attemptId,
              modelToolOutputTruncationTokens: toolOutputTruncationTokens,
              items: shouldAppendRows ? rows : [],
              ...(completedToolCallIds.length ? { completedToolCallIds } : {}),
            };
            let delta: ActiveSessionHistoryFootprint | null = null;
            let historyFailure: unknown;
            let appended: boolean;
            if (options.persist) {
              persistenceAttempted = true;
              appended = await options.persist(async (tx, fence) => {
                delta = null;
                historyFailure = undefined;
                if (!fence.allowed)
                  throw new TurnAttemptFencedError(
                    "turn execution generation was fenced while saving conversation history",
                  );
                try {
                  // The already-incurred result/usage must survive a history
                  // SQL failure, exactly as the formerly separate commits did.
                  delta =
                    input.items.length || input.completedToolCallIds?.length
                      ? await tx.transaction((historyTx) =>
                          appendSessionHistoryItemsInTransaction(historyTx, input, fence),
                        )
                      : { jsonBytes: 0, rows: 0, jsonNodes: 0, jsonProperties: 0 };
                } catch (error) {
                  historyFailure = error;
                }
                return true;
              });
            } else {
              appended = await appendSessionHistoryItems(this.deps.db, {
                ...input,
                onAppendedFootprint: this.recordAppendedFootprint,
              });
            }
            if (appended && historyFailure) throw historyFailure;
            if (options.persist && !appended) checkpointAccepted = false;
            else if (delta) this.recordAppendedFootprint(delta);
            if (!appended && !options.persist) {
              throw new TurnAttemptFencedError(
                "turn execution generation was fenced while saving conversation history",
              );
            }
          });
        }
        // A duplicate response or lost authority can commit its audit without
        // applying this history. Never advance the durable watermark for it.
        if (!checkpointAccepted) return;
        if (shouldAppendRows || !options.skipInputOnlyRows) {
          this.unsaved.markSaved();
          this.prefix.acknowledge(identities);
          this.persistedHistoryCount += identities.length;
          this.nextHistoryPosition += rows.length;
        }
        if (writes) {
          // That write, or an earlier one that also carried them, made their
          // pairs durable and cleared their receipts.
          for (const callId of completedToolCallIds) {
            if (this.unsaved.hasResult(callId)) this.unsettledCompletedToolCallIds.delete(callId);
          }
        }
      } else if (options.requireDurable) {
        throw new Error("Conversation history is unavailable at a mandatory persistence boundary");
      }
      // W1 defensive strip: persist deployment-constant env names only. Built
      // lazily: only an envelope that carries env needs the settings lookup.
      let keepEnvironmentName: ((name: string) => boolean) | undefined;
      const envelope = sandboxStateEntryFromRunState(stream.state, {
        keepEnvironmentName: (name) =>
          (keepEnvironmentName ??= sandboxManifestEnvironmentNamePredicate(
            this.deps.getModelRunSettings(),
          ))(name),
      });
      if (envelope) {
        const serialized = JSON.stringify(envelope);
        if (serialized !== this.persistedEnvelope) {
          await runMandatoryHistoryPersistenceStep("sandbox_envelope", () =>
            upsertSandboxSessionEnvelope(this.deps.db, {
              accountId: this.deps.accountId,
              workspaceId: this.deps.workspaceId,
              sessionId: this.deps.sessionId,
              envelope,
            }),
          );
          this.persistedEnvelope = serialized;
        }
      }
    } catch (persistError) {
      if (options.persist && !persistenceAttempted) {
        // Prefix validation or media preparation can fail before there is a
        // history transaction. Retain the exact result/audit without advancing
        // this sink, then surface the original history failure.
        await options.persist(async () => true);
      }
      console.error("session history persistence failed", safeErrorDiagnostic(persistError));
      if (options.requireDurable) throw persistError;
    }
  };
}

export function createTurnHistorySink(deps: TurnHistorySinkDeps): TurnHistorySink {
  return new TurnHistorySink(deps);
}
