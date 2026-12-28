import { ArtifactLimitError } from "../errors";
import type { Workbook } from "../spreadsheet";
import {
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  type RangeAddress,
  assertRange,
  cellKey,
  formatRangeAddress,
  parseRangeAddress,
} from "../spreadsheet-address";
import type { CellData } from "../spreadsheet-types";
import {
  detachCellData,
  normalizeCellFormat,
  normalizeCellValue,
  normalizeFormula,
  rectangularize,
  reviveValue,
  serializeCellValue,
} from "./cell-values";
import { ChartCollection } from "./charts";
import type { WorkbookChange } from "./contract";
import { parseCsv } from "./csv";
import { ImageCollection, ShapeCollection } from "./drawings";
import {
  ADD_IMPORTED_MERGES,
  DEFAULT_CELL,
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_ROW_HEIGHT,
  RELEASE_WORKBOOK_RESOURCE,
  RESERVE_WORKBOOK_RESOURCE,
  STORED_CELL_ENTRIES,
} from "./internal";
import { FreezePanes, Range } from "./range";
import { rangesOverlap, validateSheetName } from "./references";
import { ConditionalFormattingCollection, DataValidationCollection } from "./rules";
import {
  SPREADSHEET_SNAPSHOT_LIMITS,
  type SerializedSparklineGroup,
  type SerializedWorksheet,
} from "./serialized";
import { snapshotFiniteNumber, snapshotInteger, snapshotLimit } from "./snapshot-values";
import { SparklineGroupCollection } from "./sparklines";
import { TableCollection } from "./tables";

export class Worksheet {
  readonly id: string;
  showGridLines = true;
  readonly freezePanes: FreezePanes;
  readonly tables: TableCollection;
  readonly charts: ChartCollection;
  readonly sparklineGroups: SparklineGroupCollection;
  /** Skill-compatible alias. */
  readonly sparklines: SparklineGroupCollection;
  readonly shapes: ShapeCollection;
  readonly images: ImageCollection;
  readonly dataValidations: DataValidationCollection;
  readonly conditionalFormattings: ConditionalFormattingCollection;
  private readonly cells = new Map<number, CellData>();
  private readonly merges: RangeAddress[] = [];
  private readonly columnWidths = new Map<number, number>();
  private readonly rowHeights = new Map<number, number>();
  private nameValue: string;

  constructor(
    readonly workbook: Workbook,
    name: string,
    existingId?: string,
  ) {
    this.nameValue = validateSheetName(name);
    this.id = existingId ?? workbook.allocateId("ws", this);
    if (existingId) workbook.registerId(existingId, this);
    this.freezePanes = new FreezePanes(this);
    this.tables = new TableCollection(this);
    this.charts = new ChartCollection(this);
    this.sparklineGroups = new SparklineGroupCollection(this);
    this.sparklines = this.sparklineGroups;
    this.shapes = new ShapeCollection(this);
    this.images = new ImageCollection(this);
    this.dataValidations = new DataValidationCollection(this);
    this.conditionalFormattings = new ConditionalFormattingCollection(this);
  }

  get name(): string {
    return this.nameValue;
  }

  set name(name: string) {
    const normalized = validateSheetName(name);
    if (
      this.workbook.worksheets.items.some(
        (sheet) => sheet !== this && sheet.name.toLowerCase() === normalized.toLowerCase(),
      )
    ) {
      throw new Error(`Worksheet already exists: ${normalized}`);
    }
    if (normalized === this.nameValue) return;
    this.nameValue = normalized;
    this.workbook.markChanged(this.id, "structure");
  }

  getRange(address: string): Range {
    return new Range(this, parseRangeAddress(address));
  }

  getRangeByIndexes(startRow: number, startCol: number, rowCount: number, colCount: number): Range {
    const address = { row: startRow, col: startCol, rowCount, colCount };
    assertRange(address);
    return new Range(this, address);
  }

  getCell(row: number, col: number): Range {
    return this.getRangeByIndexes(row, col, 1, 1);
  }

  getUsedRange(valuesOnly = false): Range | null {
    const address = this.usedRangeAddress(valuesOnly);
    return address ? new Range(this, address) : null;
  }

  mergeCells(address: string): void {
    this.getRange(address).merge();
  }

  unmergeCells(address: string): void {
    this.getRange(address).unmerge();
  }

  deleteAllDrawings(): void {
    this.workbook.transact(() => {
      this.charts.deleteAll();
      this.shapes.deleteAll();
      this.images.deleteAll();
    });
  }

  async fromCSV(
    csvText: string,
    options: { sheetName?: string; delimiter?: string } = {},
  ): Promise<void> {
    if (options.sheetName && options.sheetName !== this.name)
      this.name = validateSheetName(options.sheetName);
    const rows = parseCsv(csvText, options.delimiter ?? ",");
    if (rows.length > 0) this.getRange("A1").writeValues(rectangularize(rows, null));
  }

