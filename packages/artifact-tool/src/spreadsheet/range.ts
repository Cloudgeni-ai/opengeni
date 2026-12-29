import {
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  type RangeAddress,
  assertRange,
  formatRangeAddress,
} from "../spreadsheet-address";
import {
  formulaFromR1C1,
  formulaToR1C1,
  referencesInFormula,
  translateFormula,
} from "../spreadsheet-formula";
import type {
  CellFormat,
  CellValue,
  ConditionalFormatConfig,
  DataValidationConfig,
  FormulaResult,
  SpreadsheetSparklineType,
} from "../spreadsheet-types";
import {
  assertMatrixShape,
  assertRectangularMatrix,
  eachCell,
  matrix,
  mergeCellFormat,
  normalizeCellValue,
  normalizeFormula,
} from "./cell-values";
import type { Matrix, RangeSparklineConfig, RangeWritePayload } from "./contract";
import { assertSameShape } from "./references";
import { snapshotInteger } from "./snapshot-values";
import type { SparklineGroup } from "./sparklines";
import type { Worksheet } from "./worksheet";

export class Range {
  readonly address: RangeAddress;
  readonly conditionalFormats: RangeConditionalFormats;
  readonly sparklines: RangeSparklines;

  constructor(
    readonly worksheet: Worksheet,
    address: RangeAddress,
  ) {
    assertRange(address);
    this.address = Object.freeze({ ...address });
    this.conditionalFormats = new RangeConditionalFormats(this);
    this.sparklines = new RangeSparklines(this);
  }

  get values(): Matrix<FormulaResult> {
    return matrix(this.address.rowCount, this.address.colCount, (relativeRow, relativeCol) =>
      this.worksheet.workbook.valueAt(this.worksheet, {
        row: this.address.row + relativeRow,
        col: this.address.col + relativeCol,
      }),
    );
  }

  set values(values: Matrix<CellValue>) {
    assertMatrixShape(values, this.address.rowCount, this.address.colCount);
    // Validate the complete batch before mutation. Stored values are copied again at the boundary,
    // avoiding a second full matrix allocation for large primitive writes.
    for (const row of values) {
      for (const value of row) normalizeCellValue(value);
    }
    this.worksheet.workbook.transact(() => {
      eachCell(this.address, (row, col, relativeRow, relativeCol) => {
        this.worksheet.setCell(
          row,
          col,
          {
            value: values[relativeRow]![relativeCol]!,
            formula: null,
          },
          "content",
        );
      });
    });
  }

  get formulas(): Matrix<string | null> {
    return matrix(
      this.address.rowCount,
      this.address.colCount,
      (relativeRow, relativeCol) =>
        this.worksheet.cellData(this.address.row + relativeRow, this.address.col + relativeCol)
          .formula,
    );
  }

  set formulas(formulas: Matrix<string | null>) {
    assertMatrixShape(formulas, this.address.rowCount, this.address.colCount);
    // Validate the full batch before the first mutation so a later rejected formula cannot leave
    // a partially written range.
    const normalized = formulas.map((row) =>
      row.map((formula) =>
        formula ? normalizeFormula(formula, this.worksheet.workbook.formulaLimits) : null,
      ),
    );
    this.worksheet.workbook.transact(() => {
      eachCell(this.address, (row, col, relativeRow, relativeCol) => {
        const formula = normalized[relativeRow]![relativeCol]!;
        this.worksheet.setCell(row, col, { formula, value: null }, "content");
      });
    });
  }

  get formulasR1C1(): Matrix<string | null> {
    return this.formulas.map((row, relativeRow) =>
      row.map((formula, relativeCol) =>
        formula
          ? formulaToR1C1(formula, {
              row: this.address.row + relativeRow,
              col: this.address.col + relativeCol,
            })
          : null,
      ),
    );
  }

  set formulasR1C1(formulas: Matrix<string | null>) {
    assertMatrixShape(formulas, this.address.rowCount, this.address.colCount);
    const converted = formulas.map((row, relativeRow) =>
      row.map((formula, relativeCol) =>
        formula
          ? formulaFromR1C1(formula, {
              row: this.address.row + relativeRow,
              col: this.address.col + relativeCol,
            })
          : null,
      ),
    );
    this.formulas = converted;
  }

  get displayFormulas(): Matrix<string | null> {
    return this.formulas;
  }

