import { toolResultCallId } from "@opengeni/db";
import { repairHistoryProtocolItems, type UsedCallIds } from "@opengeni/runtime";

type HistoryItem = Record<string, unknown>;

/**
 * What a run's conversation has gained since it was last saved.
 *
 * The run only adds to its conversation, and it adds a call together with its
 * result. So each item is looked at once, when it is new, and the pairing rules
 * give the same answer then as they would over the whole conversation later.
 */
export class UnsavedHistory {
  /** Items of the run's conversation that were looked at. */
  private seenCount = 0;
  private readonly usedCallIds: UsedCallIds = new Map();
  private readonly settledCallIds = new Set<string>();
  private unsaved: HistoryItem[] = [];

  /** Starts with a run's input, of which the first `savedCount` items are saved. */
  constructor(input: readonly HistoryItem[] = [], savedCount = 0) {
    this.collect(input);
    this.unsaved = this.unsaved.slice(savedCount);
  }

  /** Every item of the conversation that still has to be saved. */
  collect(conversation: readonly HistoryItem[]): HistoryItem[] {
    const added = repairHistoryProtocolItems(conversation.slice(this.seenCount), this.usedCallIds);
    this.seenCount = conversation.length;
    for (const item of added) {
      const callId = toolResultCallId(item);
      if (callId !== null) this.settledCallIds.add(callId);
    }
    this.unsaved.push(...added);
    return this.unsaved;
  }

  /** Every item collected so far is saved. */
  markSaved(): void {
    this.unsaved = [];
  }

  /** Whether the conversation holds this call's result. */
  hasResult(callId: string): boolean {
    return this.settledCallIds.has(callId);
  }
}
