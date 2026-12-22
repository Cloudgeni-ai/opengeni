import {
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  type RangeAddress,
  cellKey,
} from "../spreadsheet-address";
import { validateFormulaLimits } from "../spreadsheet-formula";
import type { SpreadsheetChartType, SpreadsheetSparklineType } from "../spreadsheet-types";
import type { SerializedWorkbook } from "./contract";
import { rangesOverlap } from "./references";
import { normalizeConditionalFormatRuleType } from "./rule-types";
import {
  SPREADSHEET_SNAPSHOT_LIMITS,
  type SerializedRangeReference,
  type SnapshotValidationState,
} from "./serialized";
import {
  validateSnapshotCellAddress,
  validateSnapshotCellFormat,
  validateSnapshotCellValue,
  validateSnapshotRange,
} from "./snapshot-cells";
import { validateSnapshotConfig } from "./snapshot-config";
import { validateSnapshotImages } from "./snapshot-images";
import {
  snapshotAggregate,
  snapshotArray,
  snapshotBoolean,
  snapshotFiniteNumber,
  snapshotId,
  snapshotInteger,
  snapshotRangeKey,
  snapshotRecord,
  snapshotString,
} from "./snapshot-values";
import { isCanonicalSparklineColor, sparklineDimensions } from "./sparkline-config";

/** Validate an untrusted snapshot completely without constructing or mutating a Workbook. */
export function validateSerializedWorkbook(input: unknown): asserts input is SerializedWorkbook {
  validateSerializedWorkbookState(input);
}

export function validateSerializedWorkbookState(input: unknown): SnapshotValidationState {
  const state: SnapshotValidationState = {
    ids: new Set(),
    worksheetIds: new Set(),
    worksheetNames: new Set(),
    stringBytes: 0,
    imageBytes: 0,
    imageDataUrlBytes: 0,
    cells: 0,
    merges: 0,
    dimensionOverrides: 0,
    tables: 0,
    charts: 0,
    chartSeries: 0,
    chartPoints: 0,
    sparklineGroups: 0,
    sparklineCells: 0,
    sparklinePoints: 0,
    dataValidations: 0,
    conditionalFormats: 0,
    configNodes: 0,
    sparklineSheetReferences: [],
    images: 0,
    comments: 0,
    normalizedImages: [],
  };
  const root = snapshotRecord(input, "workbook", ["version", "worksheets", "comments"]);
  if (root.version !== 1) {
    throw new Error("Unsupported workbook model version; expected 1");
  }
  const worksheets = snapshotArray(
    root.worksheets,
    "workbook.worksheets",
    SPREADSHEET_SNAPSHOT_LIMITS.sheets,
  );
  const comments = snapshotArray(
    root.comments,
    "workbook.comments",
    SPREADSHEET_SNAPSHOT_LIMITS.commentThreads,
  );

  for (let index = 0; index < worksheets.length; index += 1) {
    validateSerializedWorksheet(worksheets[index], `workbook.worksheets[${index}]`, state);
  }
  for (const reference of state.sparklineSheetReferences) {
    if (!state.worksheetIds.has(reference.id)) {
      throw new Error(`${reference.path} references an unknown worksheet id`);
    }
  }
  for (let index = 0; index < comments.length; index += 1) {
    validateSerializedComment(comments[index], `workbook.comments[${index}]`, state);
  }
  return state;
}

