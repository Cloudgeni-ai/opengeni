import { SaxesParser, type SaxesTagNS } from "saxes";
import { boundedUtf8ByteLength } from "../raster-image";
import { isActiveFormula, validateSupportedFormula } from "../spreadsheet-formula";
import {
  EXCEL_MAX_COLUMNS,
  EXCEL_MAX_ROWS,
  type RangeAddress,
  formatCellAddress,
  parseRangeAddress,
} from "../spreadsheet-address";
import {
  SpreadsheetSecurityError,
  type SpreadsheetXlsxImportLimits,
} from "../spreadsheet-xlsx-api";
import { inspectContentTypeTag } from "./content-types";
import { parseIsoDate } from "./iso-date";
import { detectOpaqueXmlFeature } from "./opaque-features";
import { assertSafeFormula, securityError } from "./package-parts";
import { type TextSpan, isReadableRule, xmlForReader } from "./reader-xml";
import { inspectRelationshipTag } from "./relationships";
import {
  type LegacyCommentRecord,
  type MisreadValue,
  UNSUPPORTED_FORMULAS,
  UNSUPPORTED_INPUT_RULES,
  type XmlInspection,
  localAttributes,
} from "./xml-inspection";

const FORMULA_ELEMENTS = new Set([
  "f",
  "formula",
  "formula1",
  "formula2",
  "definedName",
  "calculatedColumnFormula",
  "totalsRowFormula",
]);

/** What ExcelJS reads inside each element of a sheet's data. Anything else ends its parent early. */
const READ_CHILDREN: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["sheetData", new Set(["row"])],
  ["row", new Set(["c"])],
  ["c", new Set(["f", "v", "is", "t", "r"])],
  ["is", new Set(["t", "r"])],
  ["f", new Set<string>()],
  ["v", new Set<string>()],
  ["t", new Set<string>()],
]);

const PLAIN_SHEET = String.raw`(?:'(?:[^'[\]|:*?/\\]|'')+'|[\p{L}_][\p{L}\p{N}_.]*)!`;
const PLAIN_RANGE = String.raw`(?:\$?[A-Z]{1,3}\$?\d{1,7}(?::\$?[A-Z]{1,3}\$?\d{1,7})?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d{1,7}:\$?\d{1,7})`;
/**
 * Ranges on sheets of this workbook, however large: Excel stores repeated header rows,
 * print areas and filters as names like this. Names are not imported, so nothing reads them.
 */
const PLAIN_RANGES = new RegExp(
  `^${PLAIN_SHEET}${PLAIN_RANGE}(?:,${PLAIN_SHEET}${PLAIN_RANGE})*$`,
  "u",
);

const STYLE_RECORD_ELEMENTS = new Set([
  "numFmt",
  "font",
  "fill",
  "border",
  "xf",
  "cellStyle",
  "dxf",
]);

/** Excel's own limit for number formats and names. Every cell with the style repeats them. */
const MAX_STYLE_ATTRIBUTE_CHARACTERS = 255;

