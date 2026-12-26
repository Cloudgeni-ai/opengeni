import type ExcelJS from "exceljs";
import { sha256Hex } from "@opengeni/contracts/values";
import { Workbook, type Worksheet } from "../spreadsheet";
import {
  type RangeAddress,
  formatCellAddress,
  formatRangeAddress,
  parseRangeAddress,
} from "../spreadsheet-address";
import type { CellValue } from "../spreadsheet-types";
import { SpreadsheetSecurityError } from "../spreadsheet-xlsx-api";
import { ADD_IMPORTED_MERGES } from "../spreadsheet/internal";
import { SPREADSHEET_SNAPSHOT_LIMITS } from "../spreadsheet/serialized";
import { assertRangesDoNotOverlap } from "../spreadsheet/snapshot-validation";
import { applyCellFormat, importCellFormat } from "./cell-format";
import { exportCellValue, formulaResultForExcel, normalizeFormula } from "./cell-values";
import {
  exportConditionalFormattings,
  importConditionalFormattings,
} from "./conditional-formatting";
import { dataValidationReader, exportDataValidations } from "./data-validation";
import { FrozenFormulas, filledFrom } from "./frozen-formulas";
import { exportImages, importImages } from "./images";
import { assertSafeFormula, securityError } from "./package-parts";
import { exportTables, importTables } from "./tables";
import { ImportedTextLimits } from "./text-limits";
import type { InspectedRelationship, MisreadValue, MisreadValues } from "./xml-inspection";

export async function createExcelWorkbook(): Promise<ExcelJS.Workbook> {
  const module = await import("exceljs");
  const runtime = (module.default ?? module) as unknown as {
    Workbook: new () => ExcelJS.Workbook;
  };
  return new runtime.Workbook();
}

/** Loads a package that preflight accepted; every failure is a SpreadsheetSecurityError. */
export async function loadExcelWorkbook(
  bytes: Uint8Array,
  relationships: readonly InspectedRelationship[],
  {
    misreadValues = new Map(),
    readerXml = new Map(),
  }: {
    misreadValues?: ReadonlyMap<string, MisreadValues>;
    readerXml?: ReadonlyMap<string, string>;
  } = {},
): Promise<ExcelJS.Workbook> {
  const workbook = await createExcelWorkbook();
  prepareExcelImport(workbook, relationships, misreadValues);
  try {
    if (readerXml.size > 0) await replaceExcelParts(workbook, readerXml);
    await workbook.xlsx.load(bytes.buffer as Parameters<typeof workbook.xlsx.load>[0]);
  } catch (error) {
    if (error instanceof SpreadsheetSecurityError) throw error;
    const failure = securityError(
      "Spreadsheet parts are stored in an unsupported form",
      "invalid-package",
    );
    Object.defineProperty(failure, "cause", { value: error, enumerable: false });
    throw failure;
  }
  return workbook;
}

type ExcelPartReader = {
  _processWorksheetEntry: (
    stream: Iterable<string>,
    model: ExcelPackageModel,
    sheet: string,
    options: unknown,
    partName: string,
  ) => Promise<void>;
  parseSharedStrings: (stream: Iterable<string>) => Promise<object>;
  reconcile: (model: ExcelPackageModel, options: unknown) => void;
};

/** Makes ExcelJS read these texts instead of the parts of the same name in the package. */
async function replaceExcelParts(
  workbook: ExcelJS.Workbook,
  parts: ReadonlyMap<string, string>,
): Promise<void> {
  const reader = workbook.xlsx as unknown as ExcelPartReader;
  const readWorksheet = reader._processWorksheetEntry.bind(reader);
  reader._processWorksheetEntry = (stream, model, sheet, options, partName) => {
    const xml = parts.get(partName);
    return readWorksheet(
      xml === undefined ? stream : textChunks(xml),
      model,
      sheet,
      options,
      partName,
    );
  };
  const xml = parts.get("xl/sharedStrings.xml");
  if (xml === undefined) return;
  const strings = await reader.parseSharedStrings(textChunks(xml));
  const reconcile = reader.reconcile.bind(reader);
  reader.reconcile = (model, options) => {
    if (model.sharedStrings) model.sharedStrings.model = strings;
    reconcile(model, options);
  };
}