function validateSerializedWorksheet(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const sheet = snapshotRecord(
    value,
    path,
    [
      "id",
      "name",
      "showGridLines",
      "freezePanes",
      "cells",
      "merges",
      "columnWidths",
      "rowHeights",
      "tables",
      "charts",
      "sparklines",
      "images",
    ],
    ["dataValidations", "conditionalFormattings"],
  );
  const id = snapshotId(sheet.id, `${path}.id`, "ws", state);
  state.worksheetIds.add(id);
  const name = snapshotString(sheet.name, `${path}.name`, state, true);
  if (name.length > 31 || name.trim() !== name || /[\\/?*[\]:]/.test(name)) {
    throw new Error(`${path}.name must be a normalized worksheet name`);
  }
  const normalizedName = name.toLowerCase();
  if (state.worksheetNames.has(normalizedName)) throw new Error(`${path}.name is duplicated`);
  state.worksheetNames.add(normalizedName);
  snapshotBoolean(sheet.showGridLines, `${path}.showGridLines`);

  const freeze = snapshotRecord(sheet.freezePanes, `${path}.freezePanes`, ["rows", "columns"]);
  snapshotInteger(freeze.rows, `${path}.freezePanes.rows`, 0, EXCEL_MAX_ROWS);
  snapshotInteger(freeze.columns, `${path}.freezePanes.columns`, 0, EXCEL_MAX_COLUMNS);

  const cells = snapshotArray(
    sheet.cells,
    `${path}.cells`,
    SPREADSHEET_SNAPSHOT_LIMITS.cellsPerSheet,
  );
  state.cells = snapshotAggregate(
    "spreadsheet snapshot cells",
    state.cells,
    cells.length,
    SPREADSHEET_SNAPSHOT_LIMITS.cellsTotal,
  );
  const cellCoordinates = new Set<number>();
  for (let index = 0; index < cells.length; index += 1) {
    const cellPath = `${path}.cells[${index}]`;
    const cell = snapshotRecord(cells[index], cellPath, [
      "row",
      "col",
      "value",
      "formula",
      "format",
    ]);
    const row = snapshotInteger(cell.row, `${cellPath}.row`, 0, EXCEL_MAX_ROWS - 1);
    const col = snapshotInteger(cell.col, `${cellPath}.col`, 0, EXCEL_MAX_COLUMNS - 1);
    const key = cellKey(row, col);
    if (cellCoordinates.has(key)) throw new Error(`Duplicate cell coordinate at ${cellPath}`);
    cellCoordinates.add(key);
    validateSnapshotCellValue(cell.value, `${cellPath}.value`, state);
    if (cell.formula !== null) {
      const formula = snapshotString(cell.formula, `${cellPath}.formula`, state);
      if (!formula.startsWith("=") || formula.trim() !== formula) {
        throw new Error(`${cellPath}.formula must be a canonical =-prefixed formula`);
      }
      validateFormulaLimits(formula);
    }
    validateSnapshotCellFormat(cell.format, `${cellPath}.format`, state);
  }

  const merges = snapshotArray(
    sheet.merges,
    `${path}.merges`,
    SPREADSHEET_SNAPSHOT_LIMITS.mergesPerSheet,
  );
  state.merges = snapshotAggregate(
    "spreadsheet snapshot merges",
    state.merges,
    merges.length,
    SPREADSHEET_SNAPSHOT_LIMITS.mergesTotal,
  );
  const mergeKeys = new Set<string>();
  const mergeRanges: Array<{ range: RangeAddress; path: string }> = [];
  for (let index = 0; index < merges.length; index += 1) {
    const mergePath = `${path}.merges[${index}]`;
    const range = validateSnapshotRange(merges[index], mergePath);
    const key = snapshotRangeKey(range);
    if (mergeKeys.has(key)) throw new Error(`Duplicate merge range at ${path}.merges[${index}]`);
    mergeKeys.add(key);
    mergeRanges.push({ range, path: mergePath });
  }
  assertSnapshotRangesDoNotOverlap(mergeRanges);

  validateSnapshotDimensions(sheet.columnWidths, `${path}.columnWidths`, true, state);
  validateSnapshotDimensions(sheet.rowHeights, `${path}.rowHeights`, false, state);
  validateSnapshotTables(sheet.tables, `${path}.tables`, state);
  validateSnapshotCharts(sheet.charts, `${path}.charts`, state);
  validateSnapshotSparklines(sheet.sparklines, `${path}.sparklines`, state);
  validateSnapshotDataValidations(sheet.dataValidations, `${path}.dataValidations`, state);
  validateSnapshotConditionalFormattings(
    sheet.conditionalFormattings,
    `${path}.conditionalFormattings`,
    state,
  );
  validateSnapshotImages(sheet.images, `${path}.images`, state);
}

