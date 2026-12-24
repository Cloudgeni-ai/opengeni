import type ExcelJS from "exceljs";
import { sha256Hex } from "@opengeni/contracts/values";
import { Workbook, type Worksheet } from "../spreadsheet";
import { formatCellAddress, formatRangeAddress } from "../spreadsheet-address";
import type { CellValue } from "../spreadsheet-types";
import { applyCellFormat, importCellFormat } from "./cell-format";
import { exportCellValue, formulaResultForExcel, normalizeFormula } from "./cell-values";
import {
  exportConditionalFormattings,
  importConditionalFormattings,
} from "./conditional-formatting";
import { exportDataValidations, importDataValidation } from "./data-validation";
import { exportImages, importImages } from "./images";
import { assertSafeFormula, securityError } from "./package-parts";
import { exportTables, importTables } from "./tables";

export async function createExcelWorkbook(): Promise<ExcelJS.Workbook> {
  const module = await import("exceljs");
  const runtime = (module.default ?? module) as unknown as {
    Workbook: new () => ExcelJS.Workbook;
  };
  const workbook = new runtime.Workbook();
  prepareExcelImport(workbook);
  return workbook;
}

const COMMENT_RELATIONSHIP = /\/relationships\/(?:comments|vmlDrawing)$/;

type ExcelRelationship = { Type: string; Target: string };

type ExcelPackageModel = {
  worksheetRels: Record<string, ExcelRelationship[] | undefined>;
  drawings: Record<string, object | undefined>;
  drawingRels: Record<string, ExcelRelationship[] | undefined>;
};

/**
 * ExcelJS looks up worksheet parts by the literal relationship target Excel
 * writes, so the equally valid targets and prefixes openpyxl writes crash it.
 */
