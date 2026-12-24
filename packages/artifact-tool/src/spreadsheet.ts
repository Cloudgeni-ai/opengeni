import { ArtifactLimitError } from "./errors";
import type { FileBlob } from "./file-blob";
import { boundInspectionRecords, defineHelpEntries, filterHelpEntries } from "./inspection";
import {
  type CellAddress,
  EXCEL_MAX_COLUMNS,
  cellKey,
  formatCellAddress,
  formatRangeAddress,
  parseRangeAddress,
} from "./spreadsheet-address";
import {
  FormulaEvaluationBudget,
  type FormulaEvaluationLimits,
  evaluateFormula,
  referencesInFormula,
} from "./spreadsheet-formula";
import type {
  FormulaResult,
  HelpOptions,
  InspectOptions,
  InspectResult,
  RenderSpreadsheetOptions,
} from "./spreadsheet-types";
import { detachCellValue, rectangularize, truncateCell } from "./spreadsheet/cell-values";
import { WorkbookComments } from "./spreadsheet/comments";
import type {
  SerializedWorkbook,
  SpreadsheetRecalculationLimits,
  WorkbookChange,
  WorkbookChangeListener,
  WorkbookOptions,
} from "./spreadsheet/contract";
import { parseCsv } from "./spreadsheet/csv";
import {
  REASON_PRIORITY,
  RELEASE_WORKBOOK_RESOURCE,
  RESERVE_WORKBOOK_RESOURCE,
  STORED_CELL_ENTRIES,
} from "./spreadsheet/internal";
import { resolveRecalculationLimits } from "./spreadsheet/limits";
import {
  parseQualifiedRange,
  quoteSheetName,
  unquoteSheetName,
  validateSheetName,
} from "./spreadsheet/references";
import {
  SPREADSHEET_SNAPSHOT_LIMITS,
  type SerializedWorksheet,
  WORKBOOK_RESOURCE_LIMITS,
  type WorkbookResource,
} from "./spreadsheet/serialized";
import { validateSerializedWorkbookState } from "./spreadsheet/snapshot-validation";
import { snapshotLimit } from "./spreadsheet/snapshot-values";
import { Worksheet } from "./spreadsheet/worksheet";

export { InvalidSpreadsheetImageError } from "./spreadsheet-image";
export * from "./spreadsheet/charts";
export * from "./spreadsheet/comments";
export type {
  WorkbookOptions,
  SpreadsheetRecalculationLimits,
  RangeWritePayload,
  SparklineConfig,
  RangeSparklineConfig,
  WorkbookChange,
  SerializedWorkbook,
} from "./spreadsheet/contract";
export * from "./spreadsheet/drawings";
export * from "./spreadsheet/range";
export * from "./spreadsheet/rules";
export {
  SPREADSHEET_SNAPSHOT_LIMITS,
  SPREADSHEET_RECALCULATION_LIMITS,
} from "./spreadsheet/serialized";
export { validateSerializedWorkbook } from "./spreadsheet/snapshot-validation";
export { SparklineGroupCollection, SparklineGroup } from "./spreadsheet/sparklines";
export * from "./spreadsheet/tables";
export * from "./spreadsheet/worksheet";

/**
 * Skill-compatible TypeScript reference workbook used by conformance tests,
 * codecs, and local development. It is not selected as a production kernel
 * fallback; production editing must use the native or Worker/WASM session.
 */
export class Workbook {
  readonly worksheets: WorksheetCollection;
  readonly comments: WorkbookComments;
  private revisionValue = 0;
  private transactionDepth = 0;
  private changedSheets = new Set<string>();
  private pendingReason: WorkbookChange["reason"] = "content";
  private readonly listeners = new Set<WorkbookChangeListener>();
  private calculationRevision = -1;
  private readonly calculationCache = new Map<Worksheet, Map<number, FormulaResult>>();
  private readonly calculationStack = new Map<Worksheet, Set<number>>();
  private readonly objects = new Map<string, unknown>();
  private nextObjectId = 1;
  private readonly resourceCounts: Record<WorkbookResource, number> = {
    cells: 0,
    merges: 0,
    dimensionOverrides: 0,
    tables: 0,
    charts: 0,
    chartSeries: 0,
    chartPoints: 0,
    sparklineGroups: 0,
    sparklineCells: 0,
    sparklinePoints: 0,
    dataValidations: 0,
    conditionalFormats: 0,
    images: 0,
    imageBytes: 0,
    imageDataUrlBytes: 0,
    commentThreads: 0,
    comments: 0,
  };
  readonly formulaLimits: Readonly<FormulaEvaluationLimits>;
  readonly recalculationLimits: Readonly<SpreadsheetRecalculationLimits>;

