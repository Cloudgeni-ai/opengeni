import {
  type SpreadsheetOpaqueContent,
  type SpreadsheetOpaqueContentType,
  type SpreadsheetOpaqueRelationship,
  XLSX_MEDIA_TYPE,
} from "../spreadsheet-xlsx-api";
import { DEFAULT_XLSX_IMPORT_LIMITS } from "./options";
import { isCanonicalPartName } from "./package-parts";
import { assertPlainDataRecord, denseDataArray } from "./plain-data";

export function normalizeLossPreservationEnvelope(input: unknown): {
  sourceBytes: Uint8Array;
  sourceDigest: string;
  opaqueContent: SpreadsheetOpaqueContent;
  modelDigest: string;
} {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype
  ) {
    throw new TypeError("Spreadsheet loss-preservation envelope must be a plain object");
  }
  const record = input as Record<string, unknown>;
  const required = new Set([
    "version",
    "mediaType",
    "sourceBytes",
    "sourceDigest",
    "opaqueContent",
    "modelDigest",
  ]);
  const allowed = required;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new TypeError("Spreadsheet loss-preservation envelope contains an unknown property");
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`Spreadsheet loss-preservation envelope ${key} must be plain data`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      throw new TypeError(`Spreadsheet loss-preservation envelope ${key} is required`);
    }
  }
  if (record.version !== 1 || record.mediaType !== XLSX_MEDIA_TYPE) {
    throw new TypeError("Unsupported spreadsheet loss-preservation envelope");
  }
  const source = record.sourceBytes;
  if (
    !(source instanceof Uint8Array) ||
    Object.getPrototypeOf(source) !== Uint8Array.prototype ||
    source.byteLength > DEFAULT_XLSX_IMPORT_LIMITS.compressedBytes
  ) {
    throw new TypeError("Spreadsheet loss-preservation sourceBytes must be a bounded Uint8Array");
  }
  if (typeof record.sourceDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.sourceDigest)) {
    throw new TypeError("Spreadsheet loss-preservation sourceDigest must be canonical SHA-256");
  }
  const opaqueContent = normalizeOpaqueContent(record.opaqueContent);
  if (typeof record.modelDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.modelDigest)) {
    throw new TypeError("Spreadsheet loss-preservation modelDigest must be canonical SHA-256");
  }
  return {
    sourceBytes: Uint8Array.prototype.slice.call(source) as Uint8Array,
    sourceDigest: record.sourceDigest,
    opaqueContent,
    modelDigest: record.modelDigest,
  };
}

function normalizeOpaqueContent(input: unknown): SpreadsheetOpaqueContent {
  assertPlainDataRecord(
    input,
    new Set(["parts", "relationships", "contentTypes", "features"]),
    "Spreadsheet opaque-content metadata",
  );
  const parts = denseDataArray(
    input.parts,
    DEFAULT_XLSX_IMPORT_LIMITS.entries,
    "Spreadsheet opaque part list",
  ).map((part) => {
    if (typeof part !== "string" || !isCanonicalPartName(part)) {
      throw new TypeError("Spreadsheet opaque part name is invalid");
    }
    return part;
  });
  const relationships = denseDataArray(
    input.relationships,
    DEFAULT_XLSX_IMPORT_LIMITS.relationships,
    "Spreadsheet opaque relationship list",
  ).map((relationship) => {
    assertPlainDataRecord(
      relationship,
      new Set(["sourcePart", "type", "targetPart"]),
      "Spreadsheet opaque relationship",
    );
    const { sourcePart, type, targetPart } = relationship;
    if (
      typeof sourcePart !== "string" ||
      (sourcePart !== "" && !isCanonicalPartName(sourcePart)) ||
      typeof type !== "string" ||
      type.length === 0 ||
      type.length > 2_048 ||
      !/^[\x21-\x7e]+$/.test(type) ||
      typeof targetPart !== "string" ||
      !isCanonicalPartName(targetPart)
    ) {
      throw new TypeError("Spreadsheet opaque relationship metadata is invalid");
    }
    return { sourcePart, type, targetPart };
  });
  const contentTypes = denseDataArray(
    input.contentTypes,
    DEFAULT_XLSX_IMPORT_LIMITS.entries,
    "Spreadsheet opaque content-type list",
  ).map((contentType) => {
    assertPlainDataRecord(
      contentType,
      new Set(["partName", "contentType"]),
      "Spreadsheet opaque content type",
    );
    if (
      typeof contentType.partName !== "string" ||
      !isCanonicalPartName(contentType.partName) ||
      typeof contentType.contentType !== "string" ||
      contentType.contentType.length === 0 ||
      contentType.contentType.length > 2_048 ||
      !/^[\x21-\x7e]+$/.test(contentType.contentType)
    ) {
      throw new TypeError("Spreadsheet opaque content-type metadata is invalid");
    }
    return {
      partName: contentType.partName,
      contentType: contentType.contentType,
    };
  });
  const features = denseDataArray(input.features, 4_096, "Spreadsheet opaque feature list").map(
    (feature) => {
      if (typeof feature !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(feature)) {
        throw new TypeError("Spreadsheet opaque feature name is invalid");
      }
      return feature;
    },
  );
  return {
    parts: canonicalUnique(parts, compareStrings, "Spreadsheet opaque part list"),
    relationships: canonicalUnique(
      relationships,
      compareOpaqueRelationships,
      "Spreadsheet opaque relationship list",
    ),
    contentTypes: canonicalUnique(
      contentTypes,
      compareOpaqueContentTypes,
      "Spreadsheet opaque content-type list",
    ),
    features: canonicalUnique(features, compareStrings, "Spreadsheet opaque feature list"),
  };
}