function prepareExcelImport(workbook: ExcelJS.Workbook): void {
  const reader = workbook.xlsx as unknown as {
    reconcile: (model: ExcelPackageModel, options: unknown) => void;
  };
  const reconcile = reader.reconcile.bind(reader);
  reader.reconcile = (model, options) => {
    for (const [sheet, relationships] of Object.entries(model.worksheetRels)) {
      model.worksheetRels[sheet] = relationships
        // Preflight already read the comments.
        ?.filter((relationship) => !COMMENT_RELATIONSHIP.test(relationship.Type))
        .map((relationship) => ({
          ...relationship,
          Target: relationship.Target.replace(/^\/xl\//, "../"),
        }));
    }
    for (const [name, drawing] of Object.entries(model.drawings)) {
      if (drawing) continue;
      if (model.drawingRels[name]?.some(({ Type }) => Type.endsWith("/image"))) {
        throw securityError(
          "Spreadsheet pictures are stored in an unsupported form",
          "invalid-package",
          `xl/drawings/${name}.xml`,
        );
      }
      // Preflight reports charts as opaque content.
      model.drawings[name] = { anchors: [] };
    }
    reconcile(model, options);
  };
}

export type ImportedLegacyComment = {
  sheetName: string;
  cell: string;
  text: string;
};

type SparseExcelRow = {
  number: number;
  height?: number;
  _cells: Array<ExcelJS.Cell | undefined>;
};

/** ExcelJS's own storage: arrays by row and column number, with holes for what is absent. */
type SparseExcelSheet = {
  _rows: Array<SparseExcelRow | undefined>;
  _merges: Record<string, { range: string }>;
};

/**
 * The filled entries of a sparse array, in order. ExcelJS's own iteration and `model` visit
 * every index up to the last row or column, however few of them a sheet uses.
 */
function presentEntries<T>(entries: ReadonlyArray<T | undefined>): T[] {
  const present: T[] = [];
  for (const [index, entry] of Object.entries(entries)) {
    // Leaves out a row without a number, as ExcelJS's own iteration does.
    if (entry !== undefined && Number(index) >= 0) present.push(entry);
  }
  return present;
}

export function importWorkbook(
  source: ExcelJS.Workbook,
  legacyComments: readonly ImportedLegacyComment[] = [],
): Workbook {
  const workbook = Workbook.create();
  workbook.transact(() => {
    for (const sourceSheet of source.worksheets) {
      const worksheet = workbook.worksheets.add(sourceSheet.name);
      // A sheet without a sheetViews part has no views at runtime, not an empty list.
      const view = (sourceSheet.views as ExcelJS.Worksheet["views"] | null)?.[0];
      worksheet.showGridLines = view?.showGridLines ?? true;
      if (view?.state === "frozen") {
        if (view.ySplit) worksheet.freezePanes.freezeRows(view.ySplit);
        if (view.xSplit) worksheet.freezePanes.freezeColumns(view.xSplit);
      }

      const sparse = sourceSheet as unknown as SparseExcelSheet;
      for (const row of presentEntries(sparse._rows)) {
        if (row.height && row.height > 0) {
          worksheet.setRowHeight(row.number - 1, pointsToPixels(row.height));
        }
        for (const cell of presentEntries(row._cells)) {
          // ExcelJS's ValueType.Null: a cell without a value.
          if (cell.type === (0 as ExcelJS.ValueType)) continue;
          const rowIndex = row.number - 1;
          const columnIndex = Number(cell.col) - 1;
          // ExcelJS repeats a merge's value in every cell it covers; only its
          // first cell holds one, or a sum over the area counts it repeatedly.
          const content = cell.isMerged && cell.master !== cell ? null : cell.value;
          const value = importCellValue(content);
          const formula = formulaOf(content);
          worksheet.setCell(
            rowIndex,
            columnIndex,
            {
              value: formula ? null : value,
              formula,
              format: importCellFormat(cell),
            },
            "content",
          );
          importDataValidation(worksheet, rowIndex, columnIndex, cell.dataValidation);
        }
      }

      for (const [column, definition] of (sourceSheet.columns ?? []).entries()) {
        const width = definition?.width;
        if (width && width > 0) worksheet.setColumnWidth(column, excelWidthToPixels(width));
      }
      for (const merge of Object.values(sparse._merges)) worksheet.mergeCells(merge.range);
      importTables(worksheet, sourceSheet);
      importImages(source, worksheet, sourceSheet);
      importConditionalFormattings(worksheet, sourceSheet);
    }
    for (const comment of legacyComments) {
      const worksheet = workbook.worksheets.getItem(comment.sheetName);
      workbook.comments.addThread({ cell: worksheet.getRange(comment.cell) }, comment.text);
    }
  });
  return workbook;
}

export async function exportWorkbook(workbook: Workbook): Promise<ExcelJS.Workbook> {
  const output = await createExcelWorkbook();
  output.creator = "Opengeni";
  output.lastModifiedBy = "Opengeni";
  output.created = new Date(0);
  output.modified = new Date(0);
  output.calcProperties.fullCalcOnLoad = true;

  for (const worksheet of workbook.worksheets.items) {
    const sourceFreeze = worksheet.freezePanes.snapshot();
    const views: Array<Partial<ExcelJS.WorksheetView>> =
      sourceFreeze.rows || sourceFreeze.columns
        ? [
            {
              state: "frozen",
              xSplit: sourceFreeze.columns,
              ySplit: sourceFreeze.rows,
              showGridLines: worksheet.showGridLines,
            },
          ]
        : [{ state: "normal", showGridLines: worksheet.showGridLines }];
    const sheet = output.addWorksheet(worksheet.name, { views });

    for (const { row, col, data } of worksheet.cellEntries()) {
      const cell = sheet.getCell(row + 1, col + 1);
      if (data.formula) {
        assertSafeFormula(data.formula, `${worksheet.name}!${formatCellAddress({ row, col })}`);
        const result = workbook.valueAt(worksheet, { row, col });
        cell.value = {
          formula: data.formula.startsWith("=") ? data.formula.slice(1) : data.formula,
          ...(formulaResultForExcel(result) === undefined
            ? {}
            : { result: formulaResultForExcel(result) }),
        } as ExcelJS.CellFormulaValue;
      } else {
        cell.value = exportCellValue(data.value);
      }
      applyCellFormat(cell, data.format);
    }

    const used = worksheet.usedRangeAddress();
    if (used) {
      for (let col = used.col; col < used.col + used.colCount; col += 1) {
        sheet.getColumn(col + 1).width = pixelsToExcelWidth(worksheet.columnWidth(col));
      }
      for (let row = used.row; row < used.row + used.rowCount; row += 1) {
        sheet.getRow(row + 1).height = pixelsToPoints(worksheet.rowHeight(row));
      }
    }
    // Sparse geometry can exist beyond the cell rectangle or on an empty sheet.
    for (const [col, width] of worksheet.columnWidthEntries()) {
      sheet.getColumn(col + 1).width = pixelsToExcelWidth(width);
    }
    for (const [row, height] of worksheet.rowHeightEntries()) {
      sheet.getRow(row + 1).height = pixelsToPoints(height);
    }
    for (const merge of worksheet.mergeRegions()) sheet.mergeCells(formatRangeAddress(merge));
    exportDataValidations(worksheet, sheet);
    exportConditionalFormattings(worksheet, sheet);
    exportTables(worksheet, sheet);
    exportImages(output, worksheet, sheet);
    exportComments(workbook, worksheet, sheet);
  }
  // OOXML requires at least one <sheet>, and Excel rejects a sheetless
  // package as corrupt, so an empty workbook exports as one blank sheet.
  if (workbook.worksheets.items.length === 0) {
    output.addWorksheet("Sheet1", { views: [{ state: "normal" }] });
  }
  return output;
}

function importCellValue(value: ExcelJS.CellValue): CellValue {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value instanceof Date
  )
    return value;
  if ("formula" in value || "sharedFormula" in value) {
    const result = value.result;
    if (result === undefined) return null;
    if (
      typeof result === "string" ||
      typeof result === "number" ||
      typeof result === "boolean" ||
      result instanceof Date
    )
      return result;
    if ("error" in result) return result.error;
    return null;
  }
  if ("error" in value) return value.error;
  if ("richText" in value) return value.richText.map((part) => part.text).join("");
  if ("text" in value) return value.text;
  return null;
}

function formulaOf(value: ExcelJS.CellValue): string | null {
  if (!value || typeof value !== "object") return null;
  if ("formula" in value && value.formula) return normalizeFormula(value.formula);
  if ("sharedFormula" in value && value.formula) return normalizeFormula(value.formula);
  return null;
}

function exportComments(workbook: Workbook, worksheet: Worksheet, target: ExcelJS.Worksheet): void {
  for (const comment of workbook.toJSON().comments) {
    if (comment.sheetId !== worksheet.id || comment.comments.length === 0) continue;
    target.getCell(comment.cell.row + 1, comment.cell.col + 1).note = comment.comments
      .map((item) => item.text)
      .join("\n\n");
  }
}

function excelWidthToPixels(width: number): number {
  return Math.max(1, Math.round(width * 7 + 5));
}

function pixelsToExcelWidth(pixels: number): number {
  if (pixels < 6) {
    throw new RangeError("XLSX column widths below 6 pixels cannot round-trip through this codec");
  }
  return Math.max(0.1, Number(((pixels - 5) / 7).toFixed(2)));
}

function pointsToPixels(points: number): number {
  return points * (96 / 72);
}

function pixelsToPoints(pixels: number): number {
  return Number((pixels * (72 / 96)).toFixed(2));
}

export async function workbookModelDigest(workbook: Workbook): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(workbook.toJSON())));
}