  get formulaInfos(): Matrix<Record<string, unknown> | null> {
    return this.formulas.map((row) =>
      row.map((formula) =>
        formula ? { formula, references: referencesInFormula(formula) } : null,
      ),
    );
  }

  get format(): RangeFormat {
    return new RangeFormat(this);
  }

  set format(value: CellFormat) {
    this.applyFormat(value);
  }

  get dataValidation(): DataValidationConfig | null {
    return this.worksheet.dataValidations.get(this.address);
  }

  set dataValidation(config: DataValidationConfig | null) {
    if (config)
      this.worksheet.dataValidations.add({
        range: formatRangeAddress(this.address),
        rule: config.rule,
      });
    else this.worksheet.dataValidations.remove(this.address);
  }

  write(input: Matrix<CellValue> | RangeWritePayload): Range {
    if (Array.isArray(input)) return this.writeValues(input);
    const fields = (["values", "formulas", "formulasR1C1"] as const).filter(
      (field) => input[field] !== undefined,
    );
    if (fields.length !== 1) {
      throw new Error("Range.write expects exactly one of: values, formulas, formulasR1C1");
    }
    const field = fields[0]!;
    const data = input[field]!;
    const rowCount = data.length;
    const colCount = assertRectangularMatrix(data);
    if (rowCount === 0 || colCount === 0) return this;
    const target = this.resize(rowCount, colCount);
    if (field === "values") target.values = data as Matrix<CellValue>;
    else if (field === "formulas") target.formulas = data as Matrix<string | null>;
    else target.formulasR1C1 = data as Matrix<string | null>;
    return target;
  }

  writeValues(values: Matrix<CellValue>): Range {
    const colCount = assertRectangularMatrix(values);
    if (values.length === 0 || colCount === 0) return this;
    const target = this.resize(values.length, colCount);
    target.values = values;
    return target;
  }

  fillDown(): void {
    this.worksheet.workbook.transact(() => {
      for (let col = 0; col < this.address.colCount; col += 1) {
        const source = this.worksheet.cellData(this.address.row, this.address.col + col);
        for (let row = 1; row < this.address.rowCount; row += 1) {
          this.worksheet.setCell(
            this.address.row + row,
            this.address.col + col,
            {
              value: source.formula ? null : source.value,
              formula: source.formula ? translateFormula(source.formula, row, 0) : null,
              format: structuredClone(source.format),
            },
            "content",
          );
        }
      }
    });
  }

  fillRight(): void {
    this.worksheet.workbook.transact(() => {
      for (let row = 0; row < this.address.rowCount; row += 1) {
        const source = this.worksheet.cellData(this.address.row + row, this.address.col);
        for (let col = 1; col < this.address.colCount; col += 1) {
          this.worksheet.setCell(
            this.address.row + row,
            this.address.col + col,
            {
              value: source.formula ? null : source.value,
              formula: source.formula ? translateFormula(source.formula, 0, col) : null,
              format: structuredClone(source.format),
            },
            "content",
          );
        }
      }
    });
  }

  clear(options: { applyTo?: "contents" | "formats" | "all" } = {}): void {
    const applyTo = options.applyTo ?? "all";
    this.worksheet.workbook.transact(() => {
      eachCell(this.address, (row, col) => {
        const data = this.worksheet.cellData(row, col);
        this.worksheet.setCell(
          row,
          col,
          {
            value: applyTo === "formats" ? data.value : null,
            formula: applyTo === "formats" ? data.formula : null,
            format: applyTo === "contents" ? data.format : {},
          },
          applyTo === "formats" ? "format" : "content",
        );
      });
    });
  }

