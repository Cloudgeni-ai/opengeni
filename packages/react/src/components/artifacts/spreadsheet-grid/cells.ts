import type { CSSProperties } from "react";
import type { OpenGeniText } from "../../../messages/runtime";
import type { SpreadsheetCanvasCellFormat } from "../spreadsheet-canvas";
import type { CellCoordinate, SpreadsheetSelection } from "./types";

export const MAX_ROWS = 1_048_576;

export const MAX_COLUMNS = 16_384;

const MAX_CLIPBOARD_INPUT_BYTES = 4 * 1024 * 1024;

export const MAX_CLIPBOARD_CELLS = 65_536;

export const EMPTY_DIMENSIONS: readonly (readonly [number, number])[] = [];

export function columnName(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}

export function cellName(cell: CellCoordinate): string {
  return `${columnName(cell.col)}${cell.row + 1}`;
}

export function normalizeSelection(selection: SpreadsheetSelection) {
  return {
    top: Math.min(selection.anchor.row, selection.focus.row),
    bottom: Math.max(selection.anchor.row, selection.focus.row),
    left: Math.min(selection.anchor.col, selection.focus.col),
    right: Math.max(selection.anchor.col, selection.focus.col),
  };
}

export function selectionName(selection: SpreadsheetSelection): string {
  const normalized = normalizeSelection(selection);
  const first = cellName({ row: normalized.top, col: normalized.left });
  const last = cellName({ row: normalized.bottom, col: normalized.right });
  return first === last ? first : `${first}:${last}`;
}

export function isCellSelected(selection: SpreadsheetSelection, row: number, col: number): boolean {
  const normalized = normalizeSelection(selection);
  return (
    row >= normalized.top &&
    row <= normalized.bottom &&
    col >= normalized.left &&
    col <= normalized.right
  );
}

export function parseCellInput(input: string): string | number | boolean | null {
  if (input === "") return null;
  const normalized = input.trim();
  if (/^(?:true|false)$/i.test(normalized)) return normalized.toLowerCase() === "true";
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) {
    const number = Number(normalized);
    if (Number.isFinite(number)) return number;
  }
  return input;
}

type ParsedSpreadsheetClipboard = Readonly<{
  rows: number;
  columns: number;
  inputs: readonly string[];
}>;

/** Bounded RFC-4180-style TSV parser for Excel/Sheets `text/plain` clipboard data. */
export function parseSpreadsheetClipboard(
  t: OpenGeniText,
  input: string,
): ParsedSpreadsheetClipboard {
  if (new TextEncoder().encode(input).byteLength > MAX_CLIPBOARD_INPUT_BYTES) {
    throw new Error(t("artifacts.spreadsheetGrid.clipboardDataIsTooLarge"));
  }
  const records: string[][] = [[]];
  let field = "";
  let quoted = false;
  let endedWithRecordSeparator = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!;
    if (quoted) {
      if (character === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      endedWithRecordSeparator = false;
      continue;
    }
    if (character === '"' && field.length === 0) {
      quoted = true;
      endedWithRecordSeparator = false;
    } else if (character === "\t") {
      records.at(-1)!.push(field);
      field = "";
      endedWithRecordSeparator = false;
    } else if (character === "\r" || character === "\n") {
      records.at(-1)!.push(field);
      field = "";
      records.push([]);
      if (character === "\r" && input[index + 1] === "\n") index += 1;
      endedWithRecordSeparator = true;
    } else {
      field += character;
      endedWithRecordSeparator = false;
    }
  }
  if (quoted) throw new Error(t("artifacts.spreadsheetGrid.clipboardDataContainsAnUnterminated"));
  if (endedWithRecordSeparator) records.pop();
  else records.at(-1)!.push(field);
  if (records.length === 0) records.push([""]);
  const columns = Math.max(1, ...records.map((record) => record.length));
  const cellCount = records.length * columns;
  if (cellCount > MAX_CLIPBOARD_CELLS) {
    throw new Error(t("artifacts.spreadsheetGrid.clipboardRangeIsTooLarge"));
  }
  const inputs = records.flatMap((record) => [
    ...record,
    ...Array.from({ length: columns - record.length }, () => ""),
  ]);
  return Object.freeze({ rows: records.length, columns, inputs: Object.freeze(inputs) });
}

export function escapeSpreadsheetClipboardField(input: string): string {
  return /["\t\r\n]/u.test(input) ? `"${input.replaceAll('"', '""')}"` : input;
}

export function cellStyle(format: SpreadsheetCanvasCellFormat): CSSProperties {
  return {
    background: format.fill,
    color: format.font?.color,
    fontFamily: format.font?.name,
    fontSize: format.font?.size,
    fontWeight: format.font?.bold ? 600 : undefined,
    fontStyle: format.font?.italic ? "italic" : undefined,
    textDecoration: format.font?.underline ? "underline" : undefined,
    textAlign: format.horizontalAlignment,
    justifyContent:
      format.horizontalAlignment === "center"
        ? "center"
        : format.horizontalAlignment === "right"
          ? "flex-end"
          : "flex-start",
    alignItems:
      format.verticalAlignment === "top"
        ? "flex-start"
        : format.verticalAlignment === "bottom"
          ? "flex-end"
          : "center",
    whiteSpace: format.wrapText ? "normal" : "nowrap",
  };
}
