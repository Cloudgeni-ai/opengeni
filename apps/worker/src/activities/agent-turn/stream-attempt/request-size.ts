import { type HistoryImageNote, noteHistoryImages } from "@opengeni/db";
import type { AnthropicRequestSizeError } from "@opengeni/runtime";
import {
  olderImageRowsToNote,
  unseenImageRowsToNote,
} from "../../retained-screenshots/request-size-notes";
import { loadActiveHistoryForTurn } from "../../run-input";
import { TurnAttemptFencedError } from "../../turn-attempt-fenced";
import type { TurnStream } from "./turn-stream";

/**
 * Make room in a request that is too large in bytes by sending images as notes
 * instead, without touching a word of the history. Older images go first, by
 * the same rule a turn applies at its start. Images the model hasn't seen go
 * only when their step alone doesn't fit, or when a checkpoint
 * (`after_checkpoint`) didn't make enough room. The notes are stored on the
 * rows, so every later request, also after a restart, is built the same way.
 * True when at least one more result was noted; since a note is never taken
 * back, repeated recoveries always end.
 */
export async function makeRoomWithImageNotes(
  run: TurnStream,
  error: AnthropicRequestSizeError,
  when: "before_checkpoint" | "after_checkpoint",
): Promise<boolean> {
  const { db, input, attempt, observability } = run.deps;
  const { items: rows } = await loadActiveHistoryForTurn(db, input.workspaceId, input.sessionId);
  const older = when === "before_checkpoint" ? olderImageRowsToNote(rows) : [];
  const note: HistoryImageNote = older.length > 0 ? "older" : "too_large";
  const rowIds = older.length > 0 ? older : unseenImageRowsToNote(rows, error, when);
  if (rowIds.length === 0) return false;
  const noted = await noteHistoryImages(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: run.activeTurnId!,
      executionGeneration: attempt.executionGeneration,
      attemptId: input.attemptId,
    },
    note,
    rowIds,
  );
  if (noted === null)
    throw new TurnAttemptFencedError("turn attempt was fenced while noting history images");
  observability.info("model request made smaller with image notes", {
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
    note,
    notedResults: noted,
    requestBytes: error.requestSize.requestBytes,
    imageCount: error.requestSize.imageCount,
    rejection: error.rejection,
  });
  return noted > 0;
}
