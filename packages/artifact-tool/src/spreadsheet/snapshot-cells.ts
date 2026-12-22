import {
  type CellAddress,
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  type RangeAddress,
  assertRange,
} from "../spreadsheet-address";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SnapshotValidationState } from "./serialized";
import {
  snapshotBoolean,
  snapshotEnum,
  snapshotFiniteNumber,
  snapshotInteger,
  snapshotRecord,
  snapshotString,
} from "./snapshot-values";

export function validateSnapshotCellValue(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    snapshotString(value, path, state);
    return;
  }
  if (typeof value === "number") {
    snapshotFiniteNumber(value, path);
    return;
  }
  if (value !== null && typeof value === "object") {
    const tagged = snapshotRecord(value, path, ["type", "value"]);
    if (tagged.type !== "date") {
      throw new TypeError(`${path}.type must be date`);
    }
    const iso = snapshotString(tagged.value, `${path}.value`, state);
    const timestamp = new Date(iso);
    if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== iso) {
      throw new TypeError(`${path}.value must be canonical ISO-8601 UTC`);
    }
    return;
  }
  throw new TypeError(`${path} must be a finite spreadsheet cell value`);
}

export function validateSnapshotCellFormat(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const format = snapshotRecord(
    value,
    path,
    [],
    [
      "fill",
      "font",
      "numberFormat",
      "borders",
      "horizontalAlignment",
      "verticalAlignment",
      "wrapText",
    ],
  );
  if (format.fill !== undefined) snapshotString(format.fill, `${path}.fill`, state);
  if (format.numberFormat !== undefined) {
    snapshotString(format.numberFormat, `${path}.numberFormat`, state);
  }
  if (format.wrapText !== undefined) snapshotBoolean(format.wrapText, `${path}.wrapText`);
  if (format.horizontalAlignment !== undefined) {
    snapshotEnum(format.horizontalAlignment, `${path}.horizontalAlignment`, [
      "left",
      "center",
      "right",
      "justify",
    ]);
  }
  if (format.verticalAlignment !== undefined) {
    snapshotEnum(format.verticalAlignment, `${path}.verticalAlignment`, [
      "top",
      "center",
      "bottom",
    ]);
  }
  if (format.font !== undefined) validateSnapshotFont(format.font, `${path}.font`, state);
  if (format.borders !== undefined) {
    validateSnapshotBorders(format.borders, `${path}.borders`, state);
  }
}

function validateSnapshotFont(value: unknown, path: string, state: SnapshotValidationState): void {
  const font = snapshotRecord(
    value,
    path,
    [],
    ["name", "size", "bold", "italic", "underline", "color"],
  );
  for (const key of ["name", "color"] as const) {
    if (font[key] !== undefined) snapshotString(font[key], `${path}.${key}`, state);
  }
  if (font.size !== undefined) {
    snapshotFiniteNumber(font.size, `${path}.size`, {
      positive: true,
      maximum: SPREADSHEET_SNAPSHOT_LIMITS.fontSize,
    });
  }
  for (const key of ["bold", "italic", "underline"] as const) {
    if (font[key] !== undefined) snapshotBoolean(font[key], `${path}.${key}`);
  }
}

function validateSnapshotBorders(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const borders = snapshotRecord(
    value,
    path,
    [],
    [
      "preset",
      "style",
      "color",
      "top",
      "bottom",
      "left",
      "right",
      "insideHorizontal",
      "insideVertical",
    ],
  );
  if (borders.preset !== undefined) {
    snapshotEnum(borders.preset, `${path}.preset`, [
      "none",
      "outside",
      "inside",
      "all",
      "doubleBottom",
    ]);
  }
  for (const key of ["style", "color"] as const) {
    if (borders[key] !== undefined) snapshotString(borders[key], `${path}.${key}`, state);
  }
  for (const key of [
    "top",
    "bottom",
    "left",
    "right",
    "insideHorizontal",
    "insideVertical",
  ] as const) {
    if (borders[key] === undefined) continue;
    const border = snapshotRecord(borders[key], `${path}.${key}`, [], ["style", "color", "weight"]);
    if (border.style !== undefined) snapshotString(border.style, `${path}.${key}.style`, state);
    if (border.color !== undefined) snapshotString(border.color, `${path}.${key}.color`, state);
    if (border.weight !== undefined) {
      snapshotFiniteNumber(border.weight, `${path}.${key}.weight`, {
        nonNegative: true,
        maximum: SPREADSHEET_SNAPSHOT_LIMITS.borderWeight,
      });
    }
  }
}

export function validateSnapshotRange(value: unknown, path: string): RangeAddress {
  const range = snapshotRecord(value, path, ["row", "col", "rowCount", "colCount"]);
  const result = {
    row: snapshotInteger(range.row, `${path}.row`, 0, EXCEL_MAX_ROWS - 1),
    col: snapshotInteger(range.col, `${path}.col`, 0, EXCEL_MAX_COLUMNS - 1),
    rowCount: snapshotInteger(range.rowCount, `${path}.rowCount`, 1, EXCEL_MAX_ROWS),
    colCount: snapshotInteger(range.colCount, `${path}.colCount`, 1, EXCEL_MAX_COLUMNS),
  };
  try {
    assertRange(result);
  } catch (cause) {
    throw new Error(`${path} exceeds XLSX bounds`, { cause });
  }
  return result;
}

export function validateSnapshotCellAddress(value: unknown, path: string): CellAddress {
  const address = snapshotRecord(value, path, ["row", "col"]);
  return {
    row: snapshotInteger(address.row, `${path}.row`, 0, EXCEL_MAX_ROWS - 1),
    col: snapshotInteger(address.col, `${path}.col`, 0, EXCEL_MAX_COLUMNS - 1),
  };
}
