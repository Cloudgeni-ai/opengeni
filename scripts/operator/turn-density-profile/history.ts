import * as schema from "@opengeni/db/schema";
import { ACTIVE_SESSION_HISTORY_MAX_ROWS, withWorkspaceRls } from "@opengeni/db";
import {
  HISTORY_ROW_OVERHEAD_BYTES,
  MAX_ACTIVE_HISTORY_BYTES_PER_TURN,
  MAX_HISTORY_ROWS_PER_TURN,
  MAX_HISTORY_ROW_PAYLOAD_BYTES,
  MAX_INACTIVE_HISTORY_BYTES_PER_TURN,
  MIN_HISTORY_ROW_PAYLOAD_BYTES,
} from "./constants";
import type { DensityHistoryShape } from "./types";

/**
 * Return the deterministic row shape used for bounded long-history inputs.
 * The target is the text payload per row; JSONB envelope bytes are deliberately
 * kept separate so the shape remains stable across database encoders.
 */
export function historyRowShape(
  activeBytes: number,
  inactiveBytes: number,
  rowPayloadTargetBytes: number,
  compactionTailBytes: number,
): DensityHistoryShape {
  if (
    !Number.isSafeInteger(activeBytes) ||
    activeBytes <= 0 ||
    activeBytes > MAX_ACTIVE_HISTORY_BYTES_PER_TURN
  ) {
    throw new Error(
      `active history bytes must be between 1 and ${MAX_ACTIVE_HISTORY_BYTES_PER_TURN}`,
    );
  }
  if (
    !Number.isSafeInteger(inactiveBytes) ||
    inactiveBytes < 0 ||
    inactiveBytes > MAX_INACTIVE_HISTORY_BYTES_PER_TURN
  ) {
    throw new Error(
      `inactive history bytes must be between 0 and ${MAX_INACTIVE_HISTORY_BYTES_PER_TURN}`,
    );
  }
  if (
    !Number.isSafeInteger(rowPayloadTargetBytes) ||
    rowPayloadTargetBytes < MIN_HISTORY_ROW_PAYLOAD_BYTES ||
    rowPayloadTargetBytes > MAX_HISTORY_ROW_PAYLOAD_BYTES
  ) {
    throw new Error(
      `history row payload bytes must be between ${MIN_HISTORY_ROW_PAYLOAD_BYTES} and ${MAX_HISTORY_ROW_PAYLOAD_BYTES}`,
    );
  }
  if (
    !Number.isSafeInteger(compactionTailBytes) ||
    compactionTailBytes <= 0 ||
    compactionTailBytes > activeBytes
  ) {
    throw new Error("compaction tail bytes must be positive and no larger than active history");
  }
  const activeRowCount = historyRowCount(activeBytes, rowPayloadTargetBytes);
  const inactiveRowCount = historyRowCount(inactiveBytes, rowPayloadTargetBytes);
  const totalRowCount = activeRowCount + inactiveRowCount;
  if (activeRowCount > ACTIVE_SESSION_HISTORY_MAX_ROWS) {
    throw new Error(
      `active history row count must be at most ${ACTIVE_SESSION_HISTORY_MAX_ROWS}; got ${activeRowCount}`,
    );
  }
  if (totalRowCount > MAX_HISTORY_ROWS_PER_TURN) {
    throw new Error(
      `history row count must be at most ${MAX_HISTORY_ROWS_PER_TURN} per turn; got ${totalRowCount}`,
    );
  }
  return {
    shape: "high-cardinality-tiny-object",
    rowPayloadTargetBytes,
    activeRowCount,
    inactiveRowCount,
    totalRowCount,
    compactionTailRowCount: historyRowCount(compactionTailBytes, rowPayloadTargetBytes),
    persistentActiveInactiveMix: inactiveRowCount > 0,
    maxActiveRows: ACTIVE_SESSION_HISTORY_MAX_ROWS,
    maxRowsPerTurn: MAX_HISTORY_ROWS_PER_TURN,
  };
}