  private constructor(options: WorkbookOptions = {}) {
    this.formulaLimits = new FormulaEvaluationBudget(options.formulaLimits).limits;
    this.recalculationLimits = resolveRecalculationLimits(options.recalculationLimits);
    this.worksheets = new WorksheetCollection(this);
    this.comments = new WorkbookComments(this);
  }

  static create(options: WorkbookOptions = {}): Workbook {
    return new Workbook(options);
  }

  static async fromCSV(
    csvText: string,
    options: { sheetName?: string; delimiter?: string } = {},
  ): Promise<Workbook> {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add(options.sheetName ?? "Sheet1");
    const rows = parseCsv(csvText, options.delimiter ?? ",");
    if (rows.length > 0) sheet.getRange("A1").writeValues(rectangularize(rows, null));
    return workbook;
  }

  get revision(): number {
    return this.revisionValue;
  }

  transact<T>(callback: () => T): T {
    this.transactionDepth += 1;
    try {
      return callback();
    } finally {
      this.transactionDepth -= 1;
      if (this.transactionDepth === 0 && this.changedSheets.size > 0) this.commit();
    }
  }

  onChange(listener: WorkbookChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  recalculate(): void {
    this.calculationCache.clear();
    this.calculationStack.clear();
    this.calculationRevision = this.revisionValue;
    // These are independent root evaluations. Reuse their scratch state while resetting fuel so
    // every root retains exactly the same limits as a freshly allocated budget and stack.
    const budget = new FormulaEvaluationBudget(this.formulaLimits);
    let rootSheet: Worksheet | undefined;
    const rootAddress: CellAddress = { row: 0, col: 0 };
    const evaluateRoot = (rootBudget: FormulaEvaluationBudget): FormulaResult =>
      this.evaluateCell(rootSheet!, rootAddress, rootBudget, 0);
    let calculationOperations = 0;
    let calculationCellReads = 0;
    try {
      budget.runIsolatedRoots((runRoot) => {
        for (const sheet of this.worksheets.items) {
          for (const [key, data] of sheet[STORED_CELL_ENTRIES]()) {
            if (data.formula) {
              rootSheet = sheet;
              const row = Math.floor(key / EXCEL_MAX_COLUMNS);
              rootAddress.row = row;
              rootAddress.col = key - row * EXCEL_MAX_COLUMNS;
              runRoot(evaluateRoot);
              calculationOperations += budget.operationCount;
              calculationCellReads += budget.cellReadCount;
              if (calculationOperations > this.recalculationLimits.maxOperations) {
                throw new ArtifactLimitError(
                  "spreadsheet recalculation operations",
                  calculationOperations,
                  this.recalculationLimits.maxOperations,
                );
              }
              if (calculationCellReads > this.recalculationLimits.maxCellReads) {
                throw new ArtifactLimitError(
                  "spreadsheet recalculation cell reads",
                  calculationCellReads,
                  this.recalculationLimits.maxCellReads,
                );
              }
            }
          }
        }
      });
    } catch (cause) {
      // Derived values are one transaction: never retain dependency cache writes from a failed
      // root or let repeated retries launder work around the fuel limits.
      this.calculationCache.clear();
      this.calculationStack.clear();
      this.calculationRevision = -1;
      throw cause;
    }
  }

  trace(reference: string): {
    root: string;
    nodes: Array<Record<string, unknown>>;
  } {
    const separator = reference.lastIndexOf("!");
    const sheetName =
      separator >= 0
        ? unquoteSheetName(reference.slice(0, separator))
        : this.worksheets.getActiveWorksheet().name;
    const addressText = separator >= 0 ? reference.slice(separator + 1) : reference;
    const rootSheet = this.worksheets.getItem(sheetName);
    const rootAddress = parseRangeAddress(addressText);
    const root = `${quoteSheetName(rootSheet.name)}!${formatCellAddress(rootAddress)}`;
    const nodes: Array<Record<string, unknown>> = [];
    const visited = new Set<string>();
    const budget = new FormulaEvaluationBudget(this.formulaLimits);

    const visit = (sheet: Worksheet, address: CellAddress, depth: number): void => {
      budget.assertDependencyDepth(depth);
      const id = `${sheet.id}:${address.row}:${address.col}`;
      if (visited.has(id)) return;
      visited.add(id);
      const data = sheet.cellData(address.row, address.col);
      const ref = `${quoteSheetName(sheet.name)}!${formatCellAddress(address)}`;
      nodes.push({
        id: ref,
        depth,
        formula: data.formula,
        value: this.valueAt(sheet, address),
      });
      if (!data.formula) return;
      for (const dependency of referencesInFormula(data.formula)) {
        const dependencySheet = dependency.sheetName
          ? this.worksheets.getItem(dependency.sheetName)
          : sheet;
        const dependencyCells =
          (dependency.end.row - dependency.start.row + 1) *
          (dependency.end.col - dependency.start.col + 1);
        budget.consumeCellReads(dependencyCells);
        for (let row = dependency.start.row; row <= dependency.end.row; row += 1) {
          for (let col = dependency.start.col; col <= dependency.end.col; col += 1) {
            visit(dependencySheet, { row, col }, depth + 1);
          }
        }
      }
    };

    visit(rootSheet, rootAddress, 0);
    return { root, nodes };
  }

  async inspect(options: InspectOptions): Promise<InspectResult> {
    const kinds = new Set(
      options.kind
        .split(",")
        .map((kind) => kind.trim())
        .filter(Boolean),
    );
    const records: Array<Record<string, unknown>> = [];
    const selectedRange = options.range ? parseQualifiedRange(options.range) : null;
    const selectedSheet = options.sheetId
      ? this.worksheets.getItem(options.sheetId)
      : selectedRange?.sheetName
        ? this.worksheets.getItem(selectedRange.sheetName)
        : null;
    if (
      selectedSheet &&
      selectedRange?.sheetName &&
      selectedSheet.name.toLowerCase() !== selectedRange.sheetName.toLowerCase()
    ) {
      throw new Error(
        `Inspect range sheet ${selectedRange.sheetName} conflicts with sheetId ${options.sheetId}`,
      );
    }
    const sheets = selectedSheet ? [selectedSheet] : this.worksheets.items;
    const maxResults = options.options?.maxResults ?? options.maxResults ?? 1_000;
    const search = options.search?.toLowerCase();
    const includes = new Set(
      (options.include ?? "values")
        .split(",")
        .map((include) => include.trim())
        .filter(Boolean),
    );

    if (kinds.has("workbook")) {
      records.push({
        kind: "workbook",
        revision: this.revisionValue,
        sheetCount: this.worksheets.items.length,
        formulaCount: this.worksheets.items.reduce(
          (count, sheet) => count + sheet.formulaCount(),
          0,
        ),
      });
    }
    for (const sheet of sheets) {
      if (records.length >= maxResults) break;
      if (kinds.has("sheet")) {
        const used = sheet.usedRangeAddress();
        records.push({
          kind: "sheet",
          id: sheet.id,
          name: sheet.name,
          usedRange: used ? formatRangeAddress(used) : null,
        });
      }
      if (kinds.has("region") || kinds.has("table")) {
        const address = selectedRange?.address ?? sheet.usedRangeAddress();
        if (address) {
          const tableMaxRows = Math.min(address.rowCount, options.tableMaxRows ?? 20);
          const tableMaxCols = Math.min(address.colCount, options.tableMaxCols ?? 20);
          const inspectedRange = sheet.getRangeByIndexes(
            address.row,
            address.col,
            tableMaxRows,
            tableMaxCols,
          );
          const values = inspectedRange.values.map((row) =>
            row.map((value) => truncateCell(value, options.tableMaxCellChars ?? 200)),
          );
          const record: Record<string, unknown> = {
            kind: kinds.has("table") ? "table" : "region",
            sheetId: sheet.id,
            sheetName: sheet.name,
            range: formatRangeAddress(address),
          };
          if (includes.has("values")) record.values = values;
          if (includes.has("formulas")) record.formulas = inspectedRange.formulas;
          records.push(record);
        }
        if (kinds.has("table") && !selectedRange) {
          for (const table of sheet.tables.items) records.push(table.inspectRecord());
        }
      }
      if (kinds.has("formula") || kinds.has("computedStyle") || kinds.has("match")) {
        const bounded = selectedRange?.address ?? sheet.usedRangeAddress();
        if (bounded) {
          for (let row = bounded.row; row < bounded.row + bounded.rowCount; row += 1) {
            for (let col = bounded.col; col < bounded.col + bounded.colCount; col += 1) {
              if (records.length >= maxResults) break;
              const data = sheet.cellData(row, col);
              const value = this.valueAt(sheet, { row, col });
              const haystack = `${data.formula ?? ""} ${String(value ?? "")}`.toLowerCase();
              if (search && !haystack.includes(search)) continue;
              const address = formatCellAddress({ row, col });
              if (kinds.has("formula") && data.formula) {
                records.push({
                  kind: "formula",
                  sheetId: sheet.id,
                  sheetName: sheet.name,
                  address,
                  formula: data.formula,
                  value,
                });
              }
              if (kinds.has("computedStyle") && Object.keys(data.format).length > 0) {
                records.push({
                  kind: "computedStyle",
                  sheetId: sheet.id,
                  sheetName: sheet.name,
                  address,
                  format: data.format,
                });
              }
              if (kinds.has("match") && (search || haystack.trim())) {
                records.push({
                  kind: "match",
                  sheetId: sheet.id,
                  sheetName: sheet.name,
                  address,
                  formula: data.formula,
                  value,
                });
              }
            }
          }
        }
      }
      if (kinds.has("drawing")) {
        for (const chart of sheet.charts.items) records.push(chart.inspectRecord());
        for (const sparkline of sheet.sparklineGroups.items)
          records.push(sparkline.inspectRecord());
        for (const image of sheet.images.items) records.push(image.inspectRecord());
      }
      if (kinds.has("sparkline") && !kinds.has("drawing")) {
        for (const sparkline of sheet.sparklineGroups.items)
          records.push(sparkline.inspectRecord());
      }
    }
    if (kinds.has("thread")) {
      for (const thread of this.comments.items) records.push(thread.inspectRecord());
    }

    const filtered = options.target
      ? records.filter((record) => record.id === options.target?.id)
      : records;
    const bounded = boundInspectionRecords(filtered, options.maxChars ?? 20_000);
    return bounded;
  }

  help(query: string, options: HelpOptions = {}): InspectResult {
    const entries = filterHelpEntries(HELP_ENTRIES, query, options.search, "fx.");
    return boundInspectionRecords(entries, options.maxChars ?? 6_000);
  }

  async render(options: RenderSpreadsheetOptions = {}): Promise<FileBlob> {
    const { renderWorkbook } = await import("@opengeni/artifact-tool/spreadsheet/render");
    return await renderWorkbook(this, options);
  }

  resolve(id: string): unknown {
    const value = this.objects.get(id);
    if (!value) throw new Error(`Unknown workbook object id: ${id}`);
    return value;
  }

  toJSON(): SerializedWorkbook {
    return structuredClone({
      version: 1,
      worksheets: this.worksheets.items.map((sheet) => sheet.serialize()),
      comments: this.comments.items.map((thread) => thread.serialize()),
    });
  }

  static fromJSON(input: unknown): Workbook {
    const validation = validateSerializedWorkbookState(input);
    const accepted = input as SerializedWorkbook;
    // Images were already copied into canonical, deeply frozen configs during preflight. Excluding
    // caller blobs from this clone avoids a second full raw-image allocation during restoration.
    const snapshot = structuredClone({
      version: accepted.version,
      worksheets: accepted.worksheets.map((worksheet) => ({
        ...worksheet,
        images: [],
      })),
      comments: accepted.comments,
    }) as SerializedWorkbook;
    let imageIndex = 0;
    for (let worksheetIndex = 0; worksheetIndex < snapshot.worksheets.length; worksheetIndex += 1) {
      snapshot.worksheets[worksheetIndex]!.images = accepted.worksheets[worksheetIndex]!.images.map(
        () => validation.normalizedImages[imageIndex++]!,
      );
    }
    const workbook = Workbook.create();
    workbook.transact(() => {
      for (const serialized of snapshot.worksheets) workbook.worksheets.restore(serialized);
      for (const serialized of snapshot.worksheets) {
        workbook.worksheets.getItem(serialized.id).restoreSparklines(serialized.sparklines);
      }
      for (const thread of snapshot.comments) workbook.comments.restore(thread);
    });
    return workbook;
  }

  valueAt(sheet: Worksheet, address: CellAddress): FormulaResult {
    if (this.calculationRevision !== this.revisionValue) {
      this.calculationCache.clear();
      this.calculationStack.clear();
      this.calculationRevision = this.revisionValue;
    }
    try {
      return detachCellValue(
        this.evaluateCell(sheet, address, new FormulaEvaluationBudget(this.formulaLimits), 0),
      );
    } catch (cause) {
      this.calculationCache.clear();
      this.calculationStack.clear();
      this.calculationRevision = -1;
      throw cause;
    }
  }

  markChanged(sheetId: string, reason: WorkbookChange["reason"]): void {
    this.changedSheets.add(sheetId);
    if (REASON_PRIORITY[reason] > REASON_PRIORITY[this.pendingReason]) this.pendingReason = reason;
    if (this.transactionDepth === 0) this.commit();
  }

  allocateId(prefix: string, value: unknown): string {
    const id = `${prefix}/${this.nextObjectId++}`;
    this.objects.set(id, value);
    return id;
  }

  registerId(id: string, value: unknown): void {
    if (this.objects.has(id)) throw new Error(`Duplicate workbook object id: ${id}`);
    this.objects.set(id, value);
    const suffix = id.slice(id.lastIndexOf("/") + 1);
    const numeric = suffix.length <= 16 && /^\d+$/.test(suffix) ? Number(suffix) : NaN;
    if (Number.isSafeInteger(numeric)) {
      this.nextObjectId = Math.max(this.nextObjectId, numeric + 1);
    }
  }

  [RESERVE_WORKBOOK_RESOURCE](resource: WorkbookResource, count = 1): void {
    const current = this.resourceCounts[resource];
    const maximum = WORKBOOK_RESOURCE_LIMITS[resource];
    if (!Number.isSafeInteger(count) || count < 0 || current > Number.MAX_SAFE_INTEGER - count) {
      throw new ArtifactLimitError(`workbook ${resource}`, Number.MAX_SAFE_INTEGER, maximum);
    }
    const next = current + count;
    if (next > maximum) {
      throw new ArtifactLimitError(`workbook ${resource}`, next, maximum);
    }
    this.resourceCounts[resource] = next;
  }

  [RELEASE_WORKBOOK_RESOURCE](resource: WorkbookResource, count = 1): void {
    const next = this.resourceCounts[resource] - count;
    if (!Number.isSafeInteger(count) || count < 0 || next < 0) {
      throw new Error(`Workbook ${resource} accounting underflow`);
    }
    this.resourceCounts[resource] = next;
  }

  private evaluateCell(
    sheet: Worksheet,
    address: CellAddress,
    budget: FormulaEvaluationBudget,
    depth: number,
  ): FormulaResult {
    const key = cellKey(address.row, address.col);
    budget.assertDependencyDepth(depth);
    const data = sheet.cellData(address.row, address.col);
    const sheetCache = this.calculationCache.get(sheet);
    const cached = sheetCache?.get(key);
    // Dependency formulas must be traversed under this root. Reusing a result computed at a
    // shallower depth would hide structural depth and launder the root's evaluation fuel.
    if (cached !== undefined && (depth === 0 || !data.formula)) return cached;
    let activeCells = this.calculationStack.get(sheet);
    if (activeCells?.has(key)) return "#CYCLE!";
    if (!data.formula) return data.value;
    if (!activeCells) {
      activeCells = new Set();
      this.calculationStack.set(sheet, activeCells);
    }
    activeCells.add(key);
    let result: FormulaResult;
    try {
      result = evaluateFormula(data.formula, {
        currentSheetName: sheet.name,
        budget,
        getCell: (sheetName, dependencyAddress) => {
          let dependencySheet: Worksheet;
          if (sheetName === sheet.name) {
            dependencySheet = sheet;
          } else {
            try {
              dependencySheet = this.worksheets.getItem(sheetName);
            } catch {
              return "#REF!";
            }
          }
          return this.evaluateCell(dependencySheet, dependencyAddress, budget, depth + 1);
        },
      });
    } finally {
      activeCells.delete(key);
    }
    if (sheetCache) sheetCache.set(key, result);
    else this.calculationCache.set(sheet, new Map([[key, result]]));
    return result;
  }

  private commit(): void {
    this.revisionValue += 1;
    this.calculationRevision = -1;
    const change: WorkbookChange = {
      revision: this.revisionValue,
      sheetIds: [...this.changedSheets].sort(),
      reason: this.pendingReason,
    };
    this.changedSheets.clear();
    this.pendingReason = "content";
    for (const listener of this.listeners) listener(change);
  }
}

export class WorksheetCollection {
  readonly items: Worksheet[] = [];
  private activeIndex = 0;

