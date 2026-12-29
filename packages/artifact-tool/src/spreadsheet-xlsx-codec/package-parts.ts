import { type BoundedZipEntry, type BoundedZipFailure, parseBoundedZip } from "../bounded-zip";
import type { FileBlob } from "../file-blob";
import { validateSupportedFormula } from "../spreadsheet-formula";
import {
  SpreadsheetSecurityError,
  type SpreadsheetXlsxImportLimits,
} from "../spreadsheet-xlsx-api";

export async function toBytes(
  input: FileBlob | Blob | ArrayBuffer | Uint8Array,
  maxBytes: number,
): Promise<Uint8Array> {
  if (input instanceof Uint8Array) {
    if (input.byteLength > maxBytes) {
      throw securityError("XLSX exceeds the compressed-size limit", "limit-exceeded");
    }
    return Uint8Array.prototype.slice.call(input) as Uint8Array;
  }
  if (input instanceof ArrayBuffer) {
    if (input.byteLength > maxBytes) {
      throw securityError("XLSX exceeds the compressed-size limit", "limit-exceeded");
    }
    return new Uint8Array(input.slice(0));
  }
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    const size = Object.getOwnPropertyDescriptor(Blob.prototype, "size")?.get?.call(input);
    if (typeof size !== "number" || size > maxBytes) {
      throw securityError("XLSX exceeds the compressed-size limit", "limit-exceeded");
    }
    return new Uint8Array(await Blob.prototype.arrayBuffer.call(input));
  }
  throw new TypeError("XLSX input must be a Blob, ArrayBuffer, or Uint8Array");
}

export type ZipEntry = BoundedZipEntry;

export function isMediaPart(name: string): boolean {
  return /^xl\/media\/[^/]+\.(?:png|jpe?g|gif)$/i.test(name);
}

const THUMBNAIL_PART = /^docProps\/thumbnail\.(png|jpe?g)$/i;
const PRINTER_SETTINGS_PART = /^xl\/printerSettings\/[^/]+\.bin$/i;

/** Parts without document content. They are never decoded and must declare exactly this type. */
export function inertBinaryContentType(name: string): string | null {
  if (PRINTER_SETTINGS_PART.test(name)) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings";
  }
  const extension = THUMBNAIL_PART.exec(name)?.[1]?.toLowerCase();
  if (!extension) return null;
  return extension === "png" ? "image/png" : "image/jpeg";
}

export function isCanonicalPartName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 2_048 &&
    !name.startsWith("/") &&
    !name.endsWith("/") &&
    !name.includes("\\") &&
    !name.includes("%") &&
    !/[\u0000-\u001f\u007f]/.test(name) &&
    name.normalize("NFC") === name &&
    name.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
  );
}

export function relationshipPartForSource(sourcePart: string): string {
  if (sourcePart === "") return "_rels/.rels";
  const slash = sourcePart.lastIndexOf("/");
  const directory = slash < 0 ? "" : sourcePart.slice(0, slash + 1);
  const file = sourcePart.slice(slash + 1);
  return `${directory}_rels/${file}.rels`;
}

export function zipEntries(bytes: Uint8Array, limits: SpreadsheetXlsxImportLimits): ZipEntry[] {
  return parseBoundedZip(
    bytes,
    {
      entries: limits.entries,
      compressedEntryBytes: limits.compressedBytes,
      expandedEntryBytes: limits.entryBytes,
      expandedBytes: limits.expandedBytes,
      compressionRatio: limits.compressionRatio,
      compressionRatioThreshold: 1_048_576,
    },
    xlsxZipFailure,
  );
}

export function rejectActiveEntry(name: string): void {
  if (
    /(?:^|\/)(?:vbaProject|vbaData)\.bin$/i.test(name) ||
    /(?:^|\/)(?:activeX|embeddings|externalLinks|queryTables|ctrlProps|webextensions)(?:\/|$)/i.test(
      name,
    ) ||
    /^xl\/connections\.xml$/i.test(name) ||
    /\.(?:exe|dll|com|msi|js|vbs|vbe|bat|cmd|ps1|sh|scr|jar)$/i.test(name)
  ) {
    throw securityError(
      "Active or externally connected OOXML content is unsupported",
      "active-content",
      name,
    );
  }
}

export function isInspectableXml(name: string): boolean {
  return /(?:\.xml|\.rels|\.vml)$/i.test(name) || /^\[Content_Types\]\.xml$/i.test(name);
}

export function decodeXml(bytes: Uint8Array, entryName: string): string {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe)
      return new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff)
      return new TextDecoder("utf-16be", { fatal: true }).decode(bytes);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw securityError("OOXML text is not valid UTF-8/UTF-16", "unsafe-xml", entryName);
  }
}

export function securityError(
  message: string,
  code: SpreadsheetSecurityError["code"],
  entryName?: string,
): SpreadsheetSecurityError {
  return entryName
    ? new SpreadsheetSecurityError(`${message}: ${entryName}`, code, entryName)
    : new SpreadsheetSecurityError(message, code);
}

export function xlsxZipFailure(
  kind: Parameters<BoundedZipFailure>[0],
  message: string,
  entryName?: string,
): never {
  throw securityError(
    message,
    kind === "limit"
      ? "limit-exceeded"
      : kind === "encrypted"
        ? "encrypted-content"
        : "invalid-package",
    entryName,
  );
}

export function assertSafeFormula(formula: string, location: string): void {
  try {
    validateSupportedFormula(formula);
  } catch (error) {
    const failure = securityError(
      `Unsupported or potentially active spreadsheet formula at ${location}`,
      "active-content",
    );
    Object.defineProperty(failure, "cause", {
      value: error,
      enumerable: false,
    });
    throw failure;
  }
}