function validateSnapshotDimensions(
  value: unknown,
  path: string,
  columns: boolean,
  state: SnapshotValidationState,
): void {
  const entries = snapshotArray(
    value,
    path,
    SPREADSHEET_SNAPSHOT_LIMITS.dimensionOverridesPerSheet,
  );
  state.dimensionOverrides = snapshotAggregate(
    "spreadsheet snapshot dimension overrides",
    state.dimensionOverrides,
    entries.length,
    SPREADSHEET_SNAPSHOT_LIMITS.dimensionOverridesTotal,
  );
  const indexes = new Set<number>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = snapshotArray(entries[index], `${path}[${index}]`, 2, 2);
    const coordinate = snapshotInteger(
      entry[0],
      `${path}[${index}][0]`,
      0,
      (columns ? EXCEL_MAX_COLUMNS : EXCEL_MAX_ROWS) - 1,
    );
    if (indexes.has(coordinate)) throw new Error(`Duplicate dimension index at ${path}[${index}]`);
    indexes.add(coordinate);
    snapshotFiniteNumber(entry[1], `${path}[${index}][1]`, {
      minimum: SPREADSHEET_SNAPSHOT_LIMITS.dimensionValueMinimum,
      maximum: SPREADSHEET_SNAPSHOT_LIMITS.dimensionValue,
    });
  }
}

function validateSnapshotTables(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const tables = snapshotArray(value, path, SPREADSHEET_SNAPSHOT_LIMITS.tablesPerSheet);
  state.tables = snapshotAggregate(
    "spreadsheet snapshot tables",
    state.tables,
    tables.length,
    SPREADSHEET_SNAPSHOT_LIMITS.tablesTotal,
  );
  const names = new Set<string>();
  const ranges: RangeAddress[] = [];
  for (let index = 0; index < tables.length; index += 1) {
    const tablePath = `${path}[${index}]`;
    const table = snapshotRecord(tables[index], tablePath, [
      "id",
      "name",
      "range",
      "hasHeaders",
      "style",
      "showHeaders",
      "showTotals",
      "showBandedColumns",
      "showFilterButton",
    ]);
    snapshotId(table.id, `${tablePath}.id`, "tb", state);
    const name = snapshotString(table.name, `${tablePath}.name`, state, true);
    const normalizedName = name.toLowerCase();
    if (names.has(normalizedName)) throw new Error(`${tablePath}.name is duplicated`);
    names.add(normalizedName);
    const range = validateSnapshotRange(table.range, `${tablePath}.range`);
    if (ranges.some((existing) => rangesOverlap(existing, range))) {
      throw new Error(`Overlapping table range at ${tablePath}.range`);
    }
    ranges.push(range);
    snapshotBoolean(table.hasHeaders, `${tablePath}.hasHeaders`);
    snapshotString(table.style, `${tablePath}.style`, state);
    snapshotBoolean(table.showHeaders, `${tablePath}.showHeaders`);
    snapshotBoolean(table.showTotals, `${tablePath}.showTotals`);
    snapshotBoolean(table.showBandedColumns, `${tablePath}.showBandedColumns`);
    snapshotBoolean(table.showFilterButton, `${tablePath}.showFilterButton`);
  }
}

const SNAPSHOT_CHART_TYPES = new Set<SpreadsheetChartType>([
  "bar",
  "line",
  "area",
  "pie",
  "doughnut",
  "scatter",
  "bubble",
  "radar",
  "stock",
  "treemap",
  "sunburst",
  "histogram",
  "boxWhisker",
  "waterfall",
  "funnel",
  "map",
]);