export function inspectXml(
  xml: string,
  entryName: string,
  limits: SpreadsheetXlsxImportLimits,
  entryNames: ReadonlyMap<string, string>,
): XmlInspection {
  const result: XmlInspection = {
    attributes: 0,
    elements: 0,
    textCharacters: 0,
    worksheetCells: 0,
    worksheetMergeCells: 0,
    worksheetValidationAddresses: 0,
    worksheetArrayCells: 0,
    worksheetColumns: 0,
    formulas: 0,
    formulaBytes: 0,
    sharedStrings: 0,
    cellStyles: 0,
    styleRecords: 0,
    workbookSheets: [],
    namedRanges: false,
    printNames: false,
    comments: [],
    misreadValues: new Map(),
    relationships: [],
    contentTypes: [],
    opaqueFeatures: [],
  };
  const features = new Set<string>();
  const relationshipIds = new Set<string>();
  const relationshipTags: Array<ReadonlyMap<string, string>> = [];
  const stack: string[] = [];
  /** The same elements, with their prefixes. */
  const names: string[] = [];
  const isWorksheet = /^xl\/worksheets\/[^/]+\.xml$/i.test(entryName);
  const isSharedStrings = /^xl\/sharedStrings\.xml$/i.test(entryName);
  /** The depth of the innermost open element of the sheet's data that ExcelJS reads by name. */
  let readDepth = 0;
  let readParent = "";
  /** Elements to leave out of what ExcelJS reads, in order. */
  const omitted: TextSpan[] = [];
  /** An open element of the sheet's data that is left out. */
  let skipped: { start: number; name: string; depth: number } | null = null;
  let rule: { start: number; name: string; type: string; operands: (string | null)[] } | null =
    null;
  let hasCdata = false;
  let hasSheetData = false;
  // ExcelJS reads the unprefixed rows and cells of a sheet, in this order.
  let rowIndex = -1;
  let cellIndex = -1;
  let rowNumber = 0;
  let cellColumn = 0;
  let cell: {
    key: string | null;
    row: number;
    column: number;
    reference: string;
    type: string;
    hasFormula: boolean;
    frozen: boolean;
    result: string | null;
  } | null = null;
  const misreadValues = new Map<string, MisreadValue>();
  /** The last row an array formula fills in each column it reaches. */
  const arrayRows = new Map<number, number>();
  let activeFormula: { name: string; text: string } | null = null;
  let activeMetadata: { name: string; text: string } | null = null;
  let activeComment: LegacyCommentRecord | null = null;
  let failed: unknown;
  const parser = new SaxesParser<{ xmlns: true }>({ xmlns: true });
  /** Where the tag that was just read starts. A tag cannot contain another `<`. */
  const tagStart = (): number => xml.lastIndexOf("<", parser.position - 1);
  const omit = ({ start, name }: { start: number; name: string }): void => {
    const end = parser.position;
    if (!xml.startsWith(`<${name}`, start) || xml[end - 1] !== ">") {
      throw securityError("Worksheet markup is unsupported", "invalid-package", entryName);
    }
    // What was left out inside it goes with it.
    while (omitted.length > 0 && omitted.at(-1)!.start >= start) omitted.pop();
    omitted.push({ start, end });
  };

  const chargeText = (text: string): void => {
    result.textCharacters += text.length;
    if (result.textCharacters > limits.xmlTextCharactersPerPart) {
      throw securityError(
        `OOXML part exceeds the ${limits.xmlTextCharactersPerPart} text-character limit`,
        "limit-exceeded",
        entryName,
      );
    }
    if (activeFormula) {
      activeFormula.text += text;
      if (boundedUtf8ByteLength(activeFormula.text, 8_192) > 8_192) {
        throw securityError(
          "Spreadsheet formula exceeds its byte limit",
          "limit-exceeded",
          entryName,
        );
      }
    }
    if (activeMetadata) activeMetadata.text += text;
    if (activeComment && stack.at(-1) === "t") activeComment.text += text;
  };

  parser.on("doctype", () => {
    throw securityError(
      "DTD and entity declarations are forbidden in OOXML",
      "unsafe-xml",
      entryName,
    );
  });
  parser.on("processinginstruction", () => {
    throw securityError("OOXML processing instructions are unsupported", "unsafe-xml", entryName);
  });
  parser.on("comment", (text) => {
    // Readers skip comments, so the formula they read is not the one checked here.
    if (activeFormula) {
      throw securityError(
        "Spreadsheet formula elements cannot contain comments",
        "unsafe-xml",
        entryName,
      );
    }
    chargeText(text);
  });
  const readText = (text: string): void => {
    chargeText(text);
    if (!skipped && cell?.result != null && stack.at(-1) === "v") cell.result += text;
  };
  parser.on("text", readText);
  parser.on("cdata", (text) => {
    // ExcelJS skips it, so the formula it reads is not the one checked here.
    if (activeFormula) {
      throw securityError("Spreadsheet formula elements cannot use CDATA", "unsafe-xml", entryName);
    }
    hasCdata = true;
    readText(text);
  });
  parser.on("opentag", (tag: SaxesTagNS) => {
    const localName = tag.local;
    if (activeFormula) {
      throw securityError(
        "Spreadsheet formula elements cannot contain child markup",
        "unsafe-xml",
        entryName,
      );
    }
    result.elements += 1;
    if (result.elements > limits.xmlElementsPerPart) {
      throw securityError(
        `OOXML part exceeds the ${limits.xmlElementsPerPart} element limit`,
        "limit-exceeded",
        entryName,
      );
    }
    const elementAttributes = Object.keys(tag.attributes).length;
    if (elementAttributes > limits.xmlAttributesPerElement) {
      throw securityError(
        `OOXML element exceeds the ${limits.xmlAttributesPerElement} attribute limit`,
        "limit-exceeded",
        entryName,
      );
    }
    result.attributes += elementAttributes;
    if (result.attributes > limits.xmlAttributesPerPart) {
      throw securityError(
        `OOXML part exceeds the ${limits.xmlAttributesPerPart} attribute limit`,
        "limit-exceeded",
        entryName,
      );
    }
    stack.push(localName);
    names.push(tag.name);
    if (stack.length > limits.xmlDepth) {
      throw securityError(
        `OOXML nesting exceeds the ${limits.xmlDepth} level limit`,
        "limit-exceeded",
        entryName,
      );
    }
    const attributes = localAttributes(tag, entryName);
    rejectActiveXmlElement(entryName, localName, attributes);
    detectOpaqueXmlFeature(entryName, localName, attributes, stack, features);

    if (/^xl\/workbook\.xml$/i.test(entryName) && localName === "sheet") {
      const name = attributes.get("name");
      const relationshipId = attributes.get("id");
      if (!name || name.length > 31 || !relationshipId || relationshipId.length > 512) {
        throw securityError(
          "Workbook sheet binding is missing or invalid",
          "invalid-package",
          entryName,
        );
      }
      result.workbookSheets.push({ name, relationshipId });
    }
    if (/^xl\/workbook\.xml$/i.test(entryName) && localName === "definedName") {
      const name = attributes.get("name") ?? "";
      if (/^_xlnm\.Print_/i.test(name)) result.printNames = true;
      else if (!/^_xlnm\./i.test(name)) result.namedRanges = true;
    }
    if (/^xl\/comments(?:\/[^/]+|[^/]*)\.xml$/i.test(entryName) && localName === "comment") {
      if (activeComment) {
        throw securityError("Spreadsheet comments cannot be nested", "unsafe-xml", entryName);
      }
      if (result.comments.length >= limits.commentsPerPart) {
        throw securityError(
          `OOXML part exceeds the ${limits.commentsPerPart} comment limit`,
          "limit-exceeded",
          entryName,
        );
      }
      const ref = attributes.get("ref");
      let range: RangeAddress;
      try {
        if (!ref) throw new Error("missing comment reference");
        range = parseRangeAddress(ref);
      } catch (error) {
        const failure = securityError(
          "Spreadsheet comment reference is invalid",
          "invalid-package",
          entryName,
        );
        Object.defineProperty(failure, "cause", {
          value: error,
          enumerable: false,
        });
        throw failure;
      }
      if (range.rowCount !== 1 || range.colCount !== 1) {
        throw securityError(
          "Spreadsheet comment must reference one cell",
          "invalid-package",
          entryName,
        );
      }
      activeComment = { cell: formatCellAddress(range), text: "" };
    }

    // ExcelJS starts over at every element with this name, wherever it is.
    if (isWorksheet && localName === "worksheet" && stack.length !== 1) {
      throw securityError("Worksheet markup is unsupported", "invalid-package", entryName);
    }
    if (isWorksheet && localName === "sheetData") {
      // ExcelJS reads one anywhere, and the last one it reads replaces the others.
      if (tag.name !== "sheetData" || stack.length !== 2 || hasSheetData) {
        throw securityError(
          "Spreadsheet cells are stored in an unsupported form",
          "invalid-package",
          entryName,
        );
      }
      hasSheetData = true;
    }
    if (isWorksheet && (skipped || (readDepth > 0 && stack.length > readDepth + 1))) {
      // In rich text, ExcelJS ends the text at an inner run and loses what follows.
      if (localName === "row" || localName === "c" || (!skipped && tag.name === "r")) {
        throw securityError(
          "Spreadsheet cells are inside unsupported markup",
          "invalid-package",
          entryName,
        );
      }
    } else if (isWorksheet && readDepth === 0) {
      if (tag.name === "sheetData") {
        readDepth = stack.length;
        readParent = tag.name;
      }
    } else if (isWorksheet && stack.length === readDepth + 1) {
      const children = READ_CHILDREN.get(readParent)!;
      if (children.has(tag.name)) {
        // Rich text has a reader of its own.
        if (tag.name !== "r") {
          readDepth = stack.length;
          readParent = tag.name;
        }
      } else if (
        children.size === 0 ||
        children.has(localName) ||
        localName === "row" ||
        localName === "c"
      ) {
        throw securityError(
          "Spreadsheet cells contain unsupported markup",
          "invalid-package",
          entryName,
        );
      } else {
        skipped = { start: tagStart(), name: tag.name, depth: stack.length };
        features.add("worksheet-extensions");
      }
    }
    /** Whether ExcelJS reads this element as one of the sheet's rows or cells. */
    const isRead = isWorksheet && !skipped && readDepth > 0 && stack.length === readDepth;
    if (isWorksheet && localName === "row") {
      cellColumn = 0;
      rowNumber = assertWorksheetIndex(attributes.get("r"), EXCEL_MAX_ROWS, "row", entryName);
      if (isRead) {
        rowIndex += 1;
        cellIndex = -1;
      }
    }
    if (isWorksheet && localName === "col") {
      for (const name of ["min", "max"]) {
        result.worksheetColumns = Math.max(
          result.worksheetColumns,
          assertWorksheetIndex(attributes.get(name), EXCEL_MAX_COLUMNS, "column", entryName),
        );
      }
    }
    if (isWorksheet && localName === "c") {
      // ExcelJS can skip the inner cell and read on in the outer one, which was no longer checked.
      if (cell) {
        throw securityError("Spreadsheet cells cannot be nested", "invalid-package", entryName);
      }
      result.worksheetCells += 1;
      if (result.worksheetCells > limits.worksheetCellsPerPart) {
        throw securityError(
          `Worksheet exceeds the ${limits.worksheetCellsPerPart} cell limit`,
          "limit-exceeded",
          entryName,
        );
      }
      // A cell without a reference follows the one before it.
      cellColumn = columnOfReference(attributes.get("r")) ?? cellColumn + 1;
      result.worksheetColumns = Math.max(
        result.worksheetColumns,
        Math.min(cellColumn, EXCEL_MAX_COLUMNS),
      );
      if (isRead) cellIndex += 1;
      cell = {
        key: isRead ? `${rowIndex}:${cellIndex}` : null,
        row: rowNumber,
        column: cellColumn,
        reference: attributes.get("r") ?? "",
        type: attributes.get("t") ?? "",
        hasFormula: false,
        frozen: false,
        result: null,
      };
    }
    if (cell && !skipped && localName === "v") cell.result ??= "";
    if (cell && !skipped && localName === "f") {
      // ExcelJS joins them into one formula, which was not checked.
      if (cell.hasFormula) {
        throw securityError(
          "Spreadsheet cell has more than one formula",
          "invalid-package",
          entryName,
        );
      }
      cell.hasFormula = true;
      if (attributes.get("t") === "array" || attributes.get("t") === "dataTable") {
        // Calculated as an ordinary formula it could give another result, so its value is held.
        cell.frozen = true;
        const range = resultRange(attributes.get("ref"), cell.reference, entryName);
        if (range) {
          const area = range.rowCount * range.colCount;
          result.worksheetArrayCells += area;
          assertCoveredCells(
            result.worksheetArrayCells,
            limits.worksheetCellsPerPart,
            "array formulas",
            entryName,
          );
          const last = range.row + range.rowCount;
          for (let column = range.col + 1; column <= range.col + range.colCount; column += 1) {
            arrayRows.set(column, Math.max(arrayRows.get(column) ?? 0, last));
          }
        }
      }
    }
    if (isWorksheet && tag.prefix === "") {
      if (localName === "mergeCell") {
        // ExcelJS creates a real cell for every merged address, so merged areas are charged
        // against the worksheet-cell budget before the package reaches it.
        result.worksheetMergeCells = chargeWorksheetRangeArea(
          attributes.get("ref"),
          result.worksheetMergeCells,
          limits.worksheetCellsPerPart,
          "merged ranges",
          entryName,
        );
        for (const reference of (attributes.get("ref") ?? "").split(/[:\s]+/u)) {
          result.worksheetColumns = Math.max(
            result.worksheetColumns,
            columnOfReference(reference) ?? 0,
          );
        }
      } else if (localName === "dataValidation") {
        result.worksheetValidationAddresses = chargeWorksheetRangeArea(
          attributes.get("sqref"),
          result.worksheetValidationAddresses,
          MAX_DATA_VALIDATION_ADDRESSES,
          "data validations",
          entryName,
        );
        if (rule) {
          throw securityError("Data validations cannot be nested", "invalid-package", entryName);
        }
        rule = {
          start: tagStart(),
          name: tag.name,
          type: attributes.get("type") ?? "",
          operands: [],
        };
      }
    }
    if (isSharedStrings && localName === "si") {
      result.sharedStrings += 1;
      if (result.sharedStrings > limits.sharedStrings) {
        throw securityError(
          `Shared strings exceed the ${limits.sharedStrings} item limit`,
          "limit-exceeded",
          entryName,
        );
      }
    }
    const isStyles = /^xl\/styles\.xml$/i.test(entryName);
    if (isStyles) {
      for (const value of attributes.values()) {
        if (value.length <= MAX_STYLE_ATTRIBUTE_CHARACTERS) continue;
        throw securityError("Spreadsheet style text is too long", "limit-exceeded", entryName);
      }
    }
    if (isStyles && STYLE_RECORD_ELEMENTS.has(localName)) {
      result.styleRecords += 1;
      if (localName === "xf") result.cellStyles += 1;
      if (result.cellStyles > limits.cellStyles || result.styleRecords > limits.styleRecords) {
        throw securityError(
          "Spreadsheet styles exceed their record limit",
          "limit-exceeded",
          entryName,
        );
      }
    }
    if (FORMULA_ELEMENTS.has(localName)) {
      result.formulas += 1;
      if (result.formulas > limits.formulasPerPart) {
        throw securityError(
          `OOXML part exceeds the ${limits.formulasPerPart} formula limit`,
          "limit-exceeded",
          entryName,
        );
      }
      activeFormula = { name: localName, text: "" };
    }
    if (
      /^docProps\/(?:core|app)\.xml$/i.test(entryName) &&
      new Set([
        "creator",
        "title",
        "subject",
        "description",
        "keywords",
        "category",
        "lastModifiedBy",
        "Company",
        "Manager",
      ]).has(localName)
    ) {
      activeMetadata = { name: localName, text: "" };
    }
    if (/\.rels$/i.test(entryName) && localName === "Relationship") {
      if (relationshipTags.length >= limits.relationshipsPerPart) {
        throw securityError(
          `OOXML part exceeds the ${limits.relationshipsPerPart} relationship limit`,
          "limit-exceeded",
          entryName,
        );
      }
      const id = attributes.get("Id");
      if (!id || relationshipIds.has(id)) {
        throw securityError(
          "OOXML relationship id is missing or duplicated",
          "invalid-package",
          entryName,
        );
      }
      relationshipIds.add(id);
      relationshipTags.push(attributes);
    }
    if (
      entryName === "[Content_Types].xml" &&
      (localName === "Default" || localName === "Override")
    ) {
      result.contentTypes.push(inspectContentTypeTag(localName, attributes, entryName));
    }
  });
  parser.on("closetag", (tag: SaxesTagNS) => {
    if (rule && activeFormula) rule.operands.push(tag.prefix === "" ? activeFormula.text : null);
    if (activeFormula && activeFormula.name === tag.local) {
      const formula = activeFormula.text.trim();
      const isCellFormula = cell !== null && tag.local === "f" && stack.at(-2) === "c";
      let supported = false;
      if (formula.length > 0) {
        const formulaBytes = boundedUtf8ByteLength(formula, 8_192);
        result.formulaBytes += formulaBytes;
        if (result.formulaBytes > limits.formulaBytesPerPart) {
          throw securityError(
            `OOXML part exceeds the ${limits.formulaBytesPerPart} formula-byte limit`,
            "limit-exceeded",
            entryName,
          );
        }
        const inert = activeFormula.name === "definedName" && PLAIN_RANGES.test(formula);
        supported = inert || isSupportedFormula(formula);
        if (!supported) {
          // Rules have no saved value to fall back to, so they are refused with the workbook.
          const isRule = tag.local.startsWith("formula") || (isWorksheet && !isCellFormula);
          if (isRule || isActiveFormula(formula)) assertSafeFormula(formula, entryName);
          if (isCellFormula) features.add(UNSUPPORTED_FORMULAS);
        }
      }
      if (cell && isCellFormula && !supported) cell.frozen = true;
      activeFormula = null;
    }
    if (rule && tag.name === rule.name) {
      if (!isReadableRule(rule.type, rule.operands)) {
        omit(rule);
        features.add(UNSUPPORTED_INPUT_RULES);
      }
      rule = null;
    }
    if (skipped && stack.length === skipped.depth) {
      omit(skipped);
      skipped = null;
    } else if (!skipped && readDepth > 0 && stack.length === readDepth) {
      const isRoot = tag.name === "sheetData";
      readDepth = isRoot ? 0 : readDepth - 1;
      readParent = isRoot ? "" : names.at(-2)!;
    }
    if (cell && tag.local === "c") {
      const { key, type, frozen } = cell;
      const inArray = !cell.hasFormula && cell.row <= (arrayRows.get(cell.column) ?? 0);
      if (key !== null) {
        if (frozen && type === "s" && cell.result) misreadValues.set(key, "shared");
        else if ((frozen || inArray) && type === "str" && cell.result === "") {
          misreadValues.set(key, "empty");
        } else if ((frozen || !cell.hasFormula) && type === "d" && cell.result) {
          misreadValues.set(key, parseIsoDate(cell.result) ?? { text: cell.result });
        }
      }
      cell = null;
    }
    if (activeMetadata && activeMetadata.name === tag.local) {
      const value = activeMetadata.text.trim();
      if (
        value.length > 0 &&
        !(
          ["creator", "lastModifiedBy"].includes(activeMetadata.name) &&
          (value === "Opengeni" || value === "OpenGeni")
        )
      ) {
        features.add("workbook-properties");
      }
      activeMetadata = null;
    }
    if (activeComment && tag.local === "comment") {
      result.comments.push(activeComment);
      activeComment = null;
    }
    stack.pop();
    names.pop();
  });
  parser.on("error", (error: Error) => {
    failed = securityError(`OOXML is malformed (${error.message})`, "unsafe-xml", entryName);
    throw failed;
  });
  try {
    parser.write(xml).close();
  } catch (error) {
    if (error instanceof SpreadsheetSecurityError) throw error;
    throw securityError(
      `OOXML is malformed (${error instanceof Error ? error.message : "parse failure"})`,
      "unsafe-xml",
      entryName,
    );
  }
  if (failed) throw failed;
  if (stack.length !== 0 || activeFormula || activeComment) {
    throw securityError("OOXML tags are structurally unbalanced", "unsafe-xml", entryName);
  }
  result.relationships = relationshipTags.map((attributes) =>
    inspectRelationshipTag(attributes, entryName, entryNames),
  );
  result.opaqueFeatures = [...features].sort();
  result.misreadValues = misreadValues;
  if (omitted.length > 0 || (hasCdata && (isWorksheet || isSharedStrings))) {
    result.readerXml = xmlForReader(xml, omitted);
  }
  return result;
}