  cellData(row: number, col: number): Readonly<CellData> {
    return detachCellData(this.cells.get(cellKey(row, col)) ?? DEFAULT_CELL);
  }

  setCell(
    row: number,
    col: number,
    update: Partial<CellData>,
    reason: WorkbookChange["reason"],
  ): void {
    snapshotInteger(row, "cell row", 0, EXCEL_MAX_ROWS - 1);
    snapshotInteger(col, "cell column", 0, EXCEL_MAX_COLUMNS - 1);
    const key = cellKey(row, col);
    const current = this.cells.get(key) ?? DEFAULT_CELL;
    const next = Object.freeze({
      value: update.value === undefined ? current.value : normalizeCellValue(update.value),
      formula:
        update.formula === undefined
          ? current.formula
          : update.formula === null
            ? null
            : normalizeFormula(update.formula, this.workbook.formulaLimits),
      format: update.format === undefined ? current.format : normalizeCellFormat(update.format),
    }) satisfies CellData;
    const empty =
      next.value === null &&
      next.formula === null &&
      (next.format === DEFAULT_CELL.format || Object.keys(next.format).length === 0);
    if (!empty && !this.cells.has(key)) {
      if (this.cells.size >= SPREADSHEET_SNAPSHOT_LIMITS.cellsPerSheet) {
        throw new ArtifactLimitError(
          "worksheet cell count",
          this.cells.size + 1,
          SPREADSHEET_SNAPSHOT_LIMITS.cellsPerSheet,
        );
      }
      this.workbook[RESERVE_WORKBOOK_RESOURCE]("cells");
    }
    if (empty) {
      if (this.cells.delete(key)) {
        this.workbook[RELEASE_WORKBOOK_RESOURCE]("cells");
      }
    } else this.cells.set(key, next);
    this.workbook.markChanged(this.id, reason);
  }

  *cellEntries(): IterableIterator<{
    row: number;
    col: number;
    data: CellData;
  }> {
    for (const [key, data] of this.cells) {
      yield {
        row: Math.floor(key / 16_384),
        col: key % 16_384,
        data: detachCellData(data),
      };
    }
  }

  [STORED_CELL_ENTRIES](): IterableIterator<[number, CellData]> {
    return this.cells.entries();
  }

  usedRangeAddress(valuesOnly = false): RangeAddress | null {
    let minRow = Number.POSITIVE_INFINITY;
    let minCol = Number.POSITIVE_INFINITY;
    let maxRow = -1;
    let maxCol = -1;
    for (const { row, col, data } of this.cellEntries()) {
      if (valuesOnly && data.value === null && data.formula === null) continue;
      minRow = Math.min(minRow, row);
      minCol = Math.min(minCol, col);
      maxRow = Math.max(maxRow, row);
      maxCol = Math.max(maxCol, col);
    }
    if (maxRow < 0) return null;
    return {
      row: minRow,
      col: minCol,
      rowCount: maxRow - minRow + 1,
      colCount: maxCol - minCol + 1,
    };
  }

  formulaCount(): number {
    let count = 0;
    for (const { data } of this.cellEntries()) if (data.formula) count += 1;
    return count;
  }

  addMerge(address: RangeAddress): void {
    assertRange(address);
    snapshotLimit(
      "worksheet merge count",
      this.merges.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.mergesPerSheet,
    );
    if (this.merges.some((merge) => rangesOverlap(merge, address))) {
      throw new Error(`Merge overlaps an existing merge: ${formatRangeAddress(address)}`);
    }
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("merges");
    this.merges.push({ ...address });
    this.workbook.markChanged(this.id, "structure");
  }

  /** Adds the merges of a new worksheet at once. The caller has checked that none overlap. */
  [ADD_IMPORTED_MERGES](addresses: readonly RangeAddress[]): void {
    snapshotLimit(
      "worksheet merge count",
      this.merges.length + addresses.length,
      SPREADSHEET_SNAPSHOT_LIMITS.mergesPerSheet,
    );
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("merges", addresses.length);
    for (const address of addresses) this.merges.push({ ...address });
    this.workbook.markChanged(this.id, "structure");
  }

  removeMergesOverlapping(address: RangeAddress): void {
    let write = 0;
    for (const merge of this.merges) {
      if (!rangesOverlap(merge, address)) this.merges[write++] = merge;
    }
    if (write !== this.merges.length) {
      this.workbook[RELEASE_WORKBOOK_RESOURCE]("merges", this.merges.length - write);
      this.merges.length = write;
      this.workbook.markChanged(this.id, "structure");
    }
  }

