import type { DocumentPageGeometry } from "./contract";

export const DEFAULT_PAGE: DocumentPageGeometry = {
  widthPt: 612,
  heightPt: 792,
  marginTopPt: 72,
  marginRightPt: 72,
  marginBottomPt: 72,
  marginLeftPt: 72,
};

export const MAX_DOCUMENT_BLOCKS = 100_000;

export const MAX_TEXT_LENGTH = 10_000_000;

export const MAX_TEXT_RUNS = 250_000;

export const MAX_TABLE_CELLS = 1_000_000;

export const MAX_STRUCTURAL_ID = Number.MAX_SAFE_INTEGER - 1;

export const NAMESPACE_PATTERN = /^[0-9a-f]{16}$/;

export const DOCUMENT_INTERNAL_ACCESS = Symbol("document-internal-access");

export type DocumentInternalAccess = typeof DOCUMENT_INTERNAL_ACCESS;

export function assertDocumentInternalAccess(access: DocumentInternalAccess): void {
  if (access !== DOCUMENT_INTERNAL_ACCESS) {
    throw new Error("Document internals are not part of the public mutation API");
  }
}