/** ExcelJS keeps everything it reads from one chunk until it has read the whole chunk. */
function* textChunks(text: string): Generator<string> {
  for (let start = 0; start < text.length; start += 16_384) yield text.slice(start, start + 16_384);
}

type ExcelRelationship = { Id: string; Type: string; Target: string };

/** Members of ExcelJS's ValueType. */
const EXCEL_NULL = 0 as ExcelJS.ValueType;
const EXCEL_NUMBER = 2 as ExcelJS.ValueType;
const EXCEL_STRING = 3 as ExcelJS.ValueType;
const EXCEL_DATE = 4 as ExcelJS.ValueType;
const EXCEL_FORMULA = 6 as ExcelJS.ValueType;
const EXCEL_RICH_TEXT = 8 as ExcelJS.ValueType;

/** The values of cells that hold the text of an unclear date. */
const UNREAD_DATES = new WeakSet<object>();

type ExcelSavedResult = string | number | boolean | Date | { error: string };

type ExcelCellModel = {
  address: string;
  type: ExcelJS.ValueType;
  value?: ExcelJS.CellValue;
  result?: ExcelSavedResult | undefined;
};

type ExcelPackageModel = {
  sheets?: Array<{ id: number }>;
  definedNames?: unknown[];
  worksheets: Array<{ id: number; mergeCells?: string[] }>;
  workbookRels?: ExcelRelationship[] | undefined;
  worksheetRels: Record<string, ExcelRelationship[] | undefined>;
  worksheetHash: Record<
    string,
    { rows?: Array<{ cells: Array<ExcelCellModel | undefined> } | undefined> } | undefined
  >;
  sharedStrings?: {
    model: object;
    getString(index: number): string | ExcelJS.CellRichTextValue | undefined;
  };
  tables: Record<string, object | undefined>;
  mediaIndex: Record<string, number | undefined>;
  drawings: Record<string, { anchors?: Array<{ picture?: object } | undefined> } | undefined>;
  drawingRels: Record<string, ExcelRelationship[] | undefined>;
  styles?:
    | {
        model: { styles?: object[] };
        getStyleModel(id: number): Partial<ExcelJS.Style> | null;
      }
    | undefined;
};

const DEFAULT_FONT = new WeakMap<ExcelJS.Workbook, Partial<ExcelJS.Font>>();

/** The font of cells without a style of their own, in a workbook read from a file. */
export function defaultExcelFont(workbook: ExcelJS.Workbook): Partial<ExcelJS.Font> | undefined {
  return DEFAULT_FONT.get(workbook);
}

/** The merged ranges of a loaded workbook by sheet id, until importWorkbook applies them. */
const PENDING_MERGES = new WeakMap<ExcelJS.Workbook, Map<number, string[]>>();

/**
 * ExcelJS looks parts up by the literal relationship target Excel writes: other
 * valid spellings of the same path crash it, or make it leave a sheet or picture
 * out. Give it that spelling, and refuse a linked part it did not read.
 * It also expands names, sheet ids and merged ranges; none of that reaches the model.
 */
