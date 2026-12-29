import {
  MAX_PRESENTATION_TABLE_COLUMNS as MAX_TABLE_COLUMNS,
  MAX_PRESENTATION_TABLE_ROWS as MAX_TABLE_ROWS,
} from "../presentation-table-limits";
import {
  InvalidPresentationInputError,
  type PresentationFill,
  type PresentationLine,
  type PresentationPosition,
  type PresentationTableCellConfig,
  type PresentationTableCellInput,
  type PresentationTableConfig,
  type PresentationTextStyle,
} from "./contract";
import { PresentationText } from "./shapes";
import type { Slide } from "./slides";
import {
  MAX_GEOMETRY_VALUE,
  MAX_TABLE_SPAN,
  assertSafeText,
  normalizePosition,
  validateLine,
  validateTextStyle,
} from "./validation";
import { colorValue, positionTuple, truncate } from "./values";

export class PresentationTableCell {
  readonly text: PresentationText;
  fill: PresentationFill;
  rowSpan: number;
  colSpan: number;

  constructor(
    config: string | PresentationTableCellConfig,
    defaults: Pick<PresentationTableConfig, "fill" | "textStyle">,
  ) {
    const normalized = typeof config === "string" ? { text: config } : config;
    this.text = new PresentationText(normalized.text, normalized.textStyle ?? defaults.textStyle);
    this.fill = normalized.fill ?? defaults.fill ?? "white";
    colorValue(this.fill);
    this.rowSpan = normalized.rowSpan ?? 1;
    this.colSpan = normalized.colSpan ?? 1;
    for (const [field, value] of [
      ["rowSpan", this.rowSpan],
      ["colSpan", this.colSpan],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TABLE_SPAN) {
        throw new InvalidPresentationInputError(
          `table cell ${field}`,
          `must be 1-${MAX_TABLE_SPAN}`,
        );
      }
    }
  }

  toConfig(): PresentationTableCellConfig {
    return {
      text: this.text.toString(),
      fill: this.fill,
      textStyle: { ...this.text.style },
      rowSpan: this.rowSpan,
      colSpan: this.colSpan,
    };
  }
}

export class PresentationTable {
  readonly id: string;
  name: string;
  position: PresentationPosition;
  rows: Array<Array<PresentationTableCell | null>>;
  columnWidths: number[];
  rowHeights: number[];
  fill: PresentationFill;
  line: PresentationLine;
  textStyle: PresentationTextStyle;

  constructor(
    readonly slide: Slide,
    config: PresentationTableConfig,
  ) {
    if (
      !Array.isArray(config.rows) ||
      config.rows.length === 0 ||
      config.rows.length > MAX_TABLE_ROWS
    ) {
      throw new InvalidPresentationInputError(
        "table rows",
        `must contain 1-${MAX_TABLE_ROWS} rows`,
      );
    }
    const columns = config.rows[0]?.length ?? 0;
    if (columns === 0 || columns > MAX_TABLE_COLUMNS) {
      throw new InvalidPresentationInputError(
        "table columns",
        `must contain 1-${MAX_TABLE_COLUMNS} columns`,
      );
    }
    if (config.rows.some((row) => !Array.isArray(row) || row.length !== columns)) {
      throw new InvalidPresentationInputError("table rows", "must form a rectangular matrix");
    }
    this.id = slide.presentation.allocateId("tb", this);
    this.name = config.name ?? this.id;
    assertSafeText(this.name, "table name", 512);
    this.position = normalizePosition(config.position, {
      left: 72,
      top: 120,
      width: 640,
      height: Math.max(48, config.rows.length * 36),
    });
    this.fill = config.fill ?? "white";
    colorValue(this.fill);
    this.line = { style: "solid", fill: "slate-300", width: 1, ...config.line };
    validateLine(this.line, "table line");
    this.textStyle = { fontSize: 16, ...config.textStyle };
    validateTextStyle(this.textStyle, "table textStyle");
    this.rows = config.rows.map((row: readonly PresentationTableCellInput[]) =>
      row.map((cell: PresentationTableCellInput) =>
        cell === null ? null : new PresentationTableCell(cell, this),
      ),
    );
    validateTableOccupancy(this.rows);
    this.columnWidths = normalizeTableDimensions(config.columnWidths, columns, "columnWidths");
    this.rowHeights = normalizeTableDimensions(config.rowHeights, config.rows.length, "rowHeights");
  }