function validateSnapshotCharts(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const charts = snapshotArray(value, path, SPREADSHEET_SNAPSHOT_LIMITS.chartsPerSheet);
  state.charts = snapshotAggregate(
    "spreadsheet snapshot charts",
    state.charts,
    charts.length,
    SPREADSHEET_SNAPSHOT_LIMITS.chartsTotal,
  );
  const names = new Set<string>();
  for (let index = 0; index < charts.length; index += 1) {
    const chartPath = `${path}[${index}]`;
    const chart = snapshotRecord(charts[index], chartPath, [
      "id",
      "name",
      "type",
      "title",
      "hasLegend",
      "sourceRange",
      "series",
      "position",
    ]);
    snapshotId(chart.id, `${chartPath}.id`, "ch", state);
    const name = snapshotString(chart.name, `${chartPath}.name`, state, true);
    const normalizedName = name.toLowerCase();
    if (names.has(normalizedName)) throw new Error(`${chartPath}.name is duplicated`);
    names.add(normalizedName);
    const type = snapshotString(chart.type, `${chartPath}.type`, state);
    if (!SNAPSHOT_CHART_TYPES.has(type as SpreadsheetChartType)) {
      throw new Error(`${chartPath}.type is unsupported`);
    }
    snapshotString(chart.title, `${chartPath}.title`, state);
    snapshotBoolean(chart.hasLegend, `${chartPath}.hasLegend`);
    if (chart.sourceRange !== null) {
      validateSnapshotRange(chart.sourceRange, `${chartPath}.sourceRange`);
    }
    validateSnapshotChartSeries(chart.series, `${chartPath}.series`, state);
    if (chart.position !== null) {
      const position = snapshotRecord(chart.position, `${chartPath}.position`, ["from", "to"]);
      validateSnapshotRange(position.from, `${chartPath}.position.from`);
      validateSnapshotRange(position.to, `${chartPath}.position.to`);
    }
  }
}

function validateSnapshotChartSeries(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const remaining = SPREADSHEET_SNAPSHOT_LIMITS.chartSeriesTotal - state.chartSeries;
  const series = snapshotArray(value, path, Math.max(0, remaining));
  state.chartSeries = snapshotAggregate(
    "spreadsheet snapshot chart series",
    state.chartSeries,
    series.length,
    SPREADSHEET_SNAPSHOT_LIMITS.chartSeriesTotal,
  );
  for (let index = 0; index < series.length; index += 1) {
    const seriesPath = `${path}[${index}]`;
    const item = snapshotRecord(
      series[index],
      seriesPath,
      ["name"],
      ["formula", "categoryFormula", "values", "categories", "fill"],
    );
    snapshotString(item.name, `${seriesPath}.name`, state);
    for (const key of ["formula", "categoryFormula"] as const) {
      if (item[key] !== undefined) {
        const formula = snapshotString(item[key], `${seriesPath}.${key}`, state);
        validateFormulaLimits(formula);
      }
    }
    if (item.fill !== undefined) snapshotString(item.fill, `${seriesPath}.fill`, state);

    const values =
      item.values === undefined
        ? null
        : snapshotChartPointArray(item.values, `${seriesPath}.values`, state, false);
    const categories =
      item.categories === undefined
        ? null
        : snapshotChartPointArray(item.categories, `${seriesPath}.categories`, state, true);
    if (values && categories && values.length !== categories.length) {
      throw new Error(`${seriesPath} values and categories must have equal length`);
    }
  }
}

function snapshotChartPointArray(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
  allowStrings: boolean,
): unknown[] {
  const remaining = SPREADSHEET_SNAPSHOT_LIMITS.chartPointsTotal - state.chartPoints;
  const points = snapshotArray(value, path, Math.max(0, remaining));
  state.chartPoints = snapshotAggregate(
    "spreadsheet snapshot chart points",
    state.chartPoints,
    points.length,
    SPREADSHEET_SNAPSHOT_LIMITS.chartPointsTotal,
  );
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index];
    if (allowStrings && typeof point === "string") {
      snapshotString(point, `${path}[${index}]`, state);
    } else {
      snapshotFiniteNumber(point, `${path}[${index}]`);
    }
  }
  return points;
}

const SNAPSHOT_SPARKLINE_TYPES = new Set<SpreadsheetSparklineType>(["line", "column", "stacked"]);

