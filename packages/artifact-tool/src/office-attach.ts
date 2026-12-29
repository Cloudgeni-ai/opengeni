import { DocxImportError } from "./document-docx-import/contract";
import { modelOfficeSource } from "./office-model-refusal";
import { PresentationSecurityError } from "./presentation-pptx-api";
import { SpreadsheetSecurityError } from "./spreadsheet-xlsx-api";

const REFUSALS = {
  workbook: (reason: string) => new SpreadsheetSecurityError(reason, "invalid-package"),
  document: (reason: string) => new DocxImportError("invalid_package", reason),
  presentation: (reason: string) => new PresentationSecurityError(reason, "invalid-package"),
};

/**
 * Loads an imported file into the editor's engine, which can refuse it. Kept
 * apart so that only imports load it, not every page that shows an artifact.
 */
export function attachImported<T>(kind: keyof typeof REFUSALS, attach: () => T): T {
  return modelOfficeSource(attach, (detail) =>
    REFUSALS[kind](`The editor cannot hold this ${kind}${detail}`),
  );
}
