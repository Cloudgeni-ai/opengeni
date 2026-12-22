import type { CellAddress, RangeAddress } from "../spreadsheet-address";
import type {
  CellFormat,
  CellValue,
  ConditionalFormatConfig,
  DataValidationConfig,
  SpreadsheetChartSeriesConfig,
  SpreadsheetChartType,
  SpreadsheetImageConfig,
  SpreadsheetSparklineMarkersOptions,
  SpreadsheetSparklineType,
} from "../spreadsheet-types";
import type { SpreadsheetRecalculationLimits } from "./contract";

/** Hard, non-relaxable resource limits for untrusted workbook snapshots. */
export const SPREADSHEET_SNAPSHOT_LIMITS = Object.freeze({
  sheets: 1_024,
  cellsPerSheet: 1_000_000,
  cellsTotal: 1_000_000,
  mergesPerSheet: 100_000,
  mergesTotal: 100_000,
  dimensionOverridesPerSheet: 1_000_000,
  dimensionOverridesTotal: 1_000_000,
  tablesPerSheet: 1_024,
  tablesTotal: 10_000,
  chartsPerSheet: 1_024,
  chartsTotal: 10_000,
  chartSeriesTotal: 100_000,
  chartPointsTotal: 1_000_000,
  sparklineGroupsPerSheet: 1_024,
  sparklineGroupsTotal: 10_000,
  sparklineCellsPerSheet: 100_000,
  sparklineCellsTotal: 100_000,
  sparklinePointsPerSheet: 1_000_000,
  sparklinePointsTotal: 1_000_000,
  dataValidationsPerSheet: 100_000,
  dataValidationsTotal: 100_000,
  conditionalFormatsPerSheet: 100_000,
  conditionalFormatsTotal: 100_000,
  configNodesTotal: 1_000_000,
  imagesPerSheet: 10_000,
  imagesTotal: 10_000,
  imageBytesEach: 32 * 1024 * 1024,
  imageDataUrlBytesEach: 48 * 1024 * 1024,
  imageBytesTotal: 128 * 1024 * 1024,
  imageDataUrlBytesTotal: 192 * 1024 * 1024,
  commentThreads: 100_000,
  commentsPerThread: 1_000,
  commentsTotal: 500_000,
  dimensionValueMinimum: 1,
  dimensionValue: 1_000_000,
  imageOffsetPx: 1_000_000,
  imageExtentPx: 1_000_000,
  fontSize: 4_096,
  borderWeight: 4_096,
  stringBytesEach: 1024 * 1024,
  stringBytesTotal: 128 * 1024 * 1024,
});

export type WorkbookResource =
  | "cells"
  | "merges"
  | "dimensionOverrides"
  | "tables"
  | "charts"
  | "chartSeries"
  | "chartPoints"
  | "sparklineGroups"
  | "sparklineCells"
  | "sparklinePoints"
  | "dataValidations"
  | "conditionalFormats"
  | "images"
  | "imageBytes"
  | "imageDataUrlBytes"
  | "commentThreads"
  | "comments";

export const WORKBOOK_RESOURCE_LIMITS: Readonly<Record<WorkbookResource, number>> = {
  cells: SPREADSHEET_SNAPSHOT_LIMITS.cellsTotal,
  merges: SPREADSHEET_SNAPSHOT_LIMITS.mergesTotal,
  dimensionOverrides: SPREADSHEET_SNAPSHOT_LIMITS.dimensionOverridesTotal,
  tables: SPREADSHEET_SNAPSHOT_LIMITS.tablesTotal,
  charts: SPREADSHEET_SNAPSHOT_LIMITS.chartsTotal,
  chartSeries: SPREADSHEET_SNAPSHOT_LIMITS.chartSeriesTotal,
  chartPoints: SPREADSHEET_SNAPSHOT_LIMITS.chartPointsTotal,
  sparklineGroups: SPREADSHEET_SNAPSHOT_LIMITS.sparklineGroupsTotal,
  sparklineCells: SPREADSHEET_SNAPSHOT_LIMITS.sparklineCellsTotal,
  sparklinePoints: SPREADSHEET_SNAPSHOT_LIMITS.sparklinePointsTotal,
  dataValidations: SPREADSHEET_SNAPSHOT_LIMITS.dataValidationsTotal,
  conditionalFormats: SPREADSHEET_SNAPSHOT_LIMITS.conditionalFormatsTotal,
  images: SPREADSHEET_SNAPSHOT_LIMITS.imagesTotal,
  imageBytes: SPREADSHEET_SNAPSHOT_LIMITS.imageBytesTotal,
  imageDataUrlBytes: SPREADSHEET_SNAPSHOT_LIMITS.imageDataUrlBytesTotal,
  commentThreads: SPREADSHEET_SNAPSHOT_LIMITS.commentThreads,
  comments: SPREADSHEET_SNAPSHOT_LIMITS.commentsTotal,
};

