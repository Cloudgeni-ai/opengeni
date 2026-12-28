import { useEffect, useLayoutEffect } from "react";
import type { CellCoordinate } from "./types";

// Firefox collapses oversized layout boxes rather than merely clamping them.
// Keep the native scroll surface comfortably below every supported engine's
// limit, then project that bounded physical range over the full logical sheet.
const MAX_PHYSICAL_SCROLL_SPAN = 8_000_000;

// Purely proportional compression can assign short rows after tall overrides
// to the same browser scroll pixel. Every compressed axis therefore reserves
// physical address space per item as well as a proportional share.
const MIN_PHYSICAL_ITEM_SPAN = 4;

const MAX_MOUNTED_AXIS_ITEMS = 512;

const MAX_MOUNTED_GRID_CELLS = 2_048;

export type AxisGeometry = {
  count: number;
  defaultSize: number;
  overrides: readonly AxisOverride[];
  total: number;
};

type AxisOverride = {
  index: number;
  size: number;
  start: number;
  end: number;
  cumulativeDelta: number;
};

export type ViewportState = {
  width: number;
  height: number;
  scrollLeft: number;
  scrollTop: number;
  devicePixelRatio: number;
};

export type SelectingState = {
  pointerId: number;
  anchor: CellCoordinate;
};

type ScrollProjection = {
  axis: AxisGeometry;
  mode: "identity" | "indexed";
  physicalTotal: number;
  logicalMax: number;
  physicalMax: number;
  baseItemSpan: number;
  proportionalSpan: number;
  rawMax: number;
};

export type WorkbookViewState = {
  revision: number;
  dimensionRevision: number;
};

