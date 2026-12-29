import { sha256Hex } from "@opengeni/contracts/values";
import { FileBlob } from "./file-blob";
import { recordFormulaValues, recordLeftOut } from "./office-left-out";
import { modelOfficeSource } from "./office-model-refusal";
import type { Workbook } from "./spreadsheet";
import {
  SpreadsheetFidelityError,
  type SpreadsheetFidelityIssue,
  type SpreadsheetLossPreservationEnvelope,
  SpreadsheetSecurityError,
  type SpreadsheetXlsxExportOptions,
  type SpreadsheetXlsxImportLimits,
  type SpreadsheetXlsxImportOptions,
  XLSX_MEDIA_TYPE,
} from "./spreadsheet-xlsx-api";
import { FrozenFormulas } from "./spreadsheet-xlsx-codec/frozen-formulas";
import { normalizeGeneratedZip } from "./spreadsheet-xlsx-codec/generated-zip";
import { leftOutOfWorkbook } from "./spreadsheet-xlsx-codec/left-out";
import {
  normalizeLossPreservationEnvelope,
  sameOpaqueContent,
} from "./spreadsheet-xlsx-codec/loss-preservation";
import {
  EXPORTED_XLSX_LIMITS,
  resolveImportLimits,
  validateAttachOptions,
  validateExportOptions,
  validateImportOptions,
} from "./spreadsheet-xlsx-codec/options";
import { toBytes } from "./spreadsheet-xlsx-codec/package-parts";
import { preflightXlsx } from "./spreadsheet-xlsx-codec/preflight";
import {
  defaultExcelFont,
  exportWorkbook,
  importWorkbook,
  loadExcelWorkbook,
  workbookModelDigest,
} from "./spreadsheet-xlsx-codec/workbook";
import { UNSUPPORTED_FORMULAS } from "./spreadsheet-xlsx-codec/xml-inspection";
import {
  LOSS_PRESERVATION,
  cloneOpaqueContent,
  hasOpaqueContent,
  opaqueContentIssues,
  spreadsheetFidelityReport,
  spreadsheetLossPreservationEnvelope,
} from "./spreadsheet-xlsx-state";
import { keepExcelText } from "./zip-text";

/** XLSX codec around the canonical Workbook model. */
// eslint-disable-next-line typescript/no-extraneous-class -- Skill-compatible static facade.
export class SpreadsheetXlsxCodec {
  static async importXlsx(
    input: FileBlob | Blob | ArrayBuffer | Uint8Array,
    options: SpreadsheetXlsxImportOptions = {},
  ): Promise<Workbook> {
    validateImportOptions(options);
    return await importWithin(input, resolveImportLimits(options.limits), options);
  }

  static async exportXlsx(
    workbook: Workbook,
    options: SpreadsheetXlsxExportOptions = {},
  ): Promise<FileBlob> {
    validateExportOptions(options);
    // Validation also catches hostile state injected through reflection before any source bytes
    // are returned or ExcelJS is allocated.
    workbook.toJSON();
    const envelope = LOSS_PRESERVATION.get(workbook);
    if (envelope && (await workbookModelDigest(workbook)) === envelope.modelDigest) {
      return FileBlob.fromBytes(envelope.sourceBytes.slice(), {
        type: XLSX_MEDIA_TYPE,
        name: options.fileName ?? "workbook.xlsx",
      });
    }

    const issues = spreadsheetFidelityReport(workbook).filter(
      (issue) => issue.severity === "error",
    );
    if (issues.length > 0 && options.unsupportedContent !== "discard") {
      throw new SpreadsheetFidelityError(
        'XLSX export would discard unsupported editable content; remove it or explicitly export with unsupportedContent: "discard"',
        issues,
      );
    }

    const excelWorkbook = await exportWorkbook(workbook);
    keepExcelText(excelWorkbook.xlsx);
    const output = await excelWorkbook.xlsx.writeBuffer({
      zip: { compression: "DEFLATE", compressionOptions: { level: 6 } },
    });
    return FileBlob.fromBytes(normalizeGeneratedZip(new Uint8Array(output)), {
      type: XLSX_MEDIA_TYPE,
      name: options.fileName ?? "workbook.xlsx",
    });
  }

  static fidelityReport(workbook: Workbook): readonly SpreadsheetFidelityIssue[] {
    workbook.toJSON();
    return spreadsheetFidelityReport(workbook);
  }

  /**
   * Returns a portable copy of the opaque original-package envelope.
   * Persist it beside Workbook.toJSON(); the Workbook JSON intentionally does not contain Office bytes.
   */
  static lossPreservationEnvelope(workbook: Workbook): SpreadsheetLossPreservationEnvelope | null {
    workbook.toJSON();
    return spreadsheetLossPreservationEnvelope(workbook);
  }

