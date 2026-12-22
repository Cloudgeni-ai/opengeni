import type { RangeAddress } from "../spreadsheet-address";
import { type FormulaEvaluationLimits, validateFormulaLimits } from "../spreadsheet-formula";
import type { CellData, CellFormat, CellValue, FormulaResult } from "../spreadsheet-types";
import type { Matrix } from "./contract";
import { DEFAULT_CELL, normalizedCellFormats } from "./internal";
import {
  SPREADSHEET_SNAPSHOT_LIMITS,
  type SerializedCellValue,
  type SnapshotValidationState,
} from "./serialized";
import { validateSnapshotCellFormat } from "./snapshot-cells";
import { boundedUtf8Bytes } from "./snapshot-values";

export function normalizeCellValue(value: CellValue | undefined): CellValue {
  if (value === undefined || value === null || typeof value === "boolean") {
    return value ?? null;
  }
  if (typeof value === "string") return normalizeLiveString(value, "cell value");
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Cell numbers must be finite");
    return value;
  }
  if (value instanceof Date) {
    const timestamp = Date.prototype.getTime.call(value);
    if (!Number.isFinite(timestamp)) throw new TypeError("Cell dates must be valid");
    return new Date(timestamp);
  }
  throw new TypeError("Unsupported spreadsheet cell value");
}

export function normalizeLiveString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
  boundedUtf8Bytes(value, SPREADSHEET_SNAPSHOT_LIMITS.stringBytesEach, label);
  return value;
}

export function normalizeLiveFormula(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  const formula = normalizeLiveString(value, label);
  validateFormulaLimits(formula);
  return formula;
}

export function detachCellValue<T extends FormulaResult>(value: T): T {
  return (value instanceof Date ? new Date(Date.prototype.getTime.call(value)) : value) as T;
}

export function detachCellData(data: Readonly<CellData>): CellData {
  if (!(data.value instanceof Date)) return data as CellData;
  return Object.freeze({
    value: detachCellValue(data.value),
    formula: data.formula,
    format: data.format,
  });
}

export function normalizeCellFormat(value: CellFormat): CellFormat {
  if (typeof value === "object" && value !== null && normalizedCellFormats.has(value)) {
    return value;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === 0
  ) {
    return DEFAULT_CELL.format;
  }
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
  validateSnapshotCellFormat(value, "cell format", state);
  const normalized = structuredClone(value);
  if (normalized.font) Object.freeze(normalized.font);
  if (normalized.borders) {
    for (const key of [
      "top",
      "bottom",
      "left",
      "right",
      "insideHorizontal",
      "insideVertical",
    ] as const) {
      if (normalized.borders[key]) Object.freeze(normalized.borders[key]);
    }
    Object.freeze(normalized.borders);
  }
  Object.freeze(normalized);
  normalizedCellFormats.add(normalized);
  return normalized;
}

export function serializeCellValue(value: CellValue): SerializedCellValue {
  return value instanceof Date ? { type: "date", value: value.toISOString() } : value;
}

export function normalizeFormula(
  formula: string,
  limits?: Partial<FormulaEvaluationLimits>,
): string {
  // Gate the caller-owned string before trim/prepend can allocate a second oversized copy.
  validateFormulaLimits(formula, limits);
  const trimmed = formula.trim();
  const normalized = trimmed.startsWith("=") ? trimmed : `=${trimmed}`;
  validateFormulaLimits(normalized, limits);
  return normalized;
}

function maxColumns<T>(rows: Matrix<T>): number {
  return rows.reduce((max, row) => Math.max(max, row.length), 0);
}

export function assertRectangularMatrix<T>(values: Matrix<T>): number {
  if (values.length === 0) return 0;
  const columns = values[0]?.length ?? 0;
  if (values.some((row) => row.length !== columns))
    throw new Error("Matrix rows must have equal length");
  return columns;
}

export function rectangularize<T>(values: Matrix<T>, fill: T): Matrix<T> {
  const columns = maxColumns(values);
  return values.map((row) => Array.from({ length: columns }, (_, col) => row[col] ?? fill));
}

export function assertMatrixShape<T>(values: Matrix<T>, rows: number, columns: number): void {
  if (values.length !== rows || values.some((row) => row.length !== columns))
    throw new Error(`Matrix must be ${rows}x${columns}`);
}

export function matrix<T>(
  rows: number,
  columns: number,
  getter: (rowIndex: number, colIndex: number) => T,
): Matrix<T> {
  return Array.from({ length: rows }, (_rowValue, rowIndex) =>
    Array.from({ length: columns }, (_columnValue, colIndex) => getter(rowIndex, colIndex)),
  );
}

export function eachCell(
  address: RangeAddress,
  callback: (row: number, col: number, relativeRow: number, relativeCol: number) => void,
): void {
  for (let relativeRow = 0; relativeRow < address.rowCount; relativeRow += 1)
    for (let relativeCol = 0; relativeCol < address.colCount; relativeCol += 1)
      callback(address.row + relativeRow, address.col + relativeCol, relativeRow, relativeCol);
}

export function mergeCellFormat(current: CellFormat, update: CellFormat): CellFormat {
  return {
    ...current,
    ...update,
    ...(update.font ? { font: { ...current.font, ...update.font } } : {}),
    ...(update.borders ? { borders: { ...current.borders, ...update.borders } } : {}),
  };
}

export function truncateCell(value: FormulaResult, maxChars: number): FormulaResult {
  if (typeof value !== "string" || value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function reviveValue(value: SerializedCellValue): CellValue {
  return value !== null && typeof value === "object" ? new Date(value.value) : value;
}