function validateSnapshotSparklines(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const groups = snapshotArray(value, path, SPREADSHEET_SNAPSHOT_LIMITS.sparklineGroupsPerSheet);
  state.sparklineGroups = snapshotAggregate(
    "spreadsheet snapshot sparkline groups",
    state.sparklineGroups,
    groups.length,
    SPREADSHEET_SNAPSHOT_LIMITS.sparklineGroupsTotal,
  );
  const targetRanges: Array<{ range: RangeAddress; path: string }> = [];
  let sheetCells = 0;
  let sheetPoints = 0;

  for (let index = 0; index < groups.length; index += 1) {
    const groupPath = `${path}[${index}]`;
    const group = snapshotRecord(groups[index], groupPath, [
      "id",
      "type",
      "targetRange",
      "sourceData",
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
    ]);
    snapshotId(group.id, `${groupPath}.id`, "sp", state);
    const type = snapshotString(group.type, `${groupPath}.type`, state);
    if (!SNAPSHOT_SPARKLINE_TYPES.has(type as SpreadsheetSparklineType)) {
      throw new Error(`${groupPath}.type is unsupported`);
    }
    const targetRange = validateSnapshotRange(group.targetRange, `${groupPath}.targetRange`);
    const sourceData = validateSnapshotRangeReference(
      group.sourceData,
      `${groupPath}.sourceData`,
      state,
    );
    const dateAxisRange =
      group.dateAxisRange === null
        ? null
        : validateSnapshotRangeReference(group.dateAxisRange, `${groupPath}.dateAxisRange`, state);
    const dimensions = sparklineDimensions(
      targetRange,
      sourceData.address,
      dateAxisRange?.address ?? null,
      groupPath,
    );
    targetRanges.push({ range: targetRange, path: `${groupPath}.targetRange` });

    sheetCells = snapshotAggregate(
      "worksheet snapshot sparkline cells",
      sheetCells,
      dimensions.targetCells,
      SPREADSHEET_SNAPSHOT_LIMITS.sparklineCellsPerSheet,
    );
    state.sparklineCells = snapshotAggregate(
      "spreadsheet snapshot sparkline cells",
      state.sparklineCells,
      dimensions.targetCells,
      SPREADSHEET_SNAPSHOT_LIMITS.sparklineCellsTotal,
    );
    const readPoints =
      dimensions.sourcePoints + (dateAxisRange ? dimensions.pointsPerSparkline : 0);
    sheetPoints = snapshotAggregate(
      "worksheet snapshot sparkline source points",
      sheetPoints,
      readPoints,
      SPREADSHEET_SNAPSHOT_LIMITS.sparklinePointsPerSheet,
    );
    state.sparklinePoints = snapshotAggregate(
      "spreadsheet snapshot sparkline source points",
      state.sparklinePoints,
      readPoints,
      SPREADSHEET_SNAPSHOT_LIMITS.sparklinePointsTotal,
    );

    snapshotFiniteNumber(group.lineWeight, `${groupPath}.lineWeight`, {
      positive: true,
      maximum: 10,
    });
    snapshotBoolean(group.displayHidden, `${groupPath}.displayHidden`);
    snapshotInteger(group.displayEmptyCellsAs, `${groupPath}.displayEmptyCellsAs`, 0, 2);
    for (const key of [
      "seriesColor",
      "negativeColor",
      "axisColor",
      "markersColor",
      "firstMarkerColor",
      "lastMarkerColor",
      "highMarkerColor",
      "lowMarkerColor",
    ] as const) {
      if (group[key] === null) continue;
      const color = snapshotString(group[key], `${groupPath}.${key}`, state);
      if (!isCanonicalSparklineColor(color)) {
        throw new Error(`${groupPath}.${key} must be a safe hexadecimal color`);
      }
    }

    const markers = snapshotRecord(group.markers, `${groupPath}.markers`, [
      "show",
      "high",
      "low",
      "first",
      "last",
      "negative",
    ]);
    for (const key of ["show", "high", "low", "first", "last", "negative"] as const) {
      snapshotBoolean(markers[key], `${groupPath}.markers.${key}`);
    }
    const axis = snapshotRecord(group.axis, `${groupPath}.axis`, [
      "showAxis",
      "manualMin",
      "manualMax",
      "rightToLeft",
    ]);
    snapshotBoolean(axis.showAxis, `${groupPath}.axis.showAxis`);
    snapshotBoolean(axis.rightToLeft, `${groupPath}.axis.rightToLeft`);
    const manualMin =
      axis.manualMin === null
        ? null
        : snapshotFiniteNumber(axis.manualMin, `${groupPath}.axis.manualMin`);
    const manualMax =
      axis.manualMax === null
        ? null
        : snapshotFiniteNumber(axis.manualMax, `${groupPath}.axis.manualMax`);
    if (manualMin !== null && manualMax !== null && manualMin >= manualMax) {
      throw new Error(`${groupPath}.axis manualMin must be less than manualMax`);
    }
  }
  assertSnapshotRangesDoNotOverlap(targetRanges, "sparkline target");
}

