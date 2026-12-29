import { type RangeAddress, formatRangeAddress, parseRangeAddress } from "../spreadsheet-address";
import type { CellValue } from "../spreadsheet-types";
import { assertMatrixShape, normalizeLiveString } from "./cell-values";
import type { Matrix } from "./contract";
import { RELEASE_WORKBOOK_RESOURCE, RESERVE_WORKBOOK_RESOURCE } from "./internal";
import { Range } from "./range";
import { rangesOverlap, validateTableName } from "./references";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SerializedTable } from "./serialized";
import { snapshotLimit } from "./snapshot-values";
import type { Worksheet } from "./worksheet";

export class TableCollection {
  readonly items: Table[] = [];
  constructor(private readonly worksheet: Worksheet) {}
  add(range: string | Range, hasHeaders: boolean, name: string): Table {
    snapshotLimit(
      "worksheet table count",
      this.items.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.tablesPerSheet,
    );
    const normalizedName = validateTableName(name);
    const address = typeof range === "string" ? parseRangeAddress(range) : range.address;
    if (this.items.some((table) => rangesOverlap(table.range.address, address)))
      throw new Error("Table overlaps an existing table");
    if (this.items.some((table) => table.name.toLowerCase() === normalizedName.toLowerCase()))
      throw new Error(`Duplicate table name: ${normalizedName}`);
    this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("tables");
    let table: Table;
    try {
      table = new Table(this.worksheet, normalizedName, address, hasHeaders);
    } catch (cause) {
      this.worksheet.workbook[RELEASE_WORKBOOK_RESOURCE]("tables");
      throw cause;
    }
    this.items.push(table);
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
    return table;
  }
  remove(table: Table): void {
    const index = this.items.indexOf(table);
    if (index >= 0) {
      this.items.splice(index, 1);
      this.worksheet.workbook[RELEASE_WORKBOOK_RESOURCE]("tables");
      this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
    }
  }
  restore(serialized: SerializedTable): void {
    this.worksheet.workbook[RESERVE_WORKBOOK_RESOURCE]("tables");
    this.items.push(
      new Table(
        this.worksheet,
        serialized.name,
        serialized.range,
        serialized.hasHeaders,
        serialized,
      ),
    );
  }
}

export class Table {
  readonly id: string;
  private rangeValue: Range;
  private nameValue: string;
  private styleValue = "TableStyleMedium2";
  showHeaders = true;
  showTotals = false;
  showBandedColumns = false;
  showFilterButton = true;
  readonly rows: {
    add: (index: number | null, rows: Matrix<CellValue>) => void;
  };

  constructor(
    private readonly worksheet: Worksheet,
    name: string,
    address: RangeAddress,
    readonly hasHeaders: boolean,
    restore?: SerializedTable,
  ) {
    this.nameValue = validateTableName(name);
    this.rangeValue = new Range(worksheet, address);
    this.id = restore?.id ?? worksheet.workbook.allocateId("tb", this);
    if (restore) {
      worksheet.workbook.registerId(restore.id, this);
      this.styleValue = normalizeLiveString(restore.style, "table style");
      this.showHeaders = restore.showHeaders;
      this.showTotals = restore.showTotals;
      this.showBandedColumns = restore.showBandedColumns;
      this.showFilterButton = restore.showFilterButton;
    }
    this.rows = { add: (_index, rows) => this.addRows(rows) };
  }

  get name(): string {
    return this.nameValue;
  }
  set name(value: string) {
    const normalized = validateTableName(value);
    if (
      this.worksheet.tables.items.some(
        (table) => table !== this && table.name.toLowerCase() === normalized.toLowerCase(),
      )
    ) {
      throw new Error(`Duplicate table name: ${normalized}`);
    }
    if (normalized === this.nameValue) return;
    this.nameValue = normalized;
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
  }
  get range(): Range {
    return this.rangeValue;
  }
  set range(value: Range) {
    if (!(value instanceof Range) || value.worksheet !== this.worksheet) {
      throw new Error("Table range must belong to its worksheet");
    }
    if (
      this.worksheet.tables.items.some(
        (table) => table !== this && rangesOverlap(table.range.address, value.address),
      )
    ) {
      throw new Error("Table overlaps an existing table");
    }
    this.rangeValue = value;
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
  }
  get style(): string {
    return this.styleValue;
  }
  set style(value: string) {
    const normalized = normalizeLiveString(value, "table style");
    if (normalized === this.styleValue) return;
    this.styleValue = normalized;
    this.worksheet.workbook.markChanged(this.worksheet.id, "format");
  }

  getDataRows(): Range {
    const headerRows = this.hasHeaders ? 1 : 0;
    const totalRows = this.showTotals ? 1 : 0;
    return this.worksheet.getRangeByIndexes(
      this.range.address.row + headerRows,
      this.range.address.col,
      Math.max(1, this.range.address.rowCount - headerRows - totalRows),
      this.range.address.colCount,
    );
  }
  getHeaderRowRange(): Range {
    return this.worksheet.getRangeByIndexes(
      this.range.address.row,
      this.range.address.col,
      1,
      this.range.address.colCount,
    );
  }
  delete(): void {
    this.worksheet.tables.remove(this);
  }
  inspectRecord(): Record<string, unknown> {
    return {
      kind: "table",
      id: this.id,
      sheetId: this.worksheet.id,
      name: this.name,
      range: formatRangeAddress(this.range.address),
      style: this.style,
    };
  }
  serialize(): SerializedTable {
    return {
      id: this.id,
      name: this.name,
      range: this.range.address,
      hasHeaders: this.hasHeaders,
      style: this.style,
      showHeaders: this.showHeaders,
      showTotals: this.showTotals,
      showBandedColumns: this.showBandedColumns,
      showFilterButton: this.showFilterButton,
    };
  }
  private addRows(rows: Matrix<CellValue>): void {
    if (rows.length === 0) return;
    assertMatrixShape(rows, rows.length, this.range.address.colCount);
    const insertionRow =
      this.range.address.row + this.range.address.rowCount - (this.showTotals ? 1 : 0);
    this.worksheet.getRangeByIndexes(
      insertionRow,
      this.range.address.col,
      rows.length,
      this.range.address.colCount,
    ).values = rows;
    this.rangeValue = this.worksheet.getRangeByIndexes(
      this.range.address.row,
      this.range.address.col,
      this.range.address.rowCount + rows.length,
      this.range.address.colCount,
    );
    this.worksheet.workbook.markChanged(this.worksheet.id, "structure");
  }
}
