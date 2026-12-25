import { inflateBoundedZipEntry, verifyBoundedZipEntry } from "../bounded-zip";
import { boundedUtf8ByteLength, inspectRasterImage } from "../raster-image";
import type {
  SpreadsheetOpaqueContent,
  SpreadsheetOpaqueRelationship,
  SpreadsheetXlsxImportLimits,
} from "../spreadsheet-xlsx-api";
import { mediaTypeForExtension, resolveContentTypes } from "./content-types";
import { MAX_DATA_VALIDATION_ADDRESSES, MAX_WORKBOOK_COLUMNS, inspectXml } from "./inspect-xml";
import {
  compareOpaqueContentTypes,
  compareOpaqueRelationships,
  compareStrings,
  opaqueFeatureForPart,
  partDisposition,
} from "./loss-preservation";
import {
  decodeXml,
  inertBinaryContentType,
  isInspectableXml,
  isMediaPart,
  rejectActiveEntry,
  relationshipPartForSource,
  securityError,
  xlsxZipFailure,
  zipEntries,
} from "./package-parts";
import type { ImportedLegacyComment } from "./workbook";
import type {
  ContentTypeDeclaration,
  InspectedRelationship,
  LegacyCommentRecord,
  MisreadValues,
  WorkbookSheetBinding,
} from "./xml-inspection";

const DRAWING_PART = /^xl\/drawings\/[^/]+\.xml$/i;
const DRAWN_SHAPE = /<(?:[\w.-]+:)?(?:sp|grpSp|cxnSp)[\s/>]/;

