import { PersonalInstructionAgentReceipt } from "@opengeni/contracts";
import type { SessionEvent } from "@opengeni/sdk";

function receiptFromOutput(value: unknown, depth = 0): PersonalInstructionAgentReceipt | null {
  if (depth > 4) return null;
  if (typeof value === "string") {
    try {
      return receiptFromOutput(JSON.parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const output = value as Record<string, unknown>;
  if (output.isError === true) return null;
  const receipt = PersonalInstructionAgentReceipt.safeParse(output);
  if (receipt.success) return receipt.data;
  if (output.structuredContent) return receiptFromOutput(output.structuredContent, depth + 1);
  if (Array.isArray(output.content)) {
    for (const block of output.content) {
      if (block?.type !== "text") continue;
      const parsed = receiptFromOutput(block.text, depth + 1);
      if (parsed) return parsed;
    }
  }
  return null;
}

export type SessionPersonalInstructionReceipt = {
  revisionId: string;
  /** Saved in the chat's latest turn (its Undo card shows until the next one). */
  latestTurn: boolean;
};

/**
 * Personal instruction changes the agent saved in this chat. Receipts are
 * discovery hints only: the card reads the change's state from the API, which
 * answers only the person whose instructions they are.
 */
export function sessionPersonalInstructionReceipts(
  events: readonly SessionEvent[],
): SessionPersonalInstructionReceipt[] {
  let latestTurnStart = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === "turn.started") {
      latestTurnStart = index;
      break;
    }
  }
  const receipts = new Map<string, SessionPersonalInstructionReceipt>();
  events.forEach((event, index) => {
    if (event.type !== "agent.toolCall.output") return;
    if (!event.payload || typeof event.payload !== "object") return;
    const receipt = receiptFromOutput((event.payload as Record<string, unknown>).output);
    if (!receipt) return;
    receipts.set(receipt.revisionId, {
      revisionId: receipt.revisionId,
      latestTurn: index > latestTurnStart,
    });
  });
  return [...receipts.values()];
}

/** What a change added and removed, for its one-line receipt. */
export function personalInstructionChangeText(
  previous: string,
  next: string,
): { added: string; removed: string } {
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start])
    start += 1;
  let end = 0;
  while (
    end < previous.length - start &&
    end < next.length - start &&
    previous[previous.length - 1 - end] === next[next.length - 1 - end]
  )
    end += 1;
  // Whole lines read better than a changed fragment.
  // A pure append or prepend keeps its exact boundaries.
  if (start < previous.length && start < next.length)
    start = Math.max(0, previous.lastIndexOf("\n", start - 1) + 1);
  const tail = (text: string) => {
    const from = text.length - end;
    if (end === 0 || from <= start) return from;
    const newline = text.indexOf("\n", from);
    return newline < 0 ? text.length : newline;
  };
  return {
    added: next.slice(start, Math.max(start, tail(next))).trim(),
    removed: previous.slice(start, Math.max(start, tail(previous))).trim(),
  };
}
