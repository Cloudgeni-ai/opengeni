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

export { personalInstructionChangeText } from "@opengeni/contracts";
