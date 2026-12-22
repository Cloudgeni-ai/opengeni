import type * as schema from "../schema";
import type { SessionCommandReceiptRow } from "../session-control/types";

export type SessionEventInsertWithPayload = typeof schema.sessionEvents.$inferInsert & {
  payload: unknown;
};

export type ComposerDraftRow = typeof schema.composerDrafts.$inferSelect;

export type QueuedTurnRow = typeof schema.sessionTurns.$inferSelect;

export type QueueCommandResult = {
  receipt: SessionCommandReceiptRow;
  queueVersion: number;
  items: QueuedTurnRow[];
  eventIds: string[];
  replay: boolean;
};
