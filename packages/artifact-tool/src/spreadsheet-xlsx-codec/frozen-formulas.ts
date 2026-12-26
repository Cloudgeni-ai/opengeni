import {
  EDITABLE_ARTIFACT_IMPORT_FORMULA_CELL_MAX_CHARACTERS,
  EDITABLE_ARTIFACT_IMPORT_FORMULA_MAX_CELLS,
  type EditableArtifactImportFormulaCells,
  type EditableArtifactImportFormulaValues,
} from "@opengeni/contracts/editable-artifacts";
import { type RangeAddress, formatCellAddress, parseRangeAddress } from "../spreadsheet-address";
import { validateSupportedFormula } from "../spreadsheet-formula";
import { forEachCell } from "./cell-values";

type Run = { sheet: string; column: number; lastColumn: number; first: number; last: number };

/** Cells as runs down a column and whole ranges, in reading order, up to a fixed number. */
class CellList {
  private readonly runs: Run[] = [];
  private readonly open = new Map<number, Run>();
  private more = 0;

  startSheet(): void {
    this.open.clear();
  }

  add(sheet: string, row: number, column: number): void {
    const run = this.open.get(column);
    if (run?.last === row - 1) {
      run.last = row;
      return;
    }
    const started = { sheet, column, lastColumn: column, first: row, last: row };
    if (this.push(started, 1)) this.open.set(column, started);
  }

  addRange(sheet: string, { row, col, rowCount, colCount }: RangeAddress): void {
    this.push(
      { sheet, column: col, lastColumn: col + colCount - 1, first: row, last: row + rowCount - 1 },
      rowCount * colCount,
    );
  }

  private push(run: Run, cells: number): boolean {
    if (this.runs.length < EDITABLE_ARTIFACT_IMPORT_FORMULA_MAX_CELLS) {
      this.runs.push(run);
      return true;
    }
    this.more += cells;
    return false;
  }

  isEmpty(): boolean {
    return this.runs.length === 0;
  }

  list(): EditableArtifactImportFormulaCells {
    return { cells: this.runs.map(formatRun), more: this.more };
  }
}

/**
 * The formulas of a workbook that its editable copy holds as the value saved in the file, and the
 * dates it holds as the text written there.
 */
export class FrozenFormulas {
  private readonly saved = new CellList();
  private readonly empty = new CellList();
  private readonly dates = new CellList();
  private sheet = "";

  /** `unsupported`: whether preflight found formulas the editable model cannot hold. */
  constructor(private readonly unsupported: boolean) {}

  startSheet(name: string): void {
    this.sheet = name;
    this.saved.startSheet();
    this.empty.startSheet();
    this.dates.startSheet();
  }

  supports(formula: string): boolean {
    if (!this.unsupported) return true;
    try {
      validateSupportedFormula(formula);
      return true;
    } catch {
      return false;
    }
  }

  add(row: number, column: number, hasSavedValue: boolean): void {
    (hasSavedValue ? this.saved : this.empty).add(this.sheet, row, column);
  }

  /** Adds every cell a formula fills; `hasSavedValue` tells for each. */
  addRange(range: RangeAddress, hasSavedValue: (row: number, column: number) => boolean): void {
    const missing: Array<{ row: number; col: number }> = [];
    forEachCell(range, (row, col) => {
      if (!hasSavedValue(row, col)) missing.push({ row, col });
    });
    if (missing.length === 0) this.saved.addRange(this.sheet, range);
    else if (missing.length === range.rowCount * range.colCount) {
      this.empty.addRange(this.sheet, range);
    } else {
      let next = 0;
      forEachCell(range, (row, col) => {
        const isMissing = missing[next]?.row === row && missing[next]?.col === col;
        if (isMissing) next += 1;
        this.add(row, col, !isMissing);
      });
    }
  }

  /** A cell the file marks as a date, holding text that is not a clear one. */
  addUnreadDate(row: number, column: number): void {
    this.dates.add(this.sheet, row, column);
  }

  /** Whether any formula is held as a value. */
  any(): boolean {
    return !this.saved.isEmpty() || !this.empty.isEmpty();
  }

  values(): EditableArtifactImportFormulaValues | undefined {
    if (!this.any() && this.dates.isEmpty()) return undefined;
    return {
      saved: this.saved.list(),
      empty: this.empty.list(),
      ...(this.dates.isEmpty() ? {} : { dates: this.dates.list() }),
    };
  }
}

/** The range, if it starts at this cell and holds others. */
export function filledFrom(
  row: number,
  column: number,
  reference: string | undefined,
): RangeAddress | undefined {
  if (reference === undefined) return undefined;
  try {
    const range = parseRangeAddress(reference);
    const starts = range.row === row && range.col === column;
    return starts && range.rowCount * range.colCount > 1 ? range : undefined;
  } catch {
    return undefined;
  }
}

function formatRun({ sheet, column, lastColumn, first, last }: Run): string {
  const start = formatCellAddress({ row: first, col: column });
  const end = formatCellAddress({ row: last, col: lastColumn });
  const cells = start === end ? start : `${start}:${end}`;
  return `${sheetReference(sheet)}!${cells}`.slice(
    0,
    EDITABLE_ARTIFACT_IMPORT_FORMULA_CELL_MAX_CHARACTERS,
  );
}

/** Quotes a sheet name the way Excel does when it could read as anything else. */
function sheetReference(name: string): string {
  const visible = name.replace(
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    "",
  );
  const plain =
    /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(visible) &&
    !/^(?:[a-z]{1,3}\d+|r\d*c\d*|r\d*|c\d*)$/iu.test(visible);
  return plain ? visible : `'${visible.replaceAll("'", "''")}'`;
}