export const useClientLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function boundedInteger(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

export function buildAxis(
  count: number,
  defaultSize: number,
  entries: Iterable<readonly [number, number]>,
): AxisGeometry {
  const normalizedDefault = Number.isFinite(defaultSize) && defaultSize > 0 ? defaultSize : 1;
  const sorted = [...entries]
    .filter(
      ([index, size]) =>
        Number.isInteger(index) && index >= 0 && index < count && Number.isFinite(size) && size > 0,
    )
    .sort(([left], [right]) => left - right);
  const overrides: AxisOverride[] = [];
  let cumulativeDelta = 0;
  for (const [index, size] of sorted) {
    // A Map-backed source is unique. Last-write-wins also makes this robust to
    // custom adapters that repeat an index.
    const previous = overrides.at(-1);
    if (previous?.index === index) {
      cumulativeDelta -= previous.size - normalizedDefault;
      overrides.pop();
    }
    if (size === normalizedDefault) continue;
    const start = index * normalizedDefault + cumulativeDelta;
    cumulativeDelta += size - normalizedDefault;
    overrides.push({
      index,
      size,
      start,
      end: start + size,
      cumulativeDelta,
    });
  }
  return {
    count,
    defaultSize: normalizedDefault,
    overrides,
    total: count * normalizedDefault + cumulativeDelta,
  };
}

function lowerBoundOverrideIndex(axis: AxisGeometry, index: number): number {
  let low = 0;
  let high = axis.overrides.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (axis.overrides[middle]!.index < index) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function axisOffsetAt(axis: AxisGeometry, index: number): number {
  if (index <= 0) return 0;
  if (index >= axis.count) return axis.total;
  const insertion = lowerBoundOverrideIndex(axis, index);
  const delta = insertion > 0 ? axis.overrides[insertion - 1]!.cumulativeDelta : 0;
  return index * axis.defaultSize + delta;
}

export function axisSizeAt(axis: AxisGeometry, index: number): number {
  const candidate = axis.overrides[lowerBoundOverrideIndex(axis, index)];
  return candidate?.index === index ? candidate.size : axis.defaultSize;
}

function upperBoundOverrideStart(axis: AxisGeometry, offset: number): number {
  let low = 0;
  let high = axis.overrides.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (axis.overrides[middle]!.start <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function indexAtOffset(axis: AxisGeometry, offset: number): number {
  if (axis.count <= 1) return 0;
  const target = Math.max(0, Math.min(axis.total - 1, offset));
  const previousIndex = upperBoundOverrideStart(axis, target) - 1;
  if (previousIndex < 0) {
    return Math.min(
      (axis.overrides[0]?.index ?? axis.count) - 1,
      Math.floor(target / axis.defaultSize),
    );
  }
  const previous = axis.overrides[previousIndex]!;
  if (target < previous.end) return previous.index;
  const nextOverrideIndex = axis.overrides[previousIndex + 1]?.index ?? axis.count;
  return Math.min(
    axis.count - 1,
    nextOverrideIndex - 1,
    previous.index + 1 + Math.floor((target - previous.end) / axis.defaultSize),
  );
}

export function visibleInterval(
  axis: AxisGeometry,
  startOffset: number,
  viewportSize: number,
  overscan: number,
): { start: number; end: number } {
  const start = Math.max(0, indexAtOffset(axis, startOffset) - overscan);
  const end = Math.min(
    axis.count,
    indexAtOffset(axis, startOffset + Math.max(1, viewportSize)) + overscan + 1,
  );
  return { start, end };
}

export function boundVisibleWindows(
  rows: { start: number; end: number },
  columns: { start: number; end: number },
  focus: CellCoordinate,
): {
  rows: { start: number; end: number };
  columns: { start: number; end: number };
} {
  let rowCount = Math.min(MAX_MOUNTED_AXIS_ITEMS, rows.end - rows.start);
  let columnCount = Math.min(MAX_MOUNTED_AXIS_ITEMS, columns.end - columns.start);
  if (rowCount * columnCount > MAX_MOUNTED_GRID_CELLS) {
    const balancedLimit = Math.floor(Math.sqrt(MAX_MOUNTED_GRID_CELLS));
    if (rowCount > balancedLimit && columnCount > balancedLimit) {
      rowCount = balancedLimit;
      columnCount = balancedLimit;
    } else if (rowCount >= columnCount) {
      rowCount = Math.max(1, Math.floor(MAX_MOUNTED_GRID_CELLS / columnCount));
    } else {
      columnCount = Math.max(1, Math.floor(MAX_MOUNTED_GRID_CELLS / rowCount));
    }
  }
  return {
    rows: centeredInterval(rows, rowCount, focus.row),
    columns: centeredInterval(columns, columnCount, focus.col),
  };
}

function centeredInterval(
  interval: { start: number; end: number },
  count: number,
  focus: number,
): { start: number; end: number } {
  if (count >= interval.end - interval.start) return interval;
  if (focus < interval.start || focus >= interval.end) {
    return { start: interval.start, end: interval.start + count };
  }
  const start = Math.max(
    interval.start,
    Math.min(interval.end - count, focus - Math.floor(count / 2)),
  );
  return { start, end: start + count };
}

export function indexesBetween(start: number, end: number): number[] {
  return Array.from({ length: end - start }, (_, index) => start + index);
}

function rawBoundaryAt(projection: ScrollProjection, index: number): number {
  if (index <= 0) return 0;
  if (index >= projection.axis.count) {
    return projection.axis.count * projection.baseItemSpan + projection.proportionalSpan;
  }
  return (
    index * projection.baseItemSpan +
    (axisOffsetAt(projection.axis, index) / projection.axis.total) * projection.proportionalSpan
  );
}

function rawOffsetAtLogical(projection: ScrollProjection, offset: number): number {
  if (offset <= 0) return 0;
  if (offset >= projection.axis.total) {
    return rawBoundaryAt(projection, projection.axis.count);
  }
  const index = indexAtOffset(projection.axis, offset);
  const logicalStart = axisOffsetAt(projection.axis, index);
  const logicalSize = axisSizeAt(projection.axis, index);
  const fraction = Math.max(0, Math.min(1, (offset - logicalStart) / logicalSize));
  const rawStart = rawBoundaryAt(projection, index);
  const rawEnd = rawBoundaryAt(projection, index + 1);
  return rawStart + fraction * (rawEnd - rawStart);
}

function logicalOffsetAtRaw(projection: ScrollProjection, rawOffset: number): number {
  const target = Math.max(0, Math.min(projection.rawMax, rawOffset));
  let low = 0;
  let high = projection.axis.count;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (rawBoundaryAt(projection, middle) <= target) low = middle;
    else high = middle - 1;
  }
  const index = Math.min(projection.axis.count - 1, low);
  const rawStart = rawBoundaryAt(projection, index);
  const rawEnd = rawBoundaryAt(projection, index + 1);
  const fraction = rawEnd === rawStart ? 0 : (target - rawStart) / (rawEnd - rawStart);
  return Math.min(
    projection.logicalMax,
    axisOffsetAt(projection.axis, index) + fraction * axisSizeAt(projection.axis, index),
  );
}

export function buildScrollProjection(
  axis: AxisGeometry,
  headerSize: number,
  viewportSize: number,
): ScrollProjection {
  const logicalTotal = headerSize + axis.total;
  const physicalTotal = Math.min(logicalTotal, MAX_PHYSICAL_SCROLL_SPAN);
  const logicalMax = Math.max(0, logicalTotal - viewportSize);
  const physicalMax = Math.max(0, physicalTotal - viewportSize);
  const mode = physicalTotal === logicalTotal ? "identity" : "indexed";
  const physicalAxisCapacity = Math.max(0, physicalTotal - headerSize);
  const baseItemSpan =
    mode === "indexed" ? Math.min(MIN_PHYSICAL_ITEM_SPAN, physicalAxisCapacity / axis.count) : 0;
  const projection: ScrollProjection = {
    axis,
    mode,
    physicalTotal,
    logicalMax,
    physicalMax,
    baseItemSpan,
    proportionalSpan: Math.max(0, physicalAxisCapacity - baseItemSpan * axis.count),
    rawMax: 0,
  };
  projection.rawMax = rawOffsetAtLogical(projection, logicalMax);
  return projection;
}

export function clampPhysicalScroll(offset: number, projection: ScrollProjection): number {
  return Math.max(0, Math.min(projection.physicalMax, offset));
}

export function physicalToLogicalScroll(offset: number, projection: ScrollProjection): number {
  if (projection.logicalMax === 0 || projection.physicalMax === 0) return 0;
  if (projection.mode === "indexed") {
    return logicalOffsetAtRaw(
      projection,
      (clampPhysicalScroll(offset, projection) / projection.physicalMax) * projection.rawMax,
    );
  }
  return (clampPhysicalScroll(offset, projection) / projection.physicalMax) * projection.logicalMax;
}

export function logicalToPhysicalScroll(offset: number, projection: ScrollProjection): number {
  if (projection.logicalMax === 0 || projection.physicalMax === 0) return 0;
  const logical = Math.max(0, Math.min(projection.logicalMax, offset));
  if (projection.mode === "indexed") {
    return (rawOffsetAtLogical(projection, logical) / projection.rawMax) * projection.physicalMax;
  }
  return (logical / projection.logicalMax) * projection.physicalMax;
}
