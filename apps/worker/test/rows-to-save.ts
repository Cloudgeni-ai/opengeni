import { DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import { historyRows } from "../src/activities/agent-turn/history";
import { UnsavedHistory } from "../src/activities/agent-turn/unsaved-history";

/** The rows that save a whole conversation of which the first `savedCount` items are saved. */
export function rowsToSave(
  conversation: Array<Record<string, unknown>>,
  savedCount: number,
  firstPosition = savedCount,
  toolOutputTruncationTokens = DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
) {
  const unsaved = new UnsavedHistory(conversation, savedCount).collect(conversation);
  const rows = historyRows(unsaved, { savedCount, firstPosition, toolOutputTruncationTokens });
  return {
    rows,
    savedCount: savedCount + unsaved.length,
    nextPosition: firstPosition + rows.length,
  };
}
