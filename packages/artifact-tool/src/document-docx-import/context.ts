import type { BoundedZipEntry } from "../bounded-zip";
import { DocxImportError, type DocxImportLimits, type ImportedTrackedChange } from "./contract";

export type ZipEntry = BoundedZipEntry;

export type Relationship = {
  id: string;
  type: string;
  target: string;
  sourcePart: string;
  partName: string;
};

export type ImportBudget = {
  limits: DocxImportLimits;
  xmlBytes: number;
  xmlRetainedCharacters: number;
  xmlNodes: number;
  blocks: number;
  textCharacters: number;
  nextBlockId: number;
  hasTabCharacter: boolean;
};

export type ParseContext = {
  budget: ImportBudget;
  trackedChanges: ImportedTrackedChange[];
  idPrefix: string;
};

export function limitError(message: string, partName?: string): DocxImportError {
  return new DocxImportError("limit_exceeded", message, partName);
}