  copyFrom(source: Range, mode: "values" | "formulas" | "all" = "all"): void {
    assertSameShape(this.address, source.address);
    const sourceCells = matrix(
      this.address.rowCount,
      this.address.colCount,
      (relativeRow, relativeCol) =>
        source.worksheet.cellData(
          source.address.row + relativeRow,
          source.address.col + relativeCol,
        ),
    );
    const sourceValues =
      mode === "values"
        ? matrix(this.address.rowCount, this.address.colCount, (relativeRow, relativeCol) =>
            source.worksheet.workbook.valueAt(source.worksheet, {
              row: source.address.row + relativeRow,
              col: source.address.col + relativeCol,
            }),
          )
        : null;
    const rowDelta = this.address.row - source.address.row;
    const colDelta = this.address.col - source.address.col;
    this.worksheet.workbook.transact(() => {
      eachCell(this.address, (row, col, relativeRow, relativeCol) => {
        const sourceCell = sourceCells[relativeRow]![relativeCol]!;
        const current = this.worksheet.cellData(row, col);
        const translatedFormula = sourceCell.formula
          ? translateFormula(sourceCell.formula, rowDelta, colDelta)
          : null;
        this.worksheet.setCell(
          row,
          col,
          mode === "values"
            ? {
                value: sourceValues![relativeRow]![relativeCol]!,
                formula: null,
              }
            : mode === "formulas"
              ? {
                  value: translatedFormula ? null : current.value,
                  formula: translatedFormula,
                }
              : {
                  value: sourceCell.value,
                  formula: translatedFormula,
                  format: structuredClone(sourceCell.format),
                },
          mode === "all" ? "format" : "content",
        );
      });
    });
  }

  copyTo(destination: Range, mode: "values" | "formulas" | "all" = "all"): void {
    destination.copyFrom(this, mode);
  }

  offset(rowOffset: number, colOffset: number): Range {
    return this.worksheet.getRangeByIndexes(
      this.address.row + rowOffset,
      this.address.col + colOffset,
      this.address.rowCount,
      this.address.colCount,
    );
  }

  resize(rowCount: number, colCount: number): Range {
    return this.worksheet.getRangeByIndexes(this.address.row, this.address.col, rowCount, colCount);
  }

  getCurrentRegion(): Range {
    const used = this.worksheet.usedRangeAddress();
    return used ? new Range(this.worksheet, used) : this;
  }

  getRow(index: number): Range {
    return this.worksheet.getRangeByIndexes(
      this.address.row + index,
      this.address.col,
      1,
      this.address.colCount,
    );
  }

  getColumn(index: number): Range {
    return this.worksheet.getRangeByIndexes(
      this.address.row,
      this.address.col + index,
      this.address.rowCount,
      1,
    );
  }

  getRangeByIndexes(startRow: number, startCol: number, rowCount: number, colCount: number): Range {
    return this.worksheet.getRangeByIndexes(
      this.address.row + startRow,
      this.address.col + startCol,
      rowCount,
      colCount,
    );
  }

  getCell(row: number, col: number): Range {
    return this.getRangeByIndexes(row, col, 1, 1);
  }

  merge(across = false): void {
    if (!across) {
      this.worksheet.addMerge(this.address);
      return;
    }
    this.worksheet.workbook.transact(() => {
      for (let row = 0; row < this.address.rowCount; row += 1) {
        this.worksheet.addMerge({
          row: this.address.row + row,
          col: this.address.col,
          rowCount: 1,
          colCount: this.address.colCount,
        });
      }
    });
  }

  unmerge(): void {
    this.worksheet.removeMergesOverlapping(this.address);
  }

  setNumberFormat(format: string): void {
    this.format.numberFormat = format;
  }

  applyFormat(format: CellFormat): void {
    this.worksheet.workbook.transact(() => {
      eachCell(this.address, (row, col) => {
        const current = this.worksheet.cellData(row, col);
        this.worksheet.setCell(
          row,
          col,
          { format: mergeCellFormat(current.format, format) },
          "format",
        );
      });
    });
  }
}

export class RangeFormat {
  constructor(private readonly range: Range) {}

  set fill(value: string | undefined) {
    this.range.applyFormat(value === undefined ? {} : { fill: value });
  }
  set font(value: CellFormat["font"]) {
    this.range.applyFormat(value === undefined ? {} : { font: value });
  }
  set numberFormat(value: string | Matrix<string>) {
    if (typeof value === "string") {
      this.range.applyFormat({ numberFormat: value });
      return;
    }
    assertMatrixShape(value, this.range.address.rowCount, this.range.address.colCount);
    this.range.worksheet.workbook.transact(() => {
      eachCell(this.range.address, (row, col, relativeRow, relativeCol) => {
        const data = this.range.worksheet.cellData(row, col);
        this.range.worksheet.setCell(
          row,
          col,
          {
            format: mergeCellFormat(data.format, {
              numberFormat: value[relativeRow]![relativeCol]!,
            }),
          },
          "format",
        );
      });
    });
  }
  set borders(value: CellFormat["borders"]) {
    this.range.applyFormat(value === undefined ? {} : { borders: value });
  }
  set horizontalAlignment(value: CellFormat["horizontalAlignment"]) {
    this.range.applyFormat(value === undefined ? {} : { horizontalAlignment: value });
  }
  set verticalAlignment(value: CellFormat["verticalAlignment"]) {
    this.range.applyFormat(value === undefined ? {} : { verticalAlignment: value });
  }
  set wrapText(value: boolean | undefined) {
    this.range.applyFormat(value === undefined ? {} : { wrapText: value });
  }