function isSupportedFormula(formula: string): boolean {
  try {
    validateSupportedFormula(formula);
    return true;
  } catch {
    return false;
  }
}

/**
 * ExcelJS expands every data-validation `sqref` into one map entry per covered address. That
 * measured at about 140 MB and 0.9 s per full Excel column, far cheaper per address than real
 * cells, so validations get their own ceiling of four full columns per part and per package
 * instead of sharing the worksheet-cell budget. One whole-column dropdown still imports.
 */
export const MAX_DATA_VALIDATION_ADDRESSES = 4 * EXCEL_MAX_ROWS;

/** Bounds the columns of all sheets together: ExcelJS creates each one up to a sheet's last. */
export const MAX_WORKBOOK_COLUMNS = 128 * EXCEL_MAX_COLUMNS;

/** Reads a row or column number the way ExcelJS does, and refuses one no worksheet can have. */
function assertWorksheetIndex(
  value: string | undefined,
  maximum: number,
  label: string,
  entryName: string,
): number {
  const index = Number.parseInt(value ?? "0", 10);
  if (index > maximum) {
    throw securityError(
      `Worksheet ${label} number exceeds the maximum of ${maximum}`,
      "limit-exceeded",
      entryName,
    );
  }
  return index > 0 ? index : 0;
}

