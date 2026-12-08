/** A stored history row with what the turn-start policies read. */
export type HistoryTurnRow = {
  turnId: string | null;
  createdAt?: Date | null;
};

/** Where a turn's rows begin in the history, and whether the cache was likely cold. */
export type HistoryTurnStart = {
  /** Index of the first row of this turn in the history. */
  index: number;
  /**
   * The turn started at least `idleGapMs` after the newest earlier row, so
   * the provider's prompt cache has likely expired. Rows without a timestamp
   * never start a cold turn.
   */
  cold: boolean;
};

/**
 * Each turn's first position in the stored history, in order, with whether it
 * followed an idle gap. Shared by the policies that may rewrite the model's
 * copy of a chat (older images, earlier turns' tool output), so they agree on
 * where a turn starts and when the prompt cache is already lost.
 *
 * A turn starts when its earliest row was written: rows stored later in the
 * turn may sit before its first message.
 */
export function historyTurnStarts(
  rows: readonly HistoryTurnRow[],
  idleGapMs: number,
): HistoryTurnStart[] {
  const turnStart = new Map<string, number>();
  for (const row of rows) {
    const at = row.createdAt?.getTime();
    if (!row.turnId || at === undefined || !Number.isFinite(at)) continue;
    const known = turnStart.get(row.turnId);
    if (known === undefined || at < known) turnStart.set(row.turnId, at);
  }
  const seen = new Set<string>();
  const starts: HistoryTurnStart[] = [];
  let lastAt: number | undefined;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.turnId && !seen.has(row.turnId)) {
      seen.add(row.turnId);
      const start = turnStart.get(row.turnId);
      starts.push({
        index,
        cold: start !== undefined && lastAt !== undefined && start - lastAt >= idleGapMs,
      });
    }
    const at = row.createdAt?.getTime();
    if (at !== undefined && Number.isFinite(at) && (lastAt === undefined || at > lastAt)) {
      lastAt = at;
    }
  }
  return starts;
}