function validateSnapshotRangeReference(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): SerializedRangeReference {
  const reference = snapshotRecord(value, path, ["sheetId", "address"]);
  const sheetId = snapshotString(reference.sheetId, `${path}.sheetId`, state, true);
  if (!sheetId.startsWith("ws/") || sheetId.length === 3) {
    throw new Error(`${path}.sheetId must use the ws/ object-id namespace`);
  }
  state.sparklineSheetReferences.push({ id: sheetId, path: `${path}.sheetId` });
  return {
    sheetId,
    address: validateSnapshotRange(reference.address, `${path}.address`),
  };
}

function validateSnapshotDataValidations(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const entries = snapshotArray(
    value === undefined ? [] : value,
    path,
    SPREADSHEET_SNAPSHOT_LIMITS.dataValidationsPerSheet,
  );
  state.dataValidations = snapshotAggregate(
    "spreadsheet snapshot data validations",
    state.dataValidations,
    entries.length,
    SPREADSHEET_SNAPSHOT_LIMITS.dataValidationsTotal,
  );
  for (let index = 0; index < entries.length; index += 1) {
    const entryPath = `${path}[${index}]`;
    const entry = snapshotRecord(entries[index], entryPath, ["range", "config"]);
    validateSnapshotRange(entry.range, `${entryPath}.range`);
    const config = snapshotRecord(entry.config, `${entryPath}.config`, ["rule"]);
    validateSnapshotConfig(config.rule, `${entryPath}.config.rule`, state, true);
  }
}

function validateSnapshotConditionalFormattings(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const entries = snapshotArray(
    value === undefined ? [] : value,
    path,
    SPREADSHEET_SNAPSHOT_LIMITS.conditionalFormatsPerSheet,
  );
  state.conditionalFormats = snapshotAggregate(
    "spreadsheet snapshot conditional formats",
    state.conditionalFormats,
    entries.length,
    SPREADSHEET_SNAPSHOT_LIMITS.conditionalFormatsTotal,
  );
  for (let index = 0; index < entries.length; index += 1) {
    const entryPath = `${path}[${index}]`;
    const entry = snapshotRecord(entries[index], entryPath, ["range", "ruleType", "config"]);
    validateSnapshotRange(entry.range, `${entryPath}.range`);
    normalizeConditionalFormatRuleType(
      snapshotString(entry.ruleType, `${entryPath}.ruleType`, state, true),
    );
    validateSnapshotConfig(entry.config, `${entryPath}.config`, state, true);
  }
}

