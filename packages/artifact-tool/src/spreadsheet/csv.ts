import type { CellValue } from "../spreadsheet-types";
import type { Matrix } from "./contract";

export function parseCsv(input: string, delimiter: string): Matrix<CellValue> {
  if (delimiter.length !== 1) throw new Error("CSV delimiter must be one character");
  // Excel marks UTF-8 CSV files with a byte order mark; it is not part of the first cell.
  if (input.startsWith("\ufeff")) input = input.slice(1);
  if (input.length === 0) return [];
  const rows: Matrix<CellValue> = [];
  let row: CellValue[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index <= input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else if (char === undefined) throw new Error("Unterminated quoted CSV field");
      else field += char;
    } else if (char === '"' && field.length === 0) quoted = true;
    else if (char === delimiter) {
      row.push(coerceCsv(field));
      field = "";
    } else if (char === "\n" || char === undefined) {
      row.push(coerceCsv(field.replace(/\r$/, "")));
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (
    rows.length > 1 &&
    rows.at(-1)?.length === 1 &&
    rows.at(-1)?.[0] === null &&
    input.endsWith("\n")
  )
    rows.pop();
  return rows;
}

function coerceCsv(value: string): CellValue {
  if (value === "") return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value)) {
    // Postcodes, phone and article numbers lose their leading zeros as numbers.
    if (/^-?0\d/.test(value)) return value;
    const number = Number(value);
    return representable(value, number) ? number : value;
  }
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === "true";
  return value;
}

/** Card, account and order numbers past 2^53 would come back as another number, so they stay text. */
function representable(value: string, number: number): boolean {
  if (!Number.isFinite(number)) return false;
  return !/^-?\d+$/.test(value) || Number.isSafeInteger(number) || BigInt(value) === BigInt(number);
}
