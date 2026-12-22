import type { RangeAddress } from "../spreadsheet-address";
import type {
  SpreadsheetSparklineMarkersOptions,
  SpreadsheetSparklineType,
} from "../spreadsheet-types";
import { normalizeLiveString } from "./cell-values";
import type { SparklineConfig } from "./contract";
import { Range } from "./range";
import { parseQualifiedRange } from "./references";
import {
  snapshotBoolean,
  snapshotFiniteNumber,
  snapshotInteger,
  snapshotRecord,
} from "./snapshot-values";
import type { NormalizedSparklineGroup } from "./sparklines";
import type { Worksheet } from "./worksheet";

export function normalizeSparklineConfig(
  worksheet: Worksheet,
  input: SparklineConfig,
): NormalizedSparklineGroup {
  const config = snapshotRecord(
    input,
    "sparkline config",
    ["type", "targetRange", "sourceData"],
    [
      "dateAxisRange",
      "lineWeight",
      "displayHidden",
      "displayEmptyCellsAs",
      "seriesColor",
      "negativeColor",
      "axisColor",
      "markersColor",
      "firstMarkerColor",
      "lastMarkerColor",
      "highMarkerColor",
      "lowMarkerColor",
      "markers",
      "axis",
    ],
  );
  const targetRange = resolveSparklineRange(worksheet, config.targetRange, "sparkline targetRange");
  if (targetRange.worksheet !== worksheet) {
    throw new Error("Sparkline targetRange must belong to the target worksheet");
  }
  const sourceData = resolveSparklineRange(worksheet, config.sourceData, "sparkline sourceData");
  const dateAxisRange =
    config.dateAxisRange === undefined
      ? null
      : resolveSparklineRange(worksheet, config.dateAxisRange, "sparkline dateAxisRange");
  sparklineDimensions(
    targetRange.address,
    sourceData.address,
    dateAxisRange?.address ?? null,
    "sparkline config",
  );

  return {
    type: normalizeSparklineType(config.type),
    targetRange,
    sourceData,
    dateAxisRange,
    lineWeight:
      config.lineWeight === undefined ? 1 : normalizeSparklineLineWeight(config.lineWeight),
    displayHidden:
      config.displayHidden === undefined
        ? false
        : snapshotBoolean(config.displayHidden, "sparkline displayHidden"),
    displayEmptyCellsAs:
      config.displayEmptyCellsAs === undefined
        ? 0
        : (snapshotInteger(config.displayEmptyCellsAs, "sparkline displayEmptyCellsAs", 0, 2) as
            | 0
            | 1
            | 2),
    seriesColor: normalizeOptionalSparklineColor(config.seriesColor, "sparkline series color"),
    negativeColor: normalizeOptionalSparklineColor(
      config.negativeColor,
      "sparkline negative color",
    ),
    axisColor: normalizeOptionalSparklineColor(config.axisColor, "sparkline axis color"),
    markersColor: normalizeOptionalSparklineColor(config.markersColor, "sparkline markers color"),
    firstMarkerColor: normalizeOptionalSparklineColor(
      config.firstMarkerColor,
      "sparkline first marker color",
    ),
    lastMarkerColor: normalizeOptionalSparklineColor(
      config.lastMarkerColor,
      "sparkline last marker color",
    ),
    highMarkerColor: normalizeOptionalSparklineColor(
      config.highMarkerColor,
      "sparkline high marker color",
    ),
    lowMarkerColor: normalizeOptionalSparklineColor(
      config.lowMarkerColor,
      "sparkline low marker color",
    ),
    markers: normalizeSparklineMarkers(config.markers),
    axis: normalizeSparklineAxis(config.axis),
  };
}

function resolveSparklineRange(defaultWorksheet: Worksheet, value: unknown, label: string): Range {
  if (value instanceof Range) {
    if (value.worksheet.workbook !== defaultWorksheet.workbook) {
      throw new Error(`${label} belongs to another workbook`);
    }
    return new Range(value.worksheet, value.address);
  }
  const input = normalizeLiveString(value, label);
  const parsed = parseQualifiedRange(input);
  const worksheet = parsed.sheetName
    ? defaultWorksheet.workbook.worksheets.getItem(parsed.sheetName)
    : defaultWorksheet;
  return new Range(worksheet, parsed.address);
}

export function normalizeSparklineType(value: unknown): SpreadsheetSparklineType {
  if (value === "line" || value === "column" || value === "stacked") return value;
  throw new TypeError("sparkline type must be line, column, or stacked");
}

export function normalizeSparklineLineWeight(value: unknown): number {
  return snapshotFiniteNumber(value, "sparkline lineWeight", {
    positive: true,
    maximum: 10,
  });
}