function prepareExcelImport(
  workbook: ExcelJS.Workbook,
  inspected: readonly InspectedRelationship[],
  misreadValues: ReadonlyMap<string, MisreadValues>,
): void {
  for (const { kind, targetPart } of inspected) {
    // Without these parts ExcelJS turns text into numbers and dates into plain
    // numbers. It finds them by exactly these names, in this capitalization.
    if (
      (kind === "sharedStrings" && targetPart !== "xl/sharedStrings.xml") ||
      (kind === "styles" && targetPart !== "xl/styles.xml")
    ) {
      throw unreadPart(targetPart);
    }
  }
  const reader = workbook.xlsx as unknown as {
    reconcile: (model: ExcelPackageModel, options: unknown) => void;
  };
  const reconcile = reader.reconcile.bind(reader);
  const resolved = new Map(
    inspected.map((relationship) => [
      relationshipKey(relationship.sourcePart, relationship.id),
      relationship,
    ]),
  );
  // Preflight reports a drawing's other content as opaque.
  const pictureDrawings = new Set(
    inspected.filter(({ kind }) => kind === "image").map(({ sourcePart }) => sourcePart),
  );
  reader.reconcile = (model, options) => {
    const rewrite = (
      sourcePart: string,
      relationships: ExcelRelationship[] | undefined,
      root: string,
    ): ExcelRelationship[] | undefined =>
      relationships?.flatMap((relationship) => {
        const known = resolved.get(relationshipKey(sourcePart, relationship.Id));
        if (!known) throw unreadPart(sourcePart);
        // Preflight already read the comments.
        if (known.kind === "comments" || known.kind === "vmlDrawing") return [];
        const target = `${root}${known.targetPart.replace(/^xl\//, "")}`;
        if (
          (known.kind === "worksheet" && !model.worksheetHash[known.targetPart]) ||
          (known.kind === "table" && !model.tables[target]) ||
          (known.kind === "drawing" &&
            pictureDrawings.has(known.targetPart) &&
            !Object.hasOwn(model.drawings, known.targetPart.slice("xl/drawings/".length, -4))) ||
          (known.kind === "image" &&
            model.mediaIndex[known.targetPart.replace(/^xl\/media\//, "")] === undefined)
        ) {
          throw unreadPart(known.targetPart);
        }
        return [{ ...relationship, Target: target }];
      });

    model.workbookRels = rewrite("xl/workbook.xml", model.workbookRels, "");
    for (const [sheet, relationships] of Object.entries(model.worksheetRels)) {
      model.worksheetRels[sheet] = rewrite(`xl/worksheets/sheet${sheet}.xml`, relationships, "../");
    }
    for (const [name, relationships] of Object.entries(model.drawingRels)) {
      model.drawingRels[name] = rewrite(`xl/drawings/${name}.xml`, relationships, "../");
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
    // ExcelJS cannot look up a style in a file that has none.
    if (model.styles) model.styles.model.styles ??= [];
    // ExcelJS drops the style table once it has applied it to the cells.
    const font = model.styles?.getStyleModel(0)?.font;
    if (font) DEFAULT_FONT.set(workbook, font);
    assertPictureCount(model);
    // Names are not imported, and ExcelJS creates an object for every cell one covers.
    model.definedNames = [];
    // ExcelJS stores sheets by id, so repeated ids would replace each other.
    for (const [index, sheet] of (model.sheets ?? []).entries()) sheet.id = index + 1;
    const restoreResults = correctValues(model, misreadValues);
    reconcile(model, options);
    restoreResults();
    const merges = new Map<number, string[]>();
    for (const sheet of model.worksheets) {
      if (!sheet.mergeCells?.length) continue;
      merges.set(sheet.id, sheet.mergeCells);
      sheet.mergeCells = [];
    }
    PENDING_MERGES.set(workbook, merges);
  };
}

/**
 * Puts right the values ExcelJS misreads, and keeps formula results that are not numbers out of
 * its date conversion, which loses them in cells formatted as dates.
 */
function correctValues(
  model: ExcelPackageModel,
  misread: ReadonlyMap<string, MisreadValues>,
): () => void {
  const held: Array<{ cell: ExcelCellModel; result: ExcelSavedResult }> = [];
  // Many cells can share one rich text, so its parts are joined once.
  const joined = new Map<number, string | undefined>();
  const sharedText = (index: number): string | undefined => {
    if (!joined.has(index)) {
      const text = model.sharedStrings?.getString(index);
      joined.set(
        index,
        typeof text === "object" ? text.richText.map((part) => part.text).join("") : text,
      );
    }
    return joined.get(index);
  };
  for (const [partName, sheet] of Object.entries(model.worksheetHash)) {
    const values = misread.get(partName);
    sheet?.rows?.forEach((row, rowIndex) =>
      row?.cells.forEach((cell, cellIndex) => {
        if (!cell) return;
        const saved = values?.get(`${rowIndex}:${cellIndex}`);
        if (cell.type !== EXCEL_FORMULA) {
          if (saved !== undefined) correctValue(cell, saved);
          return;
        }
        if (saved === "empty") cell.result = "";
        else if (saved === "shared" && typeof cell.result === "number") {
          cell.result = sharedText(cell.result);
        } else if (saved instanceof Date) cell.result = saved;
        else if (typeof saved === "object") cell.result = saved.text;
        if (cell.result === undefined || typeof cell.result === "number") return;
        held.push({ cell, result: cell.result });
        cell.result = undefined;
      }),
    );
  }
  return () => {
    for (const { cell, result } of held) cell.result = result;
  };
}

/** Corrects a cell without a formula. */
function correctValue(cell: ExcelCellModel, saved: MisreadValue): void {
  if (saved === "empty") {
    cell.type = EXCEL_STRING;
    cell.value = "";
  } else if (saved !== "shared" && cell.type === EXCEL_NUMBER) {
    if (saved instanceof Date) {
      cell.type = EXCEL_DATE;
      cell.value = saved;
    } else {
      cell.type = EXCEL_RICH_TEXT;
      cell.value = { richText: [{ text: saved.text }] };
      UNREAD_DATES.add(cell.value);
    }
  }
}

function relationshipKey(sourcePart: string, id: string): string {
  return `${sourcePart.toLowerCase()}\u0000${id}`;
}

function unreadPart(partName: string): SpreadsheetSecurityError {
  return securityError(
    "Spreadsheet part has an unsupported name or form",
    "invalid-package",
    partName,
  );
}

/** Sheets can share a drawing, and ExcelJS copies its pictures for each of them. */
function assertPictureCount(model: ExcelPackageModel): void {
  const counts = new Map<string, number>();
  for (const [name, drawing] of Object.entries(model.drawings)) {
    counts.set(name, drawing?.anchors?.filter((anchor) => anchor?.picture).length ?? 0);
  }
  let pictures = 0;
  for (const relationships of Object.values(model.worksheetRels)) {
    for (const { Target } of relationships ?? []) {
      // The pattern ExcelJS uses to find the drawing.
      const name = /\/drawings\/([a-zA-Z0-9]+)[.][a-zA-Z]{3,4}$/.exec(Target)?.[1];
      pictures += (name && counts.get(name)) || 0;
    }
  }
  if (pictures > SPREADSHEET_SNAPSHOT_LIMITS.imagesTotal) {
    throw securityError("Workbook exceeds the total picture limit", "limit-exceeded");
  }
}

export type ImportedLegacyComment = {
  sheetName: string;
  cell: string;
  text: string;
};

/** Reads cell values, joining each shared rich text once and counting all text. */
function cellValueReader(limits: ImportedTextLimits): (value: ExcelJS.CellValue) => CellValue {
  const richTexts = new Map<object, string>();
  const seen = new Map<string, number>();
  return (source) => {
    const shared = source !== null && typeof source === "object" && "richText" in source;
    let value = shared ? richTexts.get(source) : undefined;
    if (value === undefined) {
      const imported = importCellValue(source);
      if (typeof imported !== "string") return imported;
      value = imported;
      if (shared) richTexts.set(source, value);
    }
    let bytes = seen.get(value);
    const repeated = bytes !== undefined;
    if (bytes === undefined) {
      bytes = limits.bytesOf(value);
      seen.set(value, bytes);
    }
    limits.add(repeated ? value.length : 0, bytes);
    return value;
  };
}

type SparseExcelRow = Pick<ExcelJS.Row, "number" | "height" | "hidden" | "outlineLevel"> & {
  style?: Partial<ExcelJS.Style>;
  _cells: Array<ExcelJS.Cell | undefined>;
};

/** ExcelJS's own storage: arrays by row and column number, with holes for what is absent. */
export type SparseExcelSheet = {
  _rows: Array<SparseExcelRow | undefined>;
  _merges: Record<string, { range: string }>;
};

/**
 * The filled entries of a sparse array, in order. ExcelJS's own iteration and `model` visit
 * every index up to the last row or column, however few of them a sheet uses.
 */
export function presentEntries<T>(entries: ReadonlyArray<T | undefined>): T[] {
  const present: T[] = [];
  for (const [index, entry] of Object.entries(entries)) {
    // Leaves out a row without a number, as ExcelJS's own iteration does.
    if (entry !== undefined && Number(index) >= 0) present.push(entry);
  }
  return present;
}

/** ExcelJS compares every merge with all earlier ones; here they are known not to overlap. */
function mergeExcelCells(
  sheet: ExcelJS.Worksheet,
  references: Iterable<string>,
  method: "mergeCells" | "mergeCellsWithoutStyle",
): void {
  const sparse = sheet as unknown as SparseExcelSheet;
  const merges = sparse._merges;
  for (const reference of references) {
    sparse._merges = {};
    sheet[method](reference);
    Object.assign(merges, sparse._merges);
  }
  sparse._merges = merges;
}

/** Applies a sheet's merged ranges to its cells, and to the imported worksheet. */
function importMerges(
  source: ExcelJS.Workbook,
  worksheet: Worksheet,
  sourceSheet: ExcelJS.Worksheet,
): void {
  const pending = PENDING_MERGES.get(source)?.get(sourceSheet.id);
  const references =
    pending ??
    Object.values((sourceSheet as unknown as SparseExcelSheet)._merges).map(({ range }) => range);
  if (references.length === 0) return;
  let ranges: RangeAddress[];
  try {
    ranges = references.map(parseRangeAddress);
    assertRangesDoNotOverlap(
      ranges.map((range, index) => ({ range, path: `${worksheet.name}!${references[index]}` })),
    );
  } catch (error) {
    const failure = securityError(
      "Worksheet merged ranges are invalid or overlap",
      "invalid-package",
    );
    Object.defineProperty(failure, "cause", { value: error, enumerable: false });
    throw failure;
  }
  // Each cell keeps the style it has in the file.
  if (pending) mergeExcelCells(sourceSheet, pending, "mergeCellsWithoutStyle");
  worksheet[ADD_IMPORTED_MERGES](ranges);
}

export function importWorkbook(
  source: ExcelJS.Workbook,
  legacyComments: readonly ImportedLegacyComment[] = [],
  frozenFormulas: FrozenFormulas = new FrozenFormulas(false),
): Workbook {
  const workbook = Workbook.create();
  const readCellValue = cellValueReader(new ImportedTextLimits("cells"));
  const addDataValidation = dataValidationReader(Boolean(source.properties?.date1904));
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

      importMerges(source, worksheet, sourceSheet);
      frozenFormulas.startSheet(sourceSheet.name);
      const sparse = sourceSheet as unknown as SparseExcelSheet;
      for (const row of presentEntries(sparse._rows)) {
        if (row.height && row.height > 0) {
          worksheet.setRowHeight(row.number - 1, pointsToPixels(row.height));
        }
        for (const cell of presentEntries(row._cells)) {
          if (cell.type === EXCEL_NULL) continue;
          const rowIndex = row.number - 1;
          const columnIndex = Number(cell.col) - 1;
          // ExcelJS repeats a merge's value in every cell it covers; only its
          // first cell holds one, or a sum over the area counts it repeatedly.
          const content = cell.isMerged && cell.master !== cell ? null : cell.value;
          let formula = formulaOf(content);
          let value: CellValue = null;
          if (cell.type === EXCEL_FORMULA) {
            const array = arrayFormulaOf(content);
            if (formula === null || array || !frozenFormulas.supports(formula)) {
              formula = null;
              value = readCellValue(savedResult(cell));
              const filled = filledFrom(rowIndex, columnIndex, array?.ref);
              if (filled) {
                frozenFormulas.addRange(filled, (atRow, atColumn) =>
                  holdsValue(sparse, atRow, atColumn),
                );
              } else frozenFormulas.add(rowIndex, columnIndex, value !== null);
            }
          } else {
            value = readCellValue(content);
            if (typeof content === "object" && content !== null && UNREAD_DATES.has(content)) {
              frozenFormulas.addUnreadDate(rowIndex, columnIndex);
            }
          }
          const format = importCellFormat(cell);
          if (value instanceof Date && !isDateFormat(format.numberFormat)) {
            // Without a date format it would be written, and shown, as a number.
            format.numberFormat = dateFormatFor(value);
          }
          worksheet.setCell(
            rowIndex,
            columnIndex,
            {
              value,
              formula,
              format,
            },
            "content",
          );
          addDataValidation(worksheet, rowIndex, columnIndex, cell.dataValidation);
        }
      }

      for (const [column, definition] of (sourceSheet.columns ?? []).entries()) {
        const width = definition?.width;
        if (width && width > 0) worksheet.setColumnWidth(column, excelWidthToPixels(width));
      }
      importTables(worksheet, sourceSheet);
      importImages(source, worksheet, sourceSheet);
      importConditionalFormattings(worksheet, sourceSheet);
    }
    const commentSheets = new Map<string, Worksheet>();
    for (const comment of legacyComments) {
      let worksheet = commentSheets.get(comment.sheetName);
      if (!worksheet) {
        worksheet = workbook.worksheets.getItem(comment.sheetName);
        commentSheets.set(comment.sheetName, worksheet);
      }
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
    mergeExcelCells(sheet, worksheet.mergeRegions().map(formatRangeAddress), "mergeCells");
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
  if ("error" in value) return value.error;
  if ("richText" in value) return value.richText.map((part) => part.text).join("");
  if ("text" in value) return value.text;
  return null;
}

/** The formula's text; data tables and cells filled down from another cell have none. */
function formulaOf(value: ExcelJS.CellValue): string | null {
  if (typeof value !== "object" || value === null || !("formula" in value)) return null;
  return value.formula?.trim() ? normalizeFormula(value.formula) : null;
}

/** The cells an array formula or data table fills. Only its first cell holds the formula. */
function arrayFormulaOf(value: ExcelJS.CellValue): { ref: string | undefined } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { shareType, ref } = value as { shareType?: string; ref?: string };
  return shareType === "array" || shareType === "dataTable" ? { ref } : undefined;
}

/** Whether the file saved a value in this cell. */
function holdsValue(sheet: SparseExcelSheet, row: number, column: number): boolean {
  const cell = sheet._rows[row]?._cells[column];
  if (!cell || cell.type === EXCEL_NULL) return false;
  return cell.type !== EXCEL_FORMULA || (savedResult(cell) ?? null) !== null;
}

/** Decides it the way ExcelJS does when it reads the cell back. */
function isDateFormat(format: string | undefined): boolean {
  return /[ymdhMsb]/.test((format ?? "").replace(/\[[^\]]*]/g, "").replace(/"[^"]*"/g, ""));
}

function dateFormatFor(date: Date): string {
  // A time without a date is stored on the day before Excel's first.
  if (date.getTime() < Date.UTC(1900, 0, 1)) return "hh:mm:ss";
  return date.getTime() % 86_400_000 === 0 ? "yyyy-mm-dd" : "yyyy-mm-dd hh:mm:ss";
}

/** The value a file saved for a formula. `cell.value` leaves out 0, false and empty text. */
function savedResult(cell: ExcelJS.Cell): ExcelJS.CellValue {
  const result = cell.result as ExcelJS.CellValue;
  const readable = result instanceof Date ? !Number.isNaN(result.getTime()) : !Number.isNaN(result);
  return readable ? result : null;
}

function exportComments(workbook: Workbook, worksheet: Worksheet, target: ExcelJS.Worksheet): void {
  for (const thread of workbook.comments.items) {
    const comment = thread.serialize();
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
  return Math.max(1, Math.round(points * (96 / 72)));
}

function pixelsToPoints(pixels: number): number {
  return Number((pixels * (72 / 96)).toFixed(2));
}

export async function workbookModelDigest(workbook: Workbook): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(workbook.toJSON())));
}
