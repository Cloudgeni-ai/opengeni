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

export function exportCellValue(value: CellValue): ExcelJS.CellValue {
  return value;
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
