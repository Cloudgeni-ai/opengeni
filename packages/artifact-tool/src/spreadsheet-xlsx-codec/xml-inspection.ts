import type { SaxesTagNS } from "saxes";
import type { SpreadsheetOpaqueRelationship } from "../spreadsheet-xlsx-api";
import { securityError } from "./package-parts";

export type ContentTypeDeclaration =
  | { kind: "default"; extension: string; contentType: string }
  | { kind: "override"; partName: string; contentType: string };

export type InspectedRelationship = SpreadsheetOpaqueRelationship & {
  id: string;
  kind: string;
  opaque: boolean;
};

export type WorkbookSheetBinding = { name: string; relationshipId: string };

export type LegacyCommentRecord = { cell: string; text: string };

/**
 * What a cell holds where ExcelJS reads something else: a formula result that is an index into
 * the shared strings, which it takes for a number, empty text, which it takes for no value, or a
 * date in ISO form, of which it reads only the year. `text` is one that is not a clear date.
 */
export type MisreadValue = "shared" | "empty" | Date | Readonly<{ text: string }>;

/** By position, as `row:cell`: the index of the row in the file, and of the cell in the row. */
export type MisreadValues = ReadonlyMap<string, MisreadValue>;

/** The opaque feature of a workbook with formulas the editable model cannot hold. */
export const UNSUPPORTED_FORMULAS = "unsupported-formulas";

/** The opaque feature of a workbook with input rules the reader cannot keep as they are. */
export const UNSUPPORTED_INPUT_RULES = "unsupported-input-rules";

export type XmlInspection = {
  attributes: number;
  elements: number;
  textCharacters: number;
  worksheetCells: number;
  /** Cells covered by merged ranges, which ExcelJS materializes as real cells. */
  worksheetMergeCells: number;
  /** Addresses covered by data-validation ranges, which ExcelJS expands into map entries. */
  worksheetValidationAddresses: number;
  /** Cells covered by array formulas and data tables. */
  worksheetArrayCells: number;
  /** Columns up to the last one the sheet uses, each of which ExcelJS materializes. */
  worksheetColumns: number;
  formulas: number;
  formulaBytes: number;
  sharedStrings: number;
  cellStyles: number;
  styleRecords: number;
  workbookSheets: WorkbookSheetBinding[];
  /** Whether the workbook names ranges, and whether it sets what to print. */
  namedRanges: boolean;
  printNames: boolean;
  comments: LegacyCommentRecord[];
  misreadValues: MisreadValues;
  /** The part as ExcelJS has to be given it, if it would misread the part as it is. */
  readerXml?: string;
  relationships: InspectedRelationship[];
  contentTypes: ContentTypeDeclaration[];
  opaqueFeatures: string[];
};

export const SUPPORTED_CONDITIONAL_FORMAT_RULE_TYPES = new Set([
  "cellis",
  "expression",
  "colorscale",
  "databar",
  "iconset",
  "containstext",
  "notcontainstext",
  "beginswith",
  "endswith",
  "containsblanks",
  "notcontainsblanks",
  "containserrors",
  "notcontainserrors",
  "duplicatevalues",
  "uniquevalues",
  "timeperiod",
  "top10",
  "aboveaverage",
]);

export function localAttributes(tag: SaxesTagNS, entryName: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const attribute of Object.values(tag.attributes)) {
    const name = attribute.local;
    if (attributes.has(name)) {
      throw securityError("OOXML element has duplicate local attributes", "unsafe-xml", entryName);
    }
    attributes.set(name, attribute.value);
  }
  return attributes;
}

export function isTruthyXml(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

export function positiveXmlNumber(value: string | undefined): boolean {
  if (value === undefined) return false;
  const number = Number(value);
  return Number.isFinite(number) && number > 0;
}

export function xmlAttributesEqual(
  actual: ReadonlyMap<string, string>,
  expected: Readonly<Record<string, string>>,
): boolean {
  const entries = Object.entries(expected);
  return (
    actual.size === entries.length && entries.every(([name, value]) => actual.get(name) === value)
  );
}
