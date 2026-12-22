import type { DocumentDocxExportOptions, DocumentDocxImportOptions } from "../document-docx-api";
import { DocxImportError } from "../document-docx-import";
import type { FileBlob } from "../file-blob";

export const MAX_DOCX_SOURCE_BYTES = 32 * 1024 * 1024;

export function validateImportOptions(options: DocumentDocxImportOptions): void {
  assertPlainDataRecord(options, new Set(["unsupportedContent", "limits"]), "DOCX import options");
  if (
    options.unsupportedContent !== undefined &&
    options.unsupportedContent !== "preserve" &&
    options.unsupportedContent !== "error"
  )
    throw new TypeError("DOCX unsupportedContent import policy is invalid");
  if (options.limits !== undefined) {
    assertPlainDataRecord(options.limits, undefined, "DOCX import limits");
  }
}

export function validateExportOptions(options: DocumentDocxExportOptions): void {
  assertPlainDataRecord(
    options,
    new Set(["fileName", "unsupportedContent"]),
    "DOCX export options",
  );
  if (
    options.unsupportedContent !== undefined &&
    options.unsupportedContent !== "error" &&
    options.unsupportedContent !== "discard"
  )
    throw new TypeError("DOCX unsupportedContent export policy is invalid");
  if (
    options.fileName !== undefined &&
    (typeof options.fileName !== "string" ||
      options.fileName.length === 0 ||
      options.fileName.length > 255)
  )
    throw new TypeError("DOCX export fileName must contain 1 through 255 characters");
}

export function validateAttachOptions(options: Pick<DocumentDocxImportOptions, "limits">): void {
  assertPlainDataRecord(options, new Set(["limits"]), "DOCX envelope attach options");
  if (options.limits !== undefined) {
    assertPlainDataRecord(options.limits, undefined, "DOCX import limits");
  }
}

export function assertPlainDataRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string> | undefined,
  label: string,
): asserts value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    throw new TypeError(`${label} must be a plain data object`);
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(`${label} must not contain symbol properties`);
  }
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!("value" in descriptor) || !descriptor.enumerable) {
      throw new TypeError(`${label} must contain only enumerable data properties`);
    }
    if (allowedKeys && !allowedKeys.has(key))
      throw new TypeError(`${label} contains unknown property ${key}`);
  }
}

export async function ownedDocxBytes(input: FileBlob | Blob | ArrayBuffer): Promise<Uint8Array> {
  if (input instanceof ArrayBuffer) {
    if (input.byteLength > MAX_DOCX_SOURCE_BYTES) {
      throw new DocxImportError("limit_exceeded", "Compressed DOCX exceeds maxCompressedBytes");
    }
    return new Uint8Array(input.slice(0));
  }
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    const size = Object.getOwnPropertyDescriptor(Blob.prototype, "size")?.get?.call(input);
    if (typeof size !== "number" || size > MAX_DOCX_SOURCE_BYTES) {
      throw new DocxImportError("limit_exceeded", "Compressed DOCX exceeds maxCompressedBytes");
    }
    return new Uint8Array(await Blob.prototype.arrayBuffer.call(input));
  }
  throw new DocxImportError("invalid_input", "DOCX input must be a Blob or ArrayBuffer");
}