  inspectRecord(slideIndex: number): Record<string, unknown> {
    return {
      kind: "table",
      id: this.id,
      slide: slideIndex + 1,
      name: this.name,
      rows: this.rows.length,
      columns: this.rows[0]?.length ?? 0,
      textPreview: truncate(
        this.rows
          .map((row) => row.map((cell) => cell?.text.toString() ?? "").join(" | "))
          .join("\n"),
        240,
      ),
      bbox: positionTuple(this.position),
      bboxUnit: "px",
    };
  }

  layoutSnapshot(): Record<string, unknown> {
    return {
      kind: "table",
      id: this.id,
      name: this.name,
      position: { ...this.position },
      rows: this.rows.map((row) => row.map((cell) => cell?.toConfig() ?? null)),
      columnWidths: [...this.columnWidths],
      rowHeights: [...this.rowHeights],
      fill: this.fill,
      line: { ...this.line },
      textStyle: { ...this.textStyle },
    };
  }
}

export class PresentationTableCollection {
  readonly items: PresentationTable[] = [];

  constructor(private readonly slide: Slide) {}

  add(config: PresentationTableConfig): PresentationTable {
    const table = new PresentationTable(this.slide, config);
    this.items.push(table);
    this.slide.appendElement(table);
    return table;
  }
}

export function normalizeTableDimensions(
  values: readonly number[] | undefined,
  expected: number,
  field: string,
): number[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length !== expected) {
    throw new InvalidPresentationInputError(`table ${field}`, `must contain ${expected} values`);
  }
  const output = [...values];
  if (output.some((value) => !Number.isFinite(value) || value <= 0 || value > MAX_GEOMETRY_VALUE)) {
    throw new InvalidPresentationInputError(
      `table ${field}`,
      "must contain bounded positive numbers",
    );
  }
  return output;
}

export function validateTableOccupancy(
  rows: readonly (readonly (PresentationTableCell | null)[])[],
): void {
  const rowCount = rows.length;
  const columnCount = rows[0]?.length ?? 0;
  const covered = Array.from({ length: rowCount }, () => new Uint8Array(columnCount));
  for (let row = 0; row < rowCount; row += 1) {
    for (let column = 0; column < columnCount; column += 1) {
      const cell = rows[row]![column];
      if (cell === undefined) {
        throw new InvalidPresentationInputError("table rows", "must form a rectangular matrix");
      }
      if (cell === null) {
        if (covered[row]![column] === 0) {
          throw new InvalidPresentationInputError(
            "table cell occupancy",
            `uncovered null at row ${row + 1}, column ${column + 1}`,
          );
        }
        continue;
      }
      if (covered[row]![column] !== 0) {
        throw new InvalidPresentationInputError(
          "table cell occupancy",
          `spanned position at row ${row + 1}, column ${column + 1} must be null`,
        );
      }
      if (row + cell.rowSpan > rowCount || column + cell.colSpan > columnCount) {
        throw new InvalidPresentationInputError(
          "table cell span",
          `cell at row ${row + 1}, column ${column + 1} extends outside the table`,
        );
      }
      for (let coveredRow = row; coveredRow < row + cell.rowSpan; coveredRow += 1) {
        for (
          let coveredColumn = column;
          coveredColumn < column + cell.colSpan;
          coveredColumn += 1
        ) {
          if (coveredRow === row && coveredColumn === column) continue;
          if (covered[coveredRow]![coveredColumn] !== 0) {
            throw new InvalidPresentationInputError("table cell span", "overlaps another span");
          }
          covered[coveredRow]![coveredColumn] = 1;
        }
      }
    }
  }
}