export async function preflightXlsx(
  bytes: Uint8Array,
  limits: SpreadsheetXlsxImportLimits,
): Promise<{
  opaqueContent: SpreadsheetOpaqueContent;
  comments: readonly ImportedLegacyComment[];
  relationships: readonly InspectedRelationship[];
  /** Whether a sheet draws shapes, text boxes or connectors. */
  shapes: boolean;
  /** Whether the workbook names ranges, and whether it sets what to print. */
  namedRanges: boolean;
  printNames: boolean;
  /** Cell values ExcelJS misreads, by worksheet part. */
  misreadValues: ReadonlyMap<string, MisreadValues>;
  /** The parts ExcelJS has to be given in another form. */
  readerXml: ReadonlyMap<string, string>;
}> {
  if (bytes.byteLength > limits.compressedBytes) {
    throw securityError(
      `XLSX exceeds the ${limits.compressedBytes} byte compressed-size limit`,
      "limit-exceeded",
    );
  }
  const entries = zipEntries(bytes, limits);
  const entryNames = new Map(entries.map((entry) => [entry.name.toLowerCase(), entry.name]));
  for (const required of [
    "[content_types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
    "xl/_rels/workbook.xml.rels",
  ]) {
    if (!entryNames.has(required)) {
      throw securityError("Required XLSX package part is missing", "invalid-package", required);
    }
  }
  let expandedBytes = 0;
  let inspectedXmlBytes = 0;
  let xmlAttributes = 0;
  let xmlElements = 0;
  let xmlTextCharacters = 0;
  let worksheetCells = 0;
  let worksheetMergeCells = 0;
  let worksheetValidationAddresses = 0;
  let worksheetArrayCells = 0;
  let worksheetColumns = 0;
  let formulas = 0;
  let formulaBytes = 0;
  let sharedStrings = 0;
  let cellStyles = 0;
  let styleRecords = 0;
  let comments = 0;
  let relationships = 0;
  let mediaEntries = 0;
  let mediaBytes = 0;
  let imagePixels = 0;
  const allRelationships: InspectedRelationship[] = [];
  const contentTypeDeclarations: ContentTypeDeclaration[] = [];
  const workbookSheets: WorkbookSheetBinding[] = [];
  const legacyCommentParts: Array<{
    partName: string;
    comments: LegacyCommentRecord[];
  }> = [];
  const opaqueParts = new Set<string>();
  const opaqueFeatures = new Set<string>();
  const mediaTypes = new Map<string, string>();
  let shapes = false;
  let namedRanges = false;
  let printNames = false;
  const misreadValues = new Map<string, MisreadValues>();
  const readerXml = new Map<string, string>();
  for (const entry of entries) {
    if (entry.directory) {
      await verifyBoundedZipEntry(bytes, entry, 0, xlsxZipFailure);
      continue;
    }
    expandedBytes += entry.expandedSize;
    if (expandedBytes > limits.expandedBytes) {
      throw securityError(
        `XLSX expands beyond the ${limits.expandedBytes} byte package limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (entry.expandedSize > limits.entryBytes) {
      throw securityError(
        `XLSX entry exceeds the ${limits.entryBytes} byte entry limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (
      entry.expandedSize > 1_048_576 &&
      entry.expandedSize / Math.max(1, entry.compressedSize) > limits.compressionRatio
    ) {
      throw securityError(
        `XLSX entry exceeds the ${limits.compressionRatio}:1 compression-ratio limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    rejectActiveEntry(entry.name);
    if (isMediaPart(entry.name)) {
      mediaEntries += 1;
      mediaBytes += entry.expandedSize;
      if (
        mediaEntries > limits.mediaEntries ||
        entry.expandedSize > limits.mediaEntryBytes ||
        mediaBytes > limits.mediaBytes
      ) {
        throw securityError(
          "Spreadsheet media exceeds its bounded import limits",
          "limit-exceeded",
          entry.name,
        );
      }
      const media = await inflateBoundedZipEntry(
        bytes,
        entry,
        limits.mediaEntryBytes,
        xlsxZipFailure,
      );
      let metadata: ReturnType<typeof inspectRasterImage>;
      try {
        metadata = inspectRasterImage(media);
      } catch (error) {
        const failure = securityError(
          `Spreadsheet media is not a structurally valid bounded raster image (${error instanceof Error ? error.message : "invalid image"})`,
          "active-content",
          entry.name,
        );
        Object.defineProperty(failure, "cause", {
          value: error,
          enumerable: false,
        });
        throw failure;
      }
      const expectedType = mediaTypeForExtension(entry.name);
      if (metadata.contentType !== expectedType) {
        throw securityError(
          "Spreadsheet media MIME does not match its file signature",
          "active-content",
          entry.name,
        );
      }
      imagePixels += metadata.width * metadata.height;
      if (imagePixels > limits.imagePixels) {
        throw securityError(
          "Spreadsheet images exceed their decoded-pixel limit",
          "limit-exceeded",
          entry.name,
        );
      }
      mediaTypes.set(entry.name.toLowerCase(), metadata.contentType);
      continue;
    }
    if (!isInspectableXml(entry.name)) {
      await verifyBoundedZipEntry(bytes, entry, limits.entryBytes, xlsxZipFailure);
      if (inertBinaryContentType(entry.name)) {
        opaqueParts.add(entry.name);
        opaqueFeatures.add(opaqueFeatureForPart(entry.name));
        continue;
      }
      throw securityError(
        "XLSX part is neither modeled nor in the bounded inert OOXML allowlist",
        "active-content",
        entry.name,
      );
    }
    const disposition = partDisposition(entry.name);
    inspectedXmlBytes += entry.expandedSize;
    if (inspectedXmlBytes > limits.inspectedXmlBytes) {
      throw securityError(
        `Inspectable OOXML exceeds the ${limits.inspectedXmlBytes} byte inspection limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    const xmlBytes = await inflateBoundedZipEntry(bytes, entry, limits.entryBytes, xlsxZipFailure);
    const xml = decodeXml(xmlBytes, entry.name);
    shapes ||= DRAWING_PART.test(entry.name) && DRAWN_SHAPE.test(xml);
    const counts = inspectXml(xml, entry.name, limits, entryNames);
    namedRanges ||= counts.namedRanges;
    printNames ||= counts.printNames;
    if (counts.misreadValues.size > 0) misreadValues.set(entry.name, counts.misreadValues);
    if (counts.readerXml !== undefined) {
      // Escaping can make the text longer, and it is read under the same limits.
      const readerBytes = boundedUtf8ByteLength(counts.readerXml, limits.entryBytes);
      inspectedXmlBytes += Math.max(0, readerBytes - entry.expandedSize);
      if (readerBytes > limits.entryBytes || inspectedXmlBytes > limits.inspectedXmlBytes) {
        throw securityError(
          "Spreadsheet text exceeds its byte limit once it is escaped",
          "limit-exceeded",
          entry.name,
        );
      }
      readerXml.set(entry.name, counts.readerXml);
    }
    xmlAttributes += counts.attributes;
    xmlElements += counts.elements;
    xmlTextCharacters += counts.textCharacters;
    worksheetCells += counts.worksheetCells;
    worksheetMergeCells += counts.worksheetMergeCells;
    worksheetValidationAddresses += counts.worksheetValidationAddresses;
    worksheetArrayCells += counts.worksheetArrayCells;
    worksheetColumns += counts.worksheetColumns;
    formulas += counts.formulas;
    formulaBytes += counts.formulaBytes;
    sharedStrings += counts.sharedStrings;
    cellStyles += counts.cellStyles;
    styleRecords += counts.styleRecords;
    comments += counts.comments.length;
    relationships += counts.relationships.length;
    allRelationships.push(...counts.relationships);
    contentTypeDeclarations.push(...counts.contentTypes);
    workbookSheets.push(...counts.workbookSheets);
    if (counts.comments.length > 0) {
      legacyCommentParts.push({
        partName: entry.name,
        comments: counts.comments,
      });
    }
    for (const feature of counts.opaqueFeatures) {
      opaqueFeatures.add(feature);
      opaqueParts.add(entry.name);
    }
    if (xmlAttributes > limits.xmlAttributes) {
      throw securityError(
        `OOXML package exceeds the ${limits.xmlAttributes} attribute limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (relationships > limits.relationships) {
      throw securityError(
        `OOXML package exceeds the ${limits.relationships} relationship limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (xmlElements > limits.xmlElements) {
      throw securityError(
        `OOXML package exceeds the ${limits.xmlElements} element limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (xmlTextCharacters > limits.xmlTextCharacters) {
      throw securityError(
        `OOXML package exceeds the ${limits.xmlTextCharacters} text-character limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (worksheetCells > limits.worksheetCells) {
      throw securityError(
        `OOXML package exceeds the ${limits.worksheetCells} worksheet-cell limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (worksheetMergeCells > limits.worksheetCells) {
      throw securityError(
        `OOXML package merged ranges exceed the ${limits.worksheetCells} worksheet-cell limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (worksheetArrayCells > limits.worksheetCells) {
      throw securityError(
        `OOXML package array formulas exceed the ${limits.worksheetCells} worksheet-cell limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (worksheetValidationAddresses > MAX_DATA_VALIDATION_ADDRESSES) {
      throw securityError(
        `OOXML package data validations exceed the ${MAX_DATA_VALIDATION_ADDRESSES} covered-address limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (sharedStrings > limits.sharedStrings) {
      throw securityError(
        `OOXML package exceeds the ${limits.sharedStrings} shared-string limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (worksheetColumns > MAX_WORKBOOK_COLUMNS) {
      throw securityError(
        `OOXML package worksheets exceed the ${MAX_WORKBOOK_COLUMNS} total column limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (cellStyles > limits.cellStyles) {
      throw securityError(
        `OOXML package exceeds the ${limits.cellStyles} cell-style limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (
      formulas > limits.formulas ||
      formulaBytes > limits.formulaBytes ||
      styleRecords > limits.styleRecords
    ) {
      throw securityError(
        "OOXML package exceeds formula or style aggregate limits",
        "limit-exceeded",
        entry.name,
      );
    }
    if (comments > limits.comments) {
      throw securityError(
        `OOXML package exceeds the ${limits.comments} comment limit`,
        "limit-exceeded",
        entry.name,
      );
    }
    if (disposition === "reject") {
      throw securityError(
        "XLSX XML part is neither modeled nor in the bounded inert allowlist",
        "active-content",
        entry.name,
      );
    }
    if (disposition === "opaque") {
      opaqueParts.add(entry.name);
      opaqueFeatures.add(opaqueFeatureForPart(entry.name));
    }
  }
  const opaqueRelationships: SpreadsheetOpaqueRelationship[] = [];
  for (const relationship of allRelationships) {
    if (
      relationship.opaque ||
      opaqueParts.has(relationship.sourcePart) ||
      opaqueParts.has(relationship.targetPart)
    ) {
      const { opaque: _opaque, id: _id, kind: _kind, ...metadata } = relationship;
      opaqueRelationships.push(metadata);
      opaqueParts.add(relationshipPartForSource(relationship.sourcePart));
    }
  }
  const contentTypes = resolveContentTypes(
    entries,
    contentTypeDeclarations,
    mediaTypes,
    opaqueParts,
  );
  const importedComments = resolveLegacyComments(
    workbookSheets,
    allRelationships,
    legacyCommentParts,
  );
  return {
    opaqueContent: {
      parts: [...opaqueParts].sort(compareStrings),
      relationships: opaqueRelationships.sort(compareOpaqueRelationships),
      contentTypes: contentTypes
        .filter((contentType) => opaqueParts.has(contentType.partName))
        .sort(compareOpaqueContentTypes),
      features: [...opaqueFeatures].sort(compareStrings),
    },
    comments: importedComments,
    relationships: allRelationships,
    shapes,
    namedRanges,
    printNames,
    misreadValues,
    readerXml,
  };
}

function resolveLegacyComments(
  workbookSheets: readonly WorkbookSheetBinding[],
  relationships: readonly InspectedRelationship[],
  parts: readonly {
    partName: string;
    comments: readonly LegacyCommentRecord[];
  }[],
): ImportedLegacyComment[] {
  const worksheetPartsByRelationship = new Map(
    relationships
      .filter(
        (relationship) =>
          relationship.sourcePart.toLowerCase() === "xl/workbook.xml" &&
          relationship.kind === "worksheet",
      )
      .map((relationship) => [relationship.id, relationship.targetPart]),
  );
  const sheetNamesByPart = new Map<string, string>();
  for (const sheet of workbookSheets) {
    const partName = worksheetPartsByRelationship.get(sheet.relationshipId);
    if (!partName || sheetNamesByPart.has(partName.toLowerCase())) {
      throw securityError(
        "Workbook sheet relationship is missing or duplicated",
        "invalid-package",
        "xl/workbook.xml",
      );
    }
    sheetNamesByPart.set(partName.toLowerCase(), sheet.name);
  }

  const sheetPartsByCommentPart = new Map<string, string>();
  for (const relationship of relationships) {
    if (relationship.kind !== "comments") continue;
    const target = relationship.targetPart.toLowerCase();
    if (sheetPartsByCommentPart.has(target)) {
      throw securityError(
        "Spreadsheet comment part is linked from multiple worksheets",
        "invalid-package",
        relationship.targetPart,
      );
    }
    sheetPartsByCommentPart.set(target, relationship.sourcePart);
  }

  const result: ImportedLegacyComment[] = [];
  const cells = new Set<string>();
  for (const part of parts) {
    const sheetPart = sheetPartsByCommentPart.get(part.partName.toLowerCase());
    if (!sheetPart) continue;
    const sheetName = sheetNamesByPart.get(sheetPart.toLowerCase());
    if (!sheetName) {
      throw securityError(
        "Spreadsheet comment relationship does not target a workbook sheet",
        "invalid-package",
        part.partName,
      );
    }
    for (const comment of part.comments) {
      const key = `${sheetName}\u0000${comment.cell}`;
      if (cells.has(key)) {
        throw securityError(
          "Spreadsheet has duplicate comments for one cell",
          "invalid-package",
          part.partName,
        );
      }
      cells.add(key);
      result.push({ sheetName, cell: comment.cell, text: comment.text });
    }
  }
  return result;
}