/**
 * The one-based column of a cell reference, or undefined without one. ExcelJS takes every capital
 * letter before the first digit and skips anything else, so this does too.
 */
function columnOfReference(reference: string | undefined): number | undefined {
  const letters = (reference ?? "").replace(/[0-9].*$/su, "").replace(/[^A-Z]/gu, "");
  if (!letters) return undefined;
  let column = 0;
  for (const letter of letters.slice(0, 4)) column = column * 26 + letter.charCodeAt(0) - 64;
  return Math.min(column, EXCEL_MAX_COLUMNS);
}

/**
 * Adds the area of a merge `ref` or a space-separated data-validation `sqref` to `charged` and
 * rejects the part once it covers more than `limit` addresses. Each parsed range covers at most
 * EXCEL_MAX_ROWS x EXCEL_MAX_COLUMNS (about 1.7e10) cells and the running total is checked after
 * every range, so the sum stays far below Number.MAX_SAFE_INTEGER. Malformed references are
 * rejected rather than skipped, because ExcelJS would otherwise interpret them on its own terms.
 */
function chargeWorksheetRangeArea(
  reference: string | undefined,
  charged: number,
  limit: number,
  label: string,
  entryName: string,
): number {
  const ranges = (reference ?? "").split(/[ \t\r\n]+/u).filter((range) => range.length > 0);
  if (ranges.length === 0) {
    throw securityError("Worksheet range reference is missing", "invalid-package", entryName);
  }
  let total = charged;
  for (const text of ranges) {
    const range = parseWorksheetRange(text, entryName);
    total += range.rowCount * range.colCount;
    assertCoveredCells(total, limit, label, entryName);
  }
  return total;
}