/** Aggregate fuel for one full Workbook.recalculate() transaction. */
export const SPREADSHEET_RECALCULATION_LIMITS = Object.freeze({
  maxCellReads: 5_000_000,
  maxOperations: 10_000_000,
}) satisfies Readonly<SpreadsheetRecalculationLimits>;

export type SerializedWorksheet = {
  id: string;
  name: string;
  showGridLines: boolean;
  freezePanes: { rows: number; columns: number };
  cells: Array<{
    row: number;
    col: number;
    value: SerializedCellValue;
    formula: string | null;
    format: CellFormat;
  }>;
  merges: RangeAddress[];
  columnWidths: Array<[number, number]>;
  rowHeights: Array<[number, number]>;
  tables: SerializedTable[];
  charts: SerializedChart[];
  sparklines: SerializedSparklineGroup[];
  dataValidations: SerializedDataValidation[];
  conditionalFormattings: SerializedConditionalFormatting[];
  images: SpreadsheetImageConfig[];
};

export type SerializedCellValue = Exclude<CellValue, Date> | { type: "date"; value: string };

export type SerializedTable = {
  id: string;
  name: string;
  range: RangeAddress;
  hasHeaders: boolean;
  style: string;
  showHeaders: boolean;
  showTotals: boolean;
  showBandedColumns: boolean;
  showFilterButton: boolean;
};

export type SerializedChart = {
  id: string;
  name: string;
  type: SpreadsheetChartType;
  title: string;
  hasLegend: boolean;
  sourceRange: RangeAddress | null;
  series: SpreadsheetChartSeriesConfig[];
  position: { from: RangeAddress; to: RangeAddress } | null;
};

export type SerializedRangeReference = {
  sheetId: string;
  address: RangeAddress;
};

export type SerializedSparklineGroup = {
  id: string;
  type: SpreadsheetSparklineType;
  targetRange: RangeAddress;
  sourceData: SerializedRangeReference;
  dateAxisRange: SerializedRangeReference | null;
  lineWeight: number;
  displayHidden: boolean;
  displayEmptyCellsAs: 0 | 1 | 2;
  seriesColor: string | null;
  negativeColor: string | null;
  axisColor: string | null;
  markersColor: string | null;
  firstMarkerColor: string | null;
  lastMarkerColor: string | null;
  highMarkerColor: string | null;
  lowMarkerColor: string | null;
  markers: Required<SpreadsheetSparklineMarkersOptions>;
  axis: {
    showAxis: boolean;
    manualMin: number | null;
    manualMax: number | null;
    rightToLeft: boolean;
  };
};

export type SerializedDataValidation = {
  range: RangeAddress;
  config: DataValidationConfig;
};

export type SerializedConditionalFormatting = {
  range: RangeAddress;
  ruleType: string;
  config: ConditionalFormatConfig;
};

export type SerializedCommentThread = {
  id: string;
  sheetId: string;
  cell: CellAddress;
  resolved: boolean;
  comments: Array<{ author: string; text: string; createdAt: string }>;
};

export type SnapshotValidationState = {
  ids: Set<string>;
  worksheetIds: Set<string>;
  worksheetNames: Set<string>;
  stringBytes: number;
  imageBytes: number;
  imageDataUrlBytes: number;
  cells: number;
  merges: number;
  dimensionOverrides: number;
  tables: number;
  charts: number;
  chartSeries: number;
  chartPoints: number;
  sparklineGroups: number;
  sparklineCells: number;
  sparklinePoints: number;
  dataValidations: number;
  conditionalFormats: number;
  configNodes: number;
  sparklineSheetReferences: Array<{ id: string; path: string }>;
  images: number;
  comments: number;
  normalizedImages: SpreadsheetImageConfig[];
};
