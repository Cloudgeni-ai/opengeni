import { type RangeAddress, parseRangeAddress } from "../spreadsheet-address";
import { normalizeLiveString } from "./cell-values";

export function validateSheetName(name: string): string {
  const value = name.trim();
  if (!value || value.length > 31 || /[\\/?*[\]:]/.test(value))
    throw new Error(`Invalid worksheet name: ${name}`);
  return value;
}

export function validateTableName(name: unknown): string {
  const value = normalizeLiveString(name, "table name");
  if (value.length === 0) throw new TypeError("Table name must not be empty");
  return value;
}

export function assertSameShape(a: RangeAddress, b: RangeAddress): void {
  if (a.rowCount !== b.rowCount || a.colCount !== b.colCount)
    throw new Error("Source and destination ranges must have the same shape");
}

export function sameRange(a: RangeAddress, b: RangeAddress): boolean {
  return (
    a.row === b.row && a.col === b.col && a.rowCount === b.rowCount && a.colCount === b.colCount
  );
}

export function rangesOverlap(a: RangeAddress, b: RangeAddress): boolean {
  return (
    a.row < b.row + b.rowCount &&
    b.row < a.row + a.rowCount &&
    a.col < b.col + b.colCount &&
    b.col < a.col + a.colCount
  );
}

export function quoteSheetName(name: string): string {
  return `'${name.replaceAll("'", "''")}'`;
}

export function unquoteSheetName(name: string): string {
  return name.startsWith("'") && name.endsWith("'")
    ? name.slice(1, -1).replaceAll("''", "'")
    : name;
}

export function parseQualifiedRange(input: string): {
  sheetName: string | null;
  address: RangeAddress;
} {
  const separator = input.lastIndexOf("!");
  if (separator < 0) return { sheetName: null, address: parseRangeAddress(input) };
  const sheetName = unquoteSheetName(input.slice(0, separator).trim());
  if (!sheetName) throw new Error(`Invalid sheet-qualified range: ${input}`);
  return {
    sheetName,
    address: parseRangeAddress(input.slice(separator + 1)),
  };
}