  set columnWidth(value: number) {
    for (
      let col = this.range.address.col;
      col < this.range.address.col + this.range.address.colCount;
      col += 1
    ) {
      this.range.worksheet.setColumnWidth(col, value * 7);
    }
  }

  set columnWidthPx(value: number) {
    for (
      let col = this.range.address.col;
      col < this.range.address.col + this.range.address.colCount;
      col += 1
    ) {
      this.range.worksheet.setColumnWidth(col, value);
    }
  }

  set rowHeight(value: number) {
    for (
      let row = this.range.address.row;
      row < this.range.address.row + this.range.address.rowCount;
      row += 1
    ) {
      this.range.worksheet.setRowHeight(row, value * (4 / 3));
    }
  }

  set rowHeightPx(value: number) {
    for (
      let row = this.range.address.row;
      row < this.range.address.row + this.range.address.rowCount;
      row += 1
    ) {
      this.range.worksheet.setRowHeight(row, value);
    }
  }

  autofitColumns(): void {
    for (
      let col = this.range.address.col;
      col < this.range.address.col + this.range.address.colCount;
      col += 1
    ) {
      let maxLength = 1;
      for (
        let row = this.range.address.row;
        row < this.range.address.row + this.range.address.rowCount;
        row += 1
      ) {
        const value = this.range.worksheet.workbook.valueAt(this.range.worksheet, { row, col });
        maxLength = Math.max(maxLength, String(value ?? "").length);
      }
      this.range.worksheet.setColumnWidth(col, Math.min(480, Math.max(48, maxLength * 7.6 + 20)));
    }
  }

  autofitRows(): void {
    for (
      let row = this.range.address.row;
      row < this.range.address.row + this.range.address.rowCount;
      row += 1
    ) {
      this.range.worksheet.setRowHeight(row, 24);
    }
  }
}

export class FreezePanes {
  private rows = 0;
  private columns = 0;
  constructor(private readonly worksheet: Worksheet) {}
  freezeRows(count: number): void {
    this.rows = snapshotInteger(count, "frozen row count", 0, EXCEL_MAX_ROWS);
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
  }
  freezeColumns(count: number): void {
    this.columns = snapshotInteger(count, "frozen column count", 0, EXCEL_MAX_COLUMNS);
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
  }
  unfreeze(): void {
    this.rows = 0;
    this.columns = 0;
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
  }
  snapshot(): { rows: number; columns: number } {
    return { rows: this.rows, columns: this.columns };
  }
  restore(value: { rows: number; columns: number }): void {
    this.rows = snapshotInteger(value.rows, "restored frozen row count", 0, EXCEL_MAX_ROWS);
    this.columns = snapshotInteger(
      value.columns,
      "restored frozen column count",
      0,
      EXCEL_MAX_COLUMNS,
    );
  }
}

export class RangeConditionalFormats {
  constructor(private readonly range: Range) {}
  add(ruleType: string, config: ConditionalFormatConfig): void {
    this.range.worksheet.conditionalFormattings.add(this.range.address, ruleType, config);
  }
  addCustom(expression: string, format: ConditionalFormatConfig): void {
    this.add("expression", { formula: expression, format });
  }
  deleteAll(): void {
    this.range.worksheet.conditionalFormattings.clear(this.range.address);
  }
  clear(): void {
    this.deleteAll();
  }
}

export class RangeSparklines {
  constructor(private readonly range: Range) {}

  add(
    type: SpreadsheetSparklineType,
    sourceRange: Range | string,
    config: RangeSparklineConfig = {},
  ): SparklineGroup {
    return this.range.worksheet.sparklineGroups.add({
      ...config,
      type,
      targetRange: this.range,
      sourceData: sourceRange,
    });
  }

  deleteAll(): void {
    this.range.worksheet.sparklineGroups.removeInRange(this.range.address);
  }

  clear(): void {
    this.deleteAll();
  }
}
