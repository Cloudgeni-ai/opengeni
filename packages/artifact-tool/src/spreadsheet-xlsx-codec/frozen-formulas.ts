import {
  EDITABLE_ARTIFACT_IMPORT_FORMULA_CELL_MAX_CHARACTERS,
  EDITABLE_ARTIFACT_IMPORT_FORMULA_MAX_CELLS,
  type EditableArtifactImportFormulaCells,
  type EditableArtifactImportFormulaValues,
} from "@opengeni/contracts/editable-artifacts";
import { type RangeAddress, formatCellAddress, parseRangeAddress } from "../spreadsheet-address";
import { validateSupportedFormula } from "../spreadsheet-formula";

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

  list(): EditableArtifactImportFormulaCells {
    return { cells: this.runs.map(formatRun), more: this.more };
  }
}

/** The formulas of a workbook that its editable copy holds as the value saved in the file. */
export class FrozenFormulas {
  private readonly saved = new CellList();
  private readonly empty = new CellList();
  private sheet = "";

  /** `unsupported`: whether preflight found formulas the editable model cannot hold. */
  constructor(private readonly unsupported: boolean) {}

  startSheet(name: string): void {
    this.sheet = name;
    this.saved.startSheet();
    this.empty.startSheet();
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

  /** `range`: every cell the formula fills, when it fills more than its own. */
  add(row: number, column: number, hasSavedValue: boolean, range?: string): void {
    const list = hasSavedValue ? this.saved : this.empty;
    const filled = range === undefined ? undefined : filledFrom(row, column, range);
    if (filled) list.addRange(this.sheet, filled);
    else list.add(this.sheet, row, column);
  }

  values(): EditableArtifactImportFormulaValues | undefined {
    const saved = this.saved.list();
    const empty = this.empty.list();
    return saved.cells.length + empty.cells.length > 0 ? { saved, empty } : undefined;
  }
}

/** The range, if it starts at this cell and holds others. */
function filledFrom(row: number, column: number, reference: string): RangeAddress | undefined {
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