  mergeRegions(): readonly RangeAddress[] {
    return this.merges.map((merge) => ({ ...merge }));
  }

  setColumnWidth(col: number, width: number): void {
    snapshotInteger(col, "column index", 0, EXCEL_MAX_COLUMNS - 1);
    snapshotFiniteNumber(width, "column width", {
      minimum: SPREADSHEET_SNAPSHOT_LIMITS.dimensionValueMinimum,
      maximum: SPREADSHEET_SNAPSHOT_LIMITS.dimensionValue,
    });
    if (!this.columnWidths.has(col)) this.assertDimensionCapacity();
    this.columnWidths.set(col, width);
    this.workbook.markChanged(this.id, "dimension");
  }

  columnWidth(col: number): number {
    return this.columnWidths.get(col) ?? DEFAULT_COLUMN_WIDTH;
  }

  get defaultColumnWidth(): number {
    return DEFAULT_COLUMN_WIDTH;
  }

  *columnWidthEntries(): IterableIterator<readonly [number, number]> {
    for (const [col, width] of this.columnWidths) yield [col, width] as const;
  }

  setRowHeight(row: number, height: number): void {
    snapshotInteger(row, "row index", 0, EXCEL_MAX_ROWS - 1);
    snapshotFiniteNumber(height, "row height", {
      minimum: SPREADSHEET_SNAPSHOT_LIMITS.dimensionValueMinimum,
      maximum: SPREADSHEET_SNAPSHOT_LIMITS.dimensionValue,
    });
    if (!this.rowHeights.has(row)) this.assertDimensionCapacity();
    this.rowHeights.set(row, height);
    this.workbook.markChanged(this.id, "dimension");
  }

  rowHeight(row: number): number {
    return this.rowHeights.get(row) ?? DEFAULT_ROW_HEIGHT;
  }

  get defaultRowHeight(): number {
    return DEFAULT_ROW_HEIGHT;
  }

  *rowHeightEntries(): IterableIterator<readonly [number, number]> {
    for (const [row, height] of this.rowHeights) yield [row, height] as const;
  }

  private assertDimensionCapacity(): void {
    snapshotLimit(
      "worksheet dimension override count",
      this.columnWidths.size + this.rowHeights.size + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.dimensionOverridesPerSheet,
    );
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("dimensionOverrides");
  }

  serialize(): SerializedWorksheet {
    return {
      id: this.id,
      name: this.name,
      showGridLines: this.showGridLines,
      freezePanes: this.freezePanes.snapshot(),
      cells: [...this.cellEntries()].map(({ row, col, data }) => ({
        row,
        col,
        value: serializeCellValue(data.value),
        formula: data.formula,
        format: data.format,
      })),
      merges: this.merges.map((merge) => ({ ...merge })),
      columnWidths: [...this.columnWidths],
      rowHeights: [...this.rowHeights],
      tables: this.tables.items.map((table) => table.serialize()),
      charts: this.charts.items.map((chart) => chart.serialize()),
      sparklines: this.sparklineGroups.items.map((group) => group.serialize()),
      dataValidations: this.dataValidations.serialize(),
      conditionalFormattings: this.conditionalFormattings.serialize(),
      images: this.images.items.map((image) => image.config),
    };
  }

  restore(serialized: SerializedWorksheet): void {
    this.showGridLines = serialized.showGridLines;
    this.freezePanes.restore(serialized.freezePanes);
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("cells", serialized.cells.length);
    for (const cell of serialized.cells) {
      this.cells.set(
        cellKey(cell.row, cell.col),
        Object.freeze({
          value: reviveValue(cell.value),
          formula: cell.formula
            ? normalizeFormula(cell.formula, this.workbook.formulaLimits)
            : null,
          format: normalizeCellFormat(cell.format),
        }),
      );
    }
    this.workbook[RESERVE_WORKBOOK_RESOURCE]("merges", serialized.merges.length);
    this.merges.push(...serialized.merges.map((merge) => ({ ...merge })));
    this.workbook[RESERVE_WORKBOOK_RESOURCE](
      "dimensionOverrides",
      serialized.columnWidths.length + serialized.rowHeights.length,
    );
    for (const [col, width] of serialized.columnWidths) this.columnWidths.set(col, width);
    for (const [row, height] of serialized.rowHeights) this.rowHeights.set(row, height);
    for (const table of serialized.tables) this.tables.restore(table);
    for (const chart of serialized.charts) this.charts.restore(chart);
    this.dataValidations.restore(serialized.dataValidations ?? []);
    this.conditionalFormattings.restore(serialized.conditionalFormattings ?? []);
    for (const image of serialized.images) this.images.add(image);
  }

  restoreSparklines(serialized: readonly SerializedSparklineGroup[]): void {
    for (const group of serialized) this.sparklineGroups.restore(group);
  }
}