  /** Reattaches a separately persisted envelope to a restored canonical workbook snapshot. */
  static async attachLossPreservationEnvelope(
    workbook: Workbook,
    envelope: SpreadsheetLossPreservationEnvelope,
    options: Pick<SpreadsheetXlsxImportOptions, "limits"> = {},
  ): Promise<void> {
    workbook.toJSON();
    validateAttachOptions(options);
    const normalizedEnvelope = normalizeLossPreservationEnvelope(envelope);
    const sourceBytes = normalizedEnvelope.sourceBytes;
    if (normalizedEnvelope.sourceDigest !== (await sha256Hex(sourceBytes))) {
      throw new SpreadsheetSecurityError(
        "Spreadsheet loss-preservation source digest does not match its bytes",
        "invalid-package",
      );
    }
    const preflight = await preflightXlsx(sourceBytes, resolveImportLimits(options.limits));
    if (!sameOpaqueContent(preflight.opaqueContent, normalizedEnvelope.opaqueContent)) {
      throw new SpreadsheetSecurityError(
        "Spreadsheet loss-preservation envelope metadata does not match its XLSX bytes",
        "invalid-package",
      );
    }
    const projectedSource = await loadExcelWorkbook(
      sourceBytes,
      preflight.relationships,
      preflight,
    );
    const projectedDigest = await workbookModelDigest(
      importWorkbook(projectedSource, preflight.comments, frozenFormulasOf(preflight)),
    );
    const targetDigest = await workbookModelDigest(workbook);
    if (
      projectedDigest !== normalizedEnvelope.modelDigest ||
      targetDigest !== normalizedEnvelope.modelDigest
    ) {
      throw new SpreadsheetSecurityError(
        "Spreadsheet loss-preservation envelope belongs to a different workbook snapshot",
        "invalid-package",
      );
    }
    LOSS_PRESERVATION.set(workbook, {
      sourceBytes,
      sourceDigest: normalizedEnvelope.sourceDigest,
      importedRevision: workbook.revision,
      opaqueContent: cloneOpaqueContent(preflight.opaqueContent),
      modelDigest: normalizedEnvelope.modelDigest,
    });
  }
}

/** Reads back a workbook that `exportXlsx` wrote, refusing anything it could not have written. */
export async function importExportedXlsx(output: Uint8Array): Promise<Workbook> {
  const { workbook } = await readWorkbook(output, EXPORTED_XLSX_LIMITS, {
    unsupportedContent: "error",
  });
  return workbook;
}

async function importWithin(
  input: FileBlob | Blob | ArrayBuffer | Uint8Array,
  limits: SpreadsheetXlsxImportLimits,
  options: Pick<SpreadsheetXlsxImportOptions, "unsupportedContent">,
): Promise<Workbook> {
  const { workbook, excelWorkbook, preflight, sourceBytes, frozenFormulas } = await readWorkbook(
    input,
    limits,
    options,
  );
  const formulaValues = frozenFormulas.values();
  if (formulaValues) recordFormulaValues(workbook, formulaValues);
  recordLeftOut(
    workbook,
    leftOutOfWorkbook(excelWorkbook, {
      comments: preflight.comments.length > 0,
      shapes: preflight.shapes,
      namedRanges: preflight.namedRanges,
      printNames: preflight.printNames,
      features: preflight.opaqueContent.features,
      frozenFormulas: frozenFormulas.any(),
      defaultFont: defaultExcelFont(excelWorkbook),
    }),
  );
  LOSS_PRESERVATION.set(workbook, {
    sourceBytes,
    sourceDigest: await sha256Hex(sourceBytes),
    importedRevision: workbook.revision,
    opaqueContent: cloneOpaqueContent(preflight.opaqueContent),
    modelDigest: await workbookModelDigest(workbook),
  });
  return workbook;
}

async function readWorkbook(
  input: FileBlob | Blob | ArrayBuffer | Uint8Array,
  limits: SpreadsheetXlsxImportLimits,
  options: Pick<SpreadsheetXlsxImportOptions, "unsupportedContent">,
) {
  const sourceBytes = await toBytes(input, limits.compressedBytes);
  const preflight = await preflightXlsx(sourceBytes, limits);
  if (hasOpaqueContent(preflight.opaqueContent) && options.unsupportedContent === "error") {
    throw new SpreadsheetFidelityError(
      "The XLSX contains bounded inert OOXML outside the editable spreadsheet model",
      opaqueContentIssues(preflight.opaqueContent, "error"),
    );
  }

  // toBytes always returns an owned, full-span Uint8Array. Hand that buffer to ExcelJS directly;
  // retaining unsupported OOXML then needs only this one canonical package copy.
  const excelWorkbook = await loadExcelWorkbook(sourceBytes, preflight.relationships, preflight);
  const frozenFormulas = frozenFormulasOf(preflight);
  const workbook = modelOfficeSource(
    () => importWorkbook(excelWorkbook, preflight.comments, frozenFormulas),
    (detail) =>
      new SpreadsheetSecurityError(
        `The workbook contains an invalid or unsupported value${detail}`,
        "invalid-package",
      ),
  );
  return { workbook, excelWorkbook, preflight, sourceBytes, frozenFormulas };
}

function frozenFormulasOf(preflight: Awaited<ReturnType<typeof preflightXlsx>>): FrozenFormulas {
  return new FrozenFormulas(preflight.opaqueContent.features.includes(UNSUPPORTED_FORMULAS));
}
