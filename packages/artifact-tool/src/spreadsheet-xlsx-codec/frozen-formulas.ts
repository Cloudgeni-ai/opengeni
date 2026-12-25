import {
  EDITABLE_ARTIFACT_IMPORT_FORMULA_CELL_MAX_CHARACTERS,
  EDITABLE_ARTIFACT_IMPORT_FORMULA_MAX_CELLS,
  type EditableArtifactImportFormulaCells,
  type EditableArtifactImportFormulaValues,
} from "@opengeni/contracts/editable-artifacts";
import { formatCellAddress } from "../spreadsheet-address";
import { validateSupportedFormula } from "../spreadsheet-formula";

type Run = { sheet: string; column: number; first: number; last: number };

/** Cells as runs down a column, in reading order, up to a fixed number of runs. */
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
    } else if (this.runs.length < EDITABLE_ARTIFACT_IMPORT_FORMULA_MAX_CELLS) {
      const started = { sheet, column, first: row, last: row };
      this.runs.push(started);
      this.open.set(column, started);
    } else this.more += 1;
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

  add(row: number, column: number, hasSavedValue: boolean): void {
    (hasSavedValue ? this.saved : this.empty).add(this.sheet, row, column);
  }

  values(): EditableArtifactImportFormulaValues | undefined {
    const saved = this.saved.list();
    const empty = this.empty.list();
    return saved.cells.length + empty.cells.length > 0 ? { saved, empty } : undefined;
  }
}

function formatRun({ sheet, column, first, last }: Run): string {
  const start = formatCellAddress({ row: first, col: column });
  const cells =
    first === last ? start : `${start}:${formatCellAddress({ row: last, col: column })}`;
  return `${sheetReference(sheet)}!${cells}`.slice(
    0,
    EDITABLE_ARTIFACT_IMPORT_FORMULA_CELL_MAX_CHARACTERS,
  );
}

/** Quotes a sheet name the way Excel does when it could read as anything else. */
function sheetReference(name: string): string {
  const visible = name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "");
  const plain =
    /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(visible) &&
    !/^(?:[a-z]{1,3}\d+|r\d*c\d*|r\d*|c\d*)$/iu.test(visible);
  return plain ? visible : `'${visible.replaceAll("'", "''")}'`;
}