function assertCoveredCells(total: number, limit: number, label: string, entryName: string): void {
  if (total <= limit) return;
  throw securityError(
    `Worksheet ${label} exceed the ${limit} covered-address limit`,
    "limit-exceeded",
    entryName,
  );
}

function parseWorksheetRange(text: string, entryName: string): RangeAddress {
  try {
    return parseRangeAddress(text);
  } catch (error) {
    const failure = securityError(
      "Worksheet range reference is invalid",
      "invalid-package",
      entryName,
    );
    Object.defineProperty(failure, "cause", {
      value: error,
      enumerable: false,
    });
    throw failure;
  }
}

/** The cells an array formula or data table fills, which start at the cell that holds it. */
function resultRange(
  reference: string | undefined,
  cell: string,
  entryName: string,
): RangeAddress | undefined {
  if (!reference) return undefined;
  const range = parseWorksheetRange(reference, entryName);
  if (cell) {
    const start = parseWorksheetRange(cell, entryName);
    if (start.row !== range.row || start.col !== range.col) {
      throw securityError(
        "Array formula range does not start at its cell",
        "invalid-package",
        entryName,
      );
    }
  }
  return range;
}

const ACTIVE_ELEMENTS: ReadonlySet<string> = new Set([
  "oleObject",
  "oleObjects",
  "controls",
  "control",
  "activeX",
  "externalLink",
  "externalData",
  "connection",
  "connections",
  "queryTable",
  "webExtension",
  "macrosheet",
]);

function rejectActiveXmlElement(
  entryName: string,
  localName: string,
  attributes: ReadonlyMap<string, string>,
): void {
  if (ACTIVE_ELEMENTS.has(localName)) {
    throw securityError(
      "Active or externally connected OOXML is unsupported",
      "active-content",
      entryName,
    );
  }
  if (/\.vml$/i.test(entryName)) {
    if (["imagedata", "OLEObject"].includes(localName)) {
      throw securityError(
        "Active or linked VML content is unsupported",
        "active-content",
        entryName,
      );
    }
    for (const name of ["href", "src"]) {
      if (attributes.has(name)) {
        throw securityError(
          "Active or linked VML content is unsupported",
          "active-content",
          entryName,
        );
      }
    }
  }
}