  constructor(private readonly workbook: Workbook) {}

  add(name: string): Worksheet {
    snapshotLimit(
      "workbook worksheet count",
      this.items.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.sheets,
    );
    const normalized = validateSheetName(name);
    if (this.items.some((sheet) => sheet.name.toLowerCase() === normalized.toLowerCase())) {
      throw new Error(`Worksheet already exists: ${name}`);
    }
    const sheet = new Worksheet(this.workbook, normalized);
    this.items.push(sheet);
    this.workbook.markChanged(sheet.id, "structure");
    return sheet;
  }

  getItem(nameOrId: string): Worksheet {
    const item = this.items.find(
      (sheet) => sheet.id === nameOrId || sheet.name.toLowerCase() === nameOrId.toLowerCase(),
    );
    if (!item) throw new Error(`Worksheet not found: ${nameOrId}`);
    return item;
  }

  getOrAdd(name: string, options: { renameFirstIfOnlyNewSpreadsheet?: boolean } = {}): Worksheet {
    const existing = this.items.find((sheet) => sheet.name.toLowerCase() === name.toLowerCase());
    if (existing) return existing;
    if (
      options.renameFirstIfOnlyNewSpreadsheet &&
      this.items.length === 1 &&
      this.items[0]?.usedRangeAddress() === null
    ) {
      this.items[0]!.name = validateSheetName(name);
      return this.items[0]!;
    }
    return this.add(name);
  }

