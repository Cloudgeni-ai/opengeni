import type { PresentationPosition, PresentationTable } from "@opengeni/artifact-tool/reference";
import type { OpenGeniText } from "../../../messages/runtime";
import { applyFillAndLine, drawText } from "./draw-basics";
import { intersects } from "./objects";

const MAX_TABLE_CELLS_PER_PAINT = 20_000;

export function drawTable(
  t: OpenGeniText,
  context: CanvasRenderingContext2D,
  table: PresentationTable,
  position: PresentationPosition,
  renderRegion: PresentationPosition,
  pixelScale: number,
): void {
  const rowCount = table.rows.length;
  const columnCount = table.rows[0]?.length ?? 0;
  if (rowCount === 0 || columnCount === 0 || !intersects(position, renderRegion)) return;
  const columnWidths = normalizeTableTracks(table.columnWidths, columnCount, position.width);
  const rowHeights = normalizeTableTracks(table.rowHeights, rowCount, position.height);
  const columnOffsets = cumulativeOffsets(columnWidths, position.left);
  const rowOffsets = cumulativeOffsets(rowHeights, position.top);
  const columnStart = visibleTrackStart(columnOffsets, renderRegion.left);
  const columnEnd = visibleTrackEnd(columnOffsets, renderRegion.left + renderRegion.width);
  const rowStart = visibleTrackStart(rowOffsets, renderRegion.top);
  const rowEnd = visibleTrackEnd(rowOffsets, renderRegion.top + renderRegion.height);
  const visibleCellCount = (rowEnd - rowStart) * (columnEnd - columnStart);
  if (visibleCellCount > MAX_TABLE_CELLS_PER_PAINT) {
    drawTableOverview(context, table, position, columnOffsets, rowOffsets, {
      columnStart,
      columnEnd,
      rowStart,
      rowEnd,
    });
    return;
  }
  context.save();
  for (let rowIndex = rowStart; rowIndex < rowEnd; rowIndex += 1) {
    const row = table.rows[rowIndex];
    if (!row) continue;
    for (let columnIndex = columnStart; columnIndex < columnEnd; columnIndex += 1) {
      const cell = row[columnIndex];
      if (!cell) continue;
      const rightIndex = Math.min(columnCount, columnIndex + cell.colSpan);
      const bottomIndex = Math.min(rowCount, rowIndex + cell.rowSpan);
      const left = columnOffsets[columnIndex] ?? position.left;
      const top = rowOffsets[rowIndex] ?? position.top;
      const right = columnOffsets[rightIndex] ?? position.left + position.width;
      const bottom = rowOffsets[bottomIndex] ?? position.top + position.height;
      const width = Math.max(1, right - left);
      const height = Math.max(1, bottom - top);
      context.beginPath();
      context.rect(left, top, width, height);
      applyFillAndLine(context, cell.fill, table.line, false);
      if (width * pixelScale >= 8 && height * pixelScale >= 8) {
        drawText(t, context, cell.text.toString(), cell.text.style, {
          left: left + 4,
          top: top + 2,
          width: Math.max(1, width - 8),
          height: Math.max(1, height - 4),
        });
      }
    }
  }
  context.restore();
}

function visibleTrackStart(offsets: readonly number[], value: number): number {
  return Math.max(0, Math.min(offsets.length - 2, lowerBound(offsets, value) - 1));
}

function visibleTrackEnd(offsets: readonly number[], value: number): number {
  return Math.max(0, Math.min(offsets.length - 1, lowerBound(offsets, value) + 1));
}

function lowerBound(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if ((values[middle] ?? Number.POSITIVE_INFINITY) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function drawTableOverview(
  context: CanvasRenderingContext2D,
  table: PresentationTable,
  position: PresentationPosition,
  columnOffsets: readonly number[],
  rowOffsets: readonly number[],
  visible: { columnStart: number; columnEnd: number; rowStart: number; rowEnd: number },
): void {
  context.save();
  context.beginPath();
  context.rect(position.left, position.top, position.width, position.height);
  applyFillAndLine(context, table.fill, table.line, false);
  const columnStep = Math.max(1, Math.ceil((visible.columnEnd - visible.columnStart) / 96));
  const rowStep = Math.max(1, Math.ceil((visible.rowEnd - visible.rowStart) / 96));
  context.beginPath();
  for (let index = visible.columnStart; index <= visible.columnEnd; index += columnStep) {
    const x = columnOffsets[index];
    if (x === undefined) continue;
    context.moveTo(x, position.top);
    context.lineTo(x, position.top + position.height);
  }
  for (let index = visible.rowStart; index <= visible.rowEnd; index += rowStep) {
    const y = rowOffsets[index];
    if (y === undefined) continue;
    context.moveTo(position.left, y);
    context.lineTo(position.left + position.width, y);
  }
  applyFillAndLine(context, "none", table.line, true);
  context.restore();
}

function normalizeTableTracks(values: readonly number[], count: number, total: number): number[] {
  if (values.length !== count) return Array.from({ length: count }, () => total / count);
  const sum = values.reduce((value, next) => value + next, 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    return Array.from({ length: count }, () => total / count);
  }
  return values.map((value) => (value / sum) * total);
}

function cumulativeOffsets(tracks: readonly number[], start: number): number[] {
  const offsets = [start];
  for (const track of tracks) offsets.push((offsets.at(-1) ?? start) + track);
  return offsets;
}