function validateSerializedComment(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const thread = snapshotRecord(value, path, ["id", "sheetId", "cell", "resolved", "comments"]);
  snapshotId(thread.id, `${path}.id`, "th", state);
  const sheetId = snapshotString(thread.sheetId, `${path}.sheetId`, state, true);
  if (!state.worksheetIds.has(sheetId)) throw new Error(`${path}.sheetId references no worksheet`);
  validateSnapshotCellAddress(thread.cell, `${path}.cell`);
  snapshotBoolean(thread.resolved, `${path}.resolved`);
  const comments = snapshotArray(
    thread.comments,
    `${path}.comments`,
    SPREADSHEET_SNAPSHOT_LIMITS.commentsPerThread,
    1,
  );
  state.comments = snapshotAggregate(
    "spreadsheet snapshot comments",
    state.comments,
    comments.length,
    SPREADSHEET_SNAPSHOT_LIMITS.commentsTotal,
  );
  for (let index = 0; index < comments.length; index += 1) {
    const commentPath = `${path}.comments[${index}]`;
    const comment = snapshotRecord(comments[index], commentPath, ["author", "text", "createdAt"]);
    snapshotString(comment.author, `${commentPath}.author`, state);
    snapshotString(comment.text, `${commentPath}.text`, state);
    const createdAt = snapshotString(comment.createdAt, `${commentPath}.createdAt`, state);
    const timestamp = new Date(createdAt);
    if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== createdAt)
      throw new Error(`${commentPath}.createdAt must be canonical ISO-8601 UTC`);
  }
}

/**
 * Reject overlapping merge rectangles in O(n log C), where C is the fixed XLSX column bound.
 * Row-end events run before row-start events so merely adjacent ranges remain valid.
 */
function assertSnapshotRangesDoNotOverlap(
  ranges: readonly { range: RangeAddress; path: string }[],
  label = "merge",
): void {
  if (ranges.length < 2) return;
  const events: Array<{
    row: number;
    delta: -1 | 1;
    col: number;
    endCol: number;
    path: string;
  }> = [];
  for (const { range, path } of ranges) {
    events.push({
      row: range.row,
      delta: 1,
      col: range.col,
      endCol: range.col + range.colCount - 1,
      path,
    });
    events.push({
      row: range.row + range.rowCount,
      delta: -1,
      col: range.col,
      endCol: range.col + range.colCount - 1,
      path,
    });
  }
  events.sort((left, right) => left.row - right.row || left.delta - right.delta);

  let treeSize = 1;
  while (treeSize < EXCEL_MAX_COLUMNS) treeSize *= 2;
  const maximum = new Int32Array(treeSize * 2);
  const lazy = new Int32Array(treeSize * 2);

  const add = (
    node: number,
    nodeStart: number,
    nodeEnd: number,
    start: number,
    end: number,
    delta: number,
  ): void => {
    if (start <= nodeStart && nodeEnd <= end) {
      maximum[node] = maximum[node]! + delta;
      lazy[node] = lazy[node]! + delta;
      return;
    }
    const middle = (nodeStart + nodeEnd) >>> 1;
    if (start <= middle) add(node * 2, nodeStart, middle, start, end, delta);
    if (end > middle) add(node * 2 + 1, middle + 1, nodeEnd, start, end, delta);
    maximum[node] = lazy[node]! + Math.max(maximum[node * 2]!, maximum[node * 2 + 1]!);
  };

  const query = (
    node: number,
    nodeStart: number,
    nodeEnd: number,
    start: number,
    end: number,
    inherited: number,
  ): number => {
    if (start <= nodeStart && nodeEnd <= end) return inherited + maximum[node]!;
    const nextInherited = inherited + lazy[node]!;
    const middle = (nodeStart + nodeEnd) >>> 1;
    let result = 0;
    if (start <= middle) result = query(node * 2, nodeStart, middle, start, end, nextInherited);
    if (end > middle) {
      result = Math.max(
        result,
        query(node * 2 + 1, middle + 1, nodeEnd, start, end, nextInherited),
      );
    }
    return result;
  };

  for (const event of events) {
    if (event.delta === 1 && query(1, 0, treeSize - 1, event.col, event.endCol, 0) > 0) {
      throw new Error(`Overlapping ${label} range at ${event.path}`);
    }
    add(1, 0, treeSize - 1, event.col, event.endCol, event.delta);
  }
}
