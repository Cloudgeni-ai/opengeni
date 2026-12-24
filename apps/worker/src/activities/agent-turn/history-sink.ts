import { markEventLoopStep } from "@opengeni/observability";
import {
  activeSessionHistoryCompactionPressure,
  addActiveSessionHistoryFootprint,
  appendSessionHistoryItems,
  appendSessionHistoryItemsInTransaction,
  toolResultCallId,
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
import { historyFailureCause, safeErrorDiagnostic } from "./errors/diagnostics";
import {
  historyRowsToAppend,
  isModelOrToolProgressHistoryItem,
  isProviderSettledHostedCall,
} from "./history";
import { runMandatoryHistoryPersistenceStep } from "./quiescence";
import type { TurnMediaArtifacts } from "./media-artifacts";
import { HistoryPrefixGuard } from "./history-prefix";

export type TurnHistorySinkDeps = {
  db: SharedActivityServices["db"];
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
  /**
   * The SDK run items of the model response this checkpoint commits with
   * (`persist` carries its usage and events). A response that settles no
   * call of ours (a reply: messages, reasoning and provider-settled hosted
   * calls) commits its history items in that same write, although the SDK
   * adds them to its history only after it.
   */
  responseItems?: readonly unknown[] | null;
};

// A response of only these items leaves no tool call for us to settle: the
// SDK history the run reaches next is the current one followed by them. A
// provider-hosted call (web search, image generation) qualifies once the
// provider settled it: its call and result are one item, nothing to pair.
const REPLY_ITEM_TYPES = new Set(["message_output_item", "reasoning_item"]);

/** Whether a model response's item is complete without a result of ours. */
export function isReplyItem(item: unknown): item is object {
  if (!item || typeof item !== "object") return false;
  const { type, rawItem } = item as { type?: unknown; rawItem?: unknown };
  if (REPLY_ITEM_TYPES.has(String(type))) return true;
  return type === "tool_call_item" && isProviderSettledHostedCall(rawItem);
}

function replyItems(items: readonly unknown[] | null | undefined): object[] {
  if (!items?.length) return [];
  const objects = items.filter(isReplyItem);
  return objects.length === items.length ? objects : [];
}

/**
 * `state.history` as the SDK will compute it once it has added `items` to
 * its generated items: the SDK's own getter, evaluated over a view whose
 * generated items end with the ones it does not hold yet. Items it already
 * holds are not added again. Null when the state has no generated items.
 */
function sdkHistoryWith(
  state: object,
  items: readonly object[],
): { history: unknown; missing: object[] } | null {
  const generated = (state as { _generatedItems?: unknown })._generatedItems;
  if (!Array.isArray(generated)) return null;
  const missing = items.filter((item) => !generated.includes(item));
  if (missing.length === 0) return { history: (state as { history?: unknown }).history, missing };
  const view = Object.create(state, {
    _generatedItems: { value: [...generated, ...missing] },
  }) as { history?: unknown };
  return { history: view.history, missing };
}

/**
 * Dual-write of conversation truth (issue #35): completed items are reconciled
 * into session_history_items after every model response and at every turn-end
 * path (idempotent on position), and the sandbox recovery envelope is upserted
 * alongside. Provider dispatch and settlement require durable persistence;
 * the prefix guard rejects SDK history removal/reordering before slicing.
 *
 * Orphaned-tool-output guard: `stream.state.history` is NOT a plain
 * append-only array — it is a computed getter
 * (`getTurnInput(originalInput, generatedItems)`) that runs the SDK's
 * `dropOrphanToolCalls` on every access, so a `function_call` with no settling
 * result yet is transiently ABSENT from history and a later reconcile sees a
 * DIFFERENT, shorter/reordered list. A blind length watermark with
 * onConflictDoNothing-on-position then freezes the first shape of a position
 * and can persist a `function_call_result` at a tail position while its
 * `function_call` was pruned away in an earlier slice and never written — the
 * orphan that bricks the session. We defend against it at the stream boundary
 * with the turn-scoped pending-tool ledger. A partial parallel batch records
 * raw results but does not call this reconciler. Once every registered call has
 * a result, the SDK history is stable and this scalar append watermark is valid
 * again. The sanitizer remains the final call/result pairing guard for every
 * other reconcile.
 *
 * A reply commits ahead of the SDK. The response's `agent.message.completed`
 * commits with its usage, and the SDK adds the response's items to its
 * history only after that commit. Their history rows commit in the same write
 * (`responseItems`), so a reply is never shown without being in history. Until
 * the SDK holds those items, every checkpoint reads history with them.
 */
export class TurnHistorySink {
  private readonly prefix = new HistoryPrefixGuard();
  private checkpointTail: Promise<void> = Promise.resolve();
  // Reply items this sink made durable before the SDK added them to the
  // state's history (see `responseItems`), for that state only.
  private aheadOfSdk: { state: object; items: object[] } | null = null;
  // Serialized form of the envelope this sink last made durable. This sink is
  // the envelope's only writer, and reconcile runs at every model-call and
  // turn boundary, so an unchanged envelope needs no further write.
  private persistedEnvelope: string | null = null;
  // Completed calls whose receipts a history write may not have cleared yet.
  // The database clears a receipt only once the call and its result are both
  // in the turn's history, and a checkpoint can name a call before the SDK
  // history holds its pair (a native tool search completes first). Every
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
      const state = stream.state as object;
      const carried = this.aheadOfSdk?.state === state ? this.aheadOfSdk.items : [];
      const reply = replyItems(options.persist ? options.responseItems : null);
      const ahead = [...carried, ...reply.filter((item) => !carried.includes(item))];
      const withAhead = ahead.length > 0 ? sdkHistoryWith(state, ahead) : null;
      const rawHistory = withAhead
        ? withAhead.history
        : (stream.state as { history?: unknown[] }).history;
      // Without generated items the reply cannot be placed: it commits later.
      if (!withAhead) this.aheadOfSdk = null;
      if (Array.isArray(rawHistory)) {
        const typedHistory = rawHistory as Array<Record<string, unknown>>;
        const verifiedKeys = this.prefix.verify(
          typedHistory,
          this.deps.getModelRunSettings().modelToolOutputTruncationTokens,
        );
        await media.retainNativeGeneratedImagesFromHistory(typedHistory);
        const durableHistory = compactGeneratedImageHistory(
          compactRetainedScreenshotHistory(typedHistory, media.retainedScreenshotReceiptsByCallId),
          media.generatedImageReceiptsByProviderItemId,
        );
        const { rows, nextWatermark, nextPosition } = historyRowsToAppend(
          durableHistory,
          this.persistedHistoryCount,
          this.nextHistoryPosition,
          this.deps.getModelRunSettings().modelToolOutputTruncationTokens,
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
              modelToolOutputTruncationTokens:
                this.deps.getModelRunSettings().modelToolOutputTruncationTokens,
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
          this.prefix.acknowledge(verifiedKeys, nextWatermark);
          this.persistedHistoryCount = nextWatermark;
          this.nextHistoryPosition = nextPosition;
          if (withAhead) {
            this.aheadOfSdk = withAhead.missing.length ? { state, items: withAhead.missing } : null;
          }
        }
        if (writes) this.retireSettledCompletedToolCallIds(durableHistory, completedToolCallIds);
      } else if (options.requireDurable) {
        throw new Error(
          "SDK conversation history is unavailable at a mandatory persistence boundary",
        );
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
      console.error("session history persistence failed", {
        ...safeErrorDiagnostic(persistError),
        ...historyFailureCause(persistError),
      });
      if (options.requireDurable) throw persistError;
    }
  };

  /**
   * After an accepted write that carried `carried`, stop carrying the calls
   * whose result is in the durable history: that write (or an earlier one that
   * also carried them) made their pair durable and cleared their receipts.
   */
  private retireSettledCompletedToolCallIds(
    durableHistory: ReadonlyArray<Record<string, unknown>>,
    carried: readonly string[],
  ) {
    const open = new Set(carried);
    for (let index = this.persistedHistoryCount - 1; index >= 0 && open.size > 0; index -= 1) {
      const item = durableHistory[index];
      const callId = item ? toolResultCallId(item) : null;
      if (callId === null || !open.delete(callId)) continue;
      this.unsettledCompletedToolCallIds.delete(callId);
    }
  }
}

export function createTurnHistorySink(deps: TurnHistorySinkDeps): TurnHistorySink {
  return new TurnHistorySink(deps);
}
