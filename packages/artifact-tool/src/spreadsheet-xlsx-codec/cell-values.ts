import type ExcelJS from "exceljs";
import type { RangeAddress } from "../spreadsheet-address";
import type { CellValue, FormulaErrorValue, FormulaResult } from "../spreadsheet-types";

export function formulaResultForExcel(
  value: FormulaResult,
): number | string | boolean | Date | ExcelJS.CellErrorValue | undefined {
  if (value === null) return undefined;
  if (typeof value === "string" && isFormulaError(value)) {
    if (value === "#CYCLE!") return { error: "#VALUE!" };
    return { error: value };
  }
  return value;
}

/** Characters a plain XML text node loses, and text that already reads as an escape. */
// eslint-disable-next-line no-control-regex
const ESCAPED_CELL_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f\ufffe\uffff]|_(?=x[0-9A-Fa-f]{4}_)/g;

/** Writes text the way Excel does: `_xHHHH_` for characters XML cannot carry. */
export function exportCellValue(value: CellValue): ExcelJS.CellValue {
  if (typeof value !== "string") return value;
  return value.replace(
    ESCAPED_CELL_TEXT,
    (character) => `_x${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}_`,
  );
}

export function normalizeFormula(formula: string): string {
  return formula.startsWith("=") ? formula : `=${formula}`;
}

export function copyArrayBuffer(value: ArrayBuffer): ArrayBuffer {
  return new Uint8Array(value).slice().buffer;
}

function isFormulaError(value: string): value is FormulaErrorValue {
  return ["#DIV/0!", "#N/A", "#NAME?", "#NUM!", "#REF!", "#VALUE!", "#CYCLE!"].includes(value);
}

export function forEachCell(
  address: RangeAddress,
  callback: (row: number, col: number) => void,
): void {
  for (let row = address.row; row < address.row + address.rowCount; row += 1) {
    for (let col = address.col; col < address.col + address.colCount; col += 1) callback(row, col);
  }
}
