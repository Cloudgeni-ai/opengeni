import type {
  SpreadsheetXlsxExportOptions,
  SpreadsheetXlsxImportLimits,
  SpreadsheetXlsxImportOptions,
} from "../spreadsheet-xlsx-api";
import { assertPlainDataRecord } from "./plain-data";

export const DEFAULT_XLSX_IMPORT_LIMITS: SpreadsheetXlsxImportLimits = Object.freeze({
  compressedBytes: 64 * 1024 * 1024,
  expandedBytes: 512 * 1024 * 1024,
  entryBytes: 128 * 1024 * 1024,
  entries: 20_000,
  compressionRatio: 100,
  inspectedXmlBytes: 64 * 1024 * 1024,
  xmlDepth: 128,
  xmlAttributesPerElement: 256,
  // One large sheet may hold what several sheets together may.
  xmlAttributesPerPart: 500_000,
  xmlAttributes: 500_000,
  xmlElementsPerPart: 1_000_000,
  xmlElements: 2_000_000,
  xmlTextCharactersPerPart: 16 * 1024 * 1024,
  xmlTextCharacters: 64 * 1024 * 1024,
  worksheetCellsPerPart: 1_000_000,
  worksheetCells: 1_000_000,
  formulasPerPart: 250_000,
  formulas: 1_000_000,
  formulaBytesPerPart: 16 * 1024 * 1024,
  formulaBytes: 64 * 1024 * 1024,
  sharedStrings: 1_000_000,
  cellStyles: 100_000,
  styleRecords: 250_000,
  commentsPerPart: 100_000,
  comments: 100_000,
  relationshipsPerPart: 4_096,
  relationships: 20_000,
  mediaEntries: 1_024,
  mediaEntryBytes: 32 * 1024 * 1024,
  mediaBytes: 128 * 1024 * 1024,
  imagePixels: 67_108_864,
});

/**
 * For reading back a file our own exporter wrote. It names more attributes per
 * row than most source files do, so an imported sheet at the limit above needs
 * more room on the way out. Uploaded files never get these limits.
 */
export const EXPORTED_XLSX_LIMITS: SpreadsheetXlsxImportLimits = Object.freeze({
  ...DEFAULT_XLSX_IMPORT_LIMITS,
  xmlAttributesPerPart: 2_000_000,
  xmlAttributes: 2_000_000,
});

export function validateImportOptions(options: SpreadsheetXlsxImportOptions): void {
  assertPlainDataRecord(options, new Set(["unsupportedContent", "limits"]), "XLSX import options");
  if (
    options.unsupportedContent !== undefined &&
    options.unsupportedContent !== "preserve" &&
    options.unsupportedContent !== "error"
  ) {
    throw new TypeError("XLSX unsupportedContent import policy is invalid");
  }
  if (options.limits !== undefined) {
    assertPlainDataRecord(
      options.limits,
      new Set(Object.keys(DEFAULT_XLSX_IMPORT_LIMITS)),
      "XLSX import limits",
    );
  }
}

export function validateExportOptions(options: SpreadsheetXlsxExportOptions): void {
  assertPlainDataRecord(
    options,
    new Set(["fileName", "unsupportedContent"]),
    "XLSX export options",
  );
  if (
    options.unsupportedContent !== undefined &&
    options.unsupportedContent !== "error" &&
    options.unsupportedContent !== "discard"
  ) {
    throw new TypeError("XLSX unsupportedContent export policy is invalid");
  }
  if (
    options.fileName !== undefined &&
    (typeof options.fileName !== "string" ||
      options.fileName.length === 0 ||
      options.fileName.length > 255 ||
      /[\u0000-\u001f\u007f]/.test(options.fileName))
  ) {
    throw new TypeError("XLSX export fileName must contain 1 through 255 safe characters");
  }
}

export function validateAttachOptions(options: Pick<SpreadsheetXlsxImportOptions, "limits">): void {
  assertPlainDataRecord(options, new Set(["limits"]), "XLSX envelope attach options");
  if (options.limits !== undefined) {
    assertPlainDataRecord(
      options.limits,
      new Set(Object.keys(DEFAULT_XLSX_IMPORT_LIMITS)),
      "XLSX import limits",
    );
  }
}

export function resolveImportLimits(
  options: Partial<SpreadsheetXlsxImportLimits> | undefined,
): SpreadsheetXlsxImportLimits {
  const resolved = { ...DEFAULT_XLSX_IMPORT_LIMITS, ...options };
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
      throw new TypeError(`XLSX import limit ${name} must be a positive integer`);
    }
  }
  // Public callers may reduce work budgets for their deployment, but must not
  // expand the audited hard envelope before ZIP/XML preflight.
  for (const [name, maximum] of Object.entries(DEFAULT_XLSX_IMPORT_LIMITS) as Array<
    [keyof SpreadsheetXlsxImportLimits, number]
  >) {
    if (resolved[name] > maximum) {
      throw new TypeError(
        `XLSX import limit ${name} cannot exceed its hard safety cap of ${maximum}`,
      );
    }
  }
  return resolved;
}