  getItemAt(index: number): Worksheet {
    const sheet = this.items[index];
    if (!sheet) throw new Error(`Worksheet index out of range: ${index}`);
    return sheet;
  }

  getActiveWorksheet(): Worksheet {
    const sheet = this.items[this.activeIndex];
    if (!sheet) throw new Error("Workbook has no worksheets");
    return sheet;
  }

  setActiveWorksheet(sheet: Worksheet): void {
    const index = this.items.indexOf(sheet);
    if (index < 0) throw new Error("Worksheet belongs to another workbook");
    this.activeIndex = index;
  }

  restore(serialized: SerializedWorksheet): Worksheet {
    if (this.items.some((sheet) => sheet.name.toLowerCase() === serialized.name.toLowerCase())) {
      throw new Error(`Worksheet already exists: ${serialized.name}`);
    }
    const sheet = new Worksheet(this.workbook, serialized.name, serialized.id);
    this.items.push(sheet);
    sheet.restore(serialized);
    this.workbook.markChanged(sheet.id, "structure");
    return sheet;
  }
}

const HELP_ENTRIES = defineHelpEntries([
  ["worksheet.getRange", "Create an A1-addressed rectangular range", 'sheet.getRange("A1:C10")'],
  ["range.values", "Read or bulk-write a rectangular value matrix", "range.values = [[1, 2]]"],
  ["range.formulas", "Read or bulk-write formulas", 'range.formulas = [["=A1*2"]]'],
  [
    "range.format",
    "Apply fills, fonts, formats, borders, alignment, and sizing",
    'range.format = { fill: "#000", font: { bold: true } }',
  ],
  [
    "workbook.inspect",
    "Inspect workbook structure, regions, formulas, styles, drawings, and comments",
    'await workbook.inspect({ kind: "sheet,formula" })',
  ],
  [
    "workbook.render",
    "Render a sheet or range to PNG or SVG",
    'await workbook.render({ sheetName: "Sheet1", format: "png" })',
  ],
  ["workbook.trace", "Trace formula precedents from one cell", 'workbook.trace("Sheet1!A1")'],
  [
    "chart.add",
    "Add a worksheet chart from a range or configuration",
    'sheet.charts.add("line", sheet.getRange("A1:B4"))',
  ],
  [
    "sparklineGroups.add",
    "Add a bounded line, column, or stacked sparkline group with explicit target and source ranges",
    'sheet.sparklineGroups.add({ type: "line", targetRange: "E2:E4", sourceData: "B2:D4" })',
    'sheet.getRange("E2:E4").sparklines.add("line", sheet.getRange("B2:D4"))',
  ],
  [
    "comments.addThread",
    "Add a threaded comment to one cell",
    'workbook.comments.addThread({ cell: sheet.getRange("A1") }, "Note")',
  ],
  ["fx.SUM", "Sum numeric values", "=SUM(A1:A10)"],
  ["fx.AVERAGE", "Average numeric values", "=AVERAGE(A1:A10)"],
  [
    "fx.XLOOKUP",
    "Find a key and return a corresponding value",
    '=XLOOKUP(A1,B1:B10,C1:C10,"Missing")',
  ],
]);
