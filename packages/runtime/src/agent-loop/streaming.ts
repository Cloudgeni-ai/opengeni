import {
  RunCompactionItem,
  RunItemStreamEvent,
  RunMessageOutputItem,
  RunReasoningItem,
  RunToolApprovalItem,
  RunToolCallItem,
  RunToolCallOutputItem,
  RunToolSearchCallItem,
  RunToolSearchOutputItem,
  type RunItem,
} from "@openai/agents-core";
import { logger, type RunItemStreamEventName } from "@openai/agents-core/internal";
import type { StreamedRunResult } from "./result";

function getRunItemStreamEventName(item: RunItem): RunItemStreamEventName | undefined {
  if (item instanceof RunMessageOutputItem) {
    return "message_output_created";
  }
  // tool_search uses dedicated run items because its payload shape and
  // downstream UI correlation differ from generic tool call/output events.
  if (item instanceof RunToolSearchCallItem) {
    return "tool_search_called";
  }
  if (item instanceof RunToolSearchOutputItem) {
    return "tool_search_output_created";
  }
  if (item instanceof RunToolCallItem) {
    return "tool_called";
  }
  if (item instanceof RunToolCallOutputItem) {
    return "tool_output";
  }
  if (item instanceof RunReasoningItem) {
    return "reasoning_item_created";
  }
  if (item instanceof RunCompactionItem) {
    return "compaction_item_created";
  }
  if (item instanceof RunToolApprovalItem) {
    return "tool_approval_requested";
  }
  return undefined;
}

export function streamRunItems(result: StreamedRunResult, items: Iterable<RunItem>): void {
  for (const item of items) {
    const name = getRunItemStreamEventName(item);
    if (name) {
      result._addItem(new RunItemStreamEvent(name, item));
    } else {
      logger.warn("Unknown item type. Item data is redacted.");
    }
  }
}