function historyRowCount(totalBytes: number, rowPayloadTargetBytes: number): number {
  return totalBytes === 0 ? 0 : Math.ceil(totalBytes / rowPayloadTargetBytes);
}

export async function seedHistoryRows(
  input: {
    db: Parameters<typeof withWorkspaceRls>[0];
    accountId: string;
    workspaceId: string;
    sessionId: string;
    sessionIndex: number;
  },
  totalBytes: number,
  active: boolean,
  positionOffset: number,
  rowPayloadTargetBytes: number,
  compactionTailBytes: number,
): Promise<void> {
  const itemCount = historyRowCount(totalBytes, rowPayloadTargetBytes);
  if (itemCount === 0) return;
  const payloadBytes = Math.max(1, Math.floor(totalBytes / itemCount) - HISTORY_ROW_OVERHEAD_BYTES);
  const tailCount = active ? historyRowCount(compactionTailBytes, rowPayloadTargetBytes) : 0;
  let rows: ReturnType<typeof historyRows> = [];
  for (let itemIndex = 0; itemIndex < itemCount; itemIndex += 1) {
    rows.push(
      historyRowAt({
        input,
        active,
        positionOffset,
        itemIndex,
        itemCount,
        payloadBytes,
        tailCount,
        compactionTailBytes,
      }),
    );
    if (rows.length < 25 && itemIndex + 1 < itemCount) continue;
    const batch = rows;
    rows = [];
    await withWorkspaceRls(input.db, input.workspaceId, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(batch);
    });
  }
}

export function historyRows(
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    sessionIndex: number;
  },
  totalBytes: number,
  active: boolean,
  positionOffset: number,
  rowPayloadTargetBytes: number,
  compactionTailBytes: number,
) {
  if (totalBytes === 0) return [];
  const itemCount = historyRowCount(totalBytes, rowPayloadTargetBytes);
  const payloadBytes = Math.max(1, Math.floor(totalBytes / itemCount) - HISTORY_ROW_OVERHEAD_BYTES);
  const tailCount = active ? historyRowCount(compactionTailBytes, rowPayloadTargetBytes) : 0;
  return Array.from({ length: itemCount }, (_, itemIndex) =>
    historyRowAt({
      input,
      active,
      positionOffset,
      itemIndex,
      itemCount,
      payloadBytes,
      tailCount,
      compactionTailBytes,
    }),
  );
}

function historyRowAt(input: {
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    sessionIndex: number;
  };
  active: boolean;
  positionOffset: number;
  itemIndex: number;
  itemCount: number;
  payloadBytes: number;
  tailCount: number;
  compactionTailBytes: number;
}) {
  const isCompactionTail = input.active && input.itemIndex >= input.itemCount - input.tailCount;
  const isCheckpoint = input.active && input.itemIndex === 0;
  const role = isCompactionTail ? "user" : input.itemIndex % 2 === 0 ? "user" : "assistant";
  return {
    accountId: input.input.accountId,
    workspaceId: input.input.workspaceId,
    sessionId: input.input.sessionId,
    position: input.positionOffset + input.itemIndex,
    active: input.active,
    item: {
      type: "message",
      role,
      status: "completed",
      content: [
        {
          type: role === "user" ? "input_text" : "output_text",
          text: deterministicText(input.input.sessionIndex, input.itemIndex, input.payloadBytes),
        },
      ],
      ...(isCheckpoint
        ? {
            providerData: {
              densityProfile: {
                shape: "compaction-checkpoint",
                bounded: true,
                tailBytes: input.compactionTailBytes,
              },
            },
          }
        : {}),
    },
  };
}

function deterministicText(sessionIndex: number, itemIndex: number, bytes: number): string {
  const prefix = `density:${sessionIndex}:${itemIndex}:`;
  const block = `${prefix}abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\n`;
  return block.repeat(Math.ceil(bytes / block.length)).slice(0, bytes);
}