function canonicalUnique<T>(
  values: readonly T[],
  compare: (left: T, right: T) => number,
  label: string,
): T[] {
  const sorted = [...values].sort(compare);
  for (let index = 1; index < sorted.length; index += 1) {
    if (compare(sorted[index - 1]!, sorted[index]!) === 0) {
      throw new TypeError(`${label} contains duplicate metadata`);
    }
  }
  return sorted;
}

export function sameOpaqueContent(
  left: SpreadsheetOpaqueContent,
  right: SpreadsheetOpaqueContent,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function partDisposition(name: string): "modeled" | "opaque" | "reject" {
  if (
    name === "[Content_Types].xml" ||
    name === "_rels/.rels" ||
    name === "xl/workbook.xml" ||
    name === "xl/_rels/workbook.xml.rels" ||
    /^xl\/worksheets\/[^/]+\.xml$/i.test(name) ||
    /^xl\/worksheets\/_rels\/[^/]+\.xml\.rels$/i.test(name) ||
    /^xl\/(?:styles|sharedStrings|calcChain)\.xml$/i.test(name) ||
    /^xl\/tables\/[^/]+\.xml$/i.test(name) ||
    /^xl\/drawings\/[^/]+\.xml$/i.test(name) ||
    /^xl\/drawings\/_rels\/[^/]+\.xml\.rels$/i.test(name) ||
    /^xl\/comments(?:\/[^/]+|[^/]*)\.xml$/i.test(name) ||
    /^xl\/drawings\/[^/]+\.vml$/i.test(name)
  ) {
    return "modeled";
  }
  if (
    /^docProps\/custom\.xml$/i.test(name) ||
    /^xl\/metadata\.xml$/i.test(name) ||
    /^xl\/charts\/[^/]+\.xml$/i.test(name) ||
    /^xl\/charts\/_rels\/[^/]+\.xml\.rels$/i.test(name) ||
    /^customXml\/item(?:Props)?\d+\.xml$/i.test(name) ||
    /^customXml\/_rels\/item\d+\.xml\.rels$/i.test(name)
  ) {
    return "opaque";
  }
  if (/^docProps\/(?:core|app)\.xml$/i.test(name) || /^xl\/theme\/[^/]+\.xml$/i.test(name)) {
    return "modeled";
  }
  return "reject";
}

export function opaqueFeatureForPart(name: string): string {
  if (/^docProps\//i.test(name)) return "workbook-properties";
  if (/^xl\/theme\//i.test(name)) return "workbook-theme";
  if (/^xl\/charts\//i.test(name)) return "editable-charts";
  if (/^customXml\//i.test(name)) return "custom-xml";
  if (/^xl\/printerSettings\//i.test(name)) return "printer-settings";
  if (/^xl\/metadata\.xml$/i.test(name)) return "cell-metadata";
  return "opaque-ooxml";
}

export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareOpaqueRelationships(
  left: SpreadsheetOpaqueRelationship,
  right: SpreadsheetOpaqueRelationship,
): number {
  return (
    compareStrings(left.sourcePart, right.sourcePart) ||
    compareStrings(left.type, right.type) ||
    compareStrings(left.targetPart, right.targetPart)
  );
}

export function compareOpaqueContentTypes(
  left: SpreadsheetOpaqueContentType,
  right: SpreadsheetOpaqueContentType,
): number {
  return (
    compareStrings(left.partName, right.partName) ||
    compareStrings(left.contentType, right.contentType)
  );
}