export function normalizeSparklineMarkers(
  value: unknown,
): Readonly<Required<SpreadsheetSparklineMarkersOptions>> {
  const markers =
    value === undefined
      ? {}
      : snapshotRecord(
          value,
          "sparkline markers",
          [],
          ["show", "high", "low", "first", "last", "negative"],
        );
  const boolean = (key: keyof SpreadsheetSparklineMarkersOptions): boolean =>
    markers[key] === undefined ? false : snapshotBoolean(markers[key], `sparkline markers.${key}`);
  return Object.freeze({
    show: boolean("show"),
    high: boolean("high"),
    low: boolean("low"),
    first: boolean("first"),
    last: boolean("last"),
    negative: boolean("negative"),
  });
}

export function normalizeSparklineAxis(value: unknown): Readonly<{
  showAxis: boolean;
  manualMin: number | null;
  manualMax: number | null;
  rightToLeft: boolean;
}> {
  const axis =
    value === undefined
      ? {}
      : snapshotRecord(
          value,
          "sparkline axis",
          [],
          ["showAxis", "manualMin", "manualMax", "rightToLeft"],
        );
  const manualMin =
    axis.manualMin === undefined
      ? null
      : snapshotFiniteNumber(axis.manualMin, "sparkline axis.manualMin");
  const manualMax =
    axis.manualMax === undefined
      ? null
      : snapshotFiniteNumber(axis.manualMax, "sparkline axis.manualMax");
  if (manualMin !== null && manualMax !== null && manualMin >= manualMax) {
    throw new TypeError("sparkline axis.manualMin must be less than manualMax");
  }
  return Object.freeze({
    showAxis:
      axis.showAxis === undefined
        ? false
        : snapshotBoolean(axis.showAxis, "sparkline axis.showAxis"),
    manualMin,
    manualMax,
    rightToLeft:
      axis.rightToLeft === undefined
        ? false
        : snapshotBoolean(axis.rightToLeft, "sparkline axis.rightToLeft"),
  });
}

function normalizeOptionalSparklineColor(value: unknown, label: string): string | null {
  return value === undefined ? null : normalizeSparklineColor(value, label);
}

export function normalizeSparklineColor(value: unknown, label: string): string {
  const raw = normalizeLiveString(value, label);
  if (raw.trim() !== raw) throw new TypeError(`${label} must not contain surrounding whitespace`);
  const hex = raw.startsWith("#") ? raw.slice(1) : raw;
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    return `#${[...hex].map((character) => `${character}${character}`).join("")}`.toUpperCase();
  }
  if (/^[0-9a-f]{6}$/i.test(hex)) return `#${hex.toUpperCase()}`;
  if (!raw.startsWith("#") && /^[0-9a-f]{8}$/i.test(hex)) {
    return `#${hex.slice(2).toUpperCase()}`;
  }
  throw new TypeError(`${label} must be a hexadecimal RGB color`);
}

export function isCanonicalSparklineColor(value: string): boolean {
  return /^#[0-9A-F]{6}$/.test(value);
}

export function sparklineDimensions(
  target: RangeAddress,
  source: RangeAddress,
  dateAxis: RangeAddress | null,
  label: string,
): {
  targetCells: number;
  sourcePoints: number;
  pointsPerSparkline: number;
} {
  if (target.rowCount > 1 && target.colCount > 1) {
    throw new Error(`${label} targetRange must be one row or one column`);
  }
  const targetCells = target.rowCount * target.colCount;
  let pointsPerSparkline: number;
  if (targetCells === 1) {
    if (source.rowCount > 1 && source.colCount > 1) {
      throw new Error(`${label} sourceData for one sparkline must be one row or one column`);
    }
    pointsPerSparkline = source.rowCount * source.colCount;
  } else if (target.rowCount > 1) {
    if (source.rowCount !== targetCells) {
      throw new Error(`${label} sourceData must have one row for each vertical target cell`);
    }
    pointsPerSparkline = source.colCount;
  } else {
    if (source.colCount !== targetCells) {
      throw new Error(`${label} sourceData must have one column for each horizontal target cell`);
    }
    pointsPerSparkline = source.rowCount;
  }
  if (dateAxis) {
    if (dateAxis.rowCount > 1 && dateAxis.colCount > 1) {
      throw new Error(`${label} dateAxisRange must be one row or one column`);
    }
    if (dateAxis.rowCount * dateAxis.colCount !== pointsPerSparkline) {
      throw new Error(`${label} dateAxisRange must match the points per sparkline`);
    }
  }
  return {
    targetCells,
    sourcePoints: source.rowCount * source.colCount,
    pointsPerSparkline,
  };
}
