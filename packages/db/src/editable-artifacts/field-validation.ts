import { EDITABLE_ARTIFACT_NATIVE_RECEIPT_MAX_BYTES } from "@opengeni/contracts/editable-artifact-serialized-commit";
import {
  EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION,
  type EditableArtifactImportFormulaValues,
  parseEditableArtifactImportFormulaValues,
} from "@opengeni/contracts/editable-artifacts";
import { createHash } from "node:crypto";
import { corrupt } from "./errors";
import type { CommittedTransactionRow } from "./rows";
import type {
  PersistedEditableArtifact,
  PersistedEditableArtifactOutboxDeadLetterErrorCode,
  PersistedEditableArtifactOutboxRetryErrorCode,
} from "./types";

export const EDITABLE_ARTIFACT_INTENT_MAX_BYTES = 5 * 1024 * 1024;

export const EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_BYTES = 64 * 1024 * 1024;

const EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES = 64 * 1024 * 1024;

export function validateStableId(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{32}$/.test(value) || /^0+$/.test(value)) {
    throw new TypeError(`${label} must be fixed-width lowercase nonzero hexadecimal text`);
  }
  return value;
}

export function validateUuid(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
  ) {
    throw new TypeError(`${label} must be a canonical UUID`);
  }
  return value;
}

export function validateOriginOperation(value: unknown): "create" | "import" {
  if (value !== "create" && value !== "import") {
    throw new TypeError("Editable artifact origin operation is invalid");
  }
  return value;
}

export function validateOriginalImport(
  input: Readonly<{
    fileId: string;
    blobRefId: string;
    blobReference: string;
    byteSize: number;
    contentHash: string;
    mimeType: string;
    leftOut?: readonly string[];
    formulaValues?: EditableArtifactImportFormulaValues;
  }>,
  modality: PersistedEditableArtifact["modality"],
): Readonly<{
  fileId: string;
  blobRefId: string;
  blobReference: string;
  byteSize: number;
  contentHash: string;
  mimeType: string;
  leftOut?: readonly string[];
  formulaValues?: EditableArtifactImportFormulaValues;
}> {
  if (
    typeof input.fileId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.fileId)
  ) {
    throw new TypeError("Original import file id must be a canonical UUID");
  }
  const expectedMimeType =
    modality === "spreadsheet"
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : modality === "document"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (input.mimeType !== expectedMimeType) {
    throw new TypeError("Original import MIME type does not match artifact modality");
  }
  return Object.freeze({
    fileId: input.fileId,
    blobRefId: validateStableId(input.blobRefId, "original import blob id"),
    blobReference: validateBoundedText(input.blobReference, "original import blob reference", 1024),
    byteSize: validateInteger(
      input.byteSize,
      "original import byte size",
      1,
      EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES,
    ),
    contentHash: validateHash(input.contentHash, "original import content hash"),
    mimeType: expectedMimeType,
    ...(input.leftOut?.length ? { leftOut: validateImportLeftOut(input.leftOut) } : {}),
    ...(input.formulaValues ? { formulaValues: validateFormulaValues(input.formulaValues) } : {}),
  });
}

export function isImportLeftOutKind(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(value);
}

function validateFormulaValues(
  value: EditableArtifactImportFormulaValues,
): EditableArtifactImportFormulaValues {
  const values = parseEditableArtifactImportFormulaValues(value);
  if (!values) throw new TypeError("Import formula cells must be bounded lists of cells");
  return values;
}

function validateImportLeftOut(value: readonly string[]): readonly string[] {
  if (value.length > 32 || !value.every(isImportLeftOutKind)) {
    throw new TypeError("Import left-out content must be a bounded list of short codes");
  }
  return Object.freeze([...value]);
}

export function validateReplicaId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{16}$/.test(value) || /^0+$/.test(value)) {
    throw new TypeError("Replica id must be fixed-width lowercase nonzero hexadecimal text");
  }
  return value;
}

export function validateBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${label} must be boolean`);
  return value;
}

export function validateHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw new TypeError(`${label} must be a canonical SHA-256 digest`);
  }
  return value;
}

export function validateCanonicalIntentBytes(
  value: unknown,
  requestHashInput: unknown,
): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError("Canonical transaction intent must be a Uint8Array");
  }
  const bytes = value.slice();
  if (bytes.byteLength < 8 || bytes.byteLength > EDITABLE_ARTIFACT_INTENT_MAX_BYTES) {
    throw new TypeError("Canonical transaction intent must contain 8 bytes through 5 MiB");
  }
  const magic = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, 8));
  if (magic !== "OGATX001") {
    throw new TypeError("Canonical transaction intent has an unsupported protocol magic");
  }
  const requestHash = validateHash(requestHashInput, "request hash");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (digest !== requestHash) {
    throw new TypeError("Canonical transaction intent digest does not match request hash");
  }
  return bytes;
}

export function validateIntentProtocolVersion(
  value: unknown,
): typeof EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION {
  if (value !== EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION) {
    throw new TypeError("Intent protocol version is unsupported for current OGATX001");
  }
  return EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION;
}

export function validateClientTransactionId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 200 ||
    !/^[A-Za-z0-9._:-]+$/.test(value)
  ) {
    throw new TypeError("Client transaction id is invalid");
  }
  return value;
}

export function validateIdentity(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 256 ||
    value.trim() !== value
  ) {
    throw new TypeError(`${label} must contain 1-256 non-padding characters`);
  }
  return value;
}

export function validateLeaseOwner(value: unknown): string {
  return validateIdentity(value, "outbox lease owner");
}

export function validateOutboxRetryErrorCode(
  value: unknown,
): PersistedEditableArtifactOutboxRetryErrorCode {
  if (
    value !== "broker_unavailable" &&
    value !== "broker_backpressure" &&
    value !== "publish_timeout"
  ) {
    throw new TypeError("Outbox retry error code is invalid");
  }
  return value;
}

export function validateOutboxDeadLetterErrorCode(
  value: unknown,
): PersistedEditableArtifactOutboxDeadLetterErrorCode {
  if (value !== "invalid_hint" && value !== "oversized_hint") {
    throw new TypeError("Outbox dead-letter error code is invalid");
  }
  return value;
}

export function validateOutboxStoredErrorCode(
  value: unknown,
):
  | PersistedEditableArtifactOutboxRetryErrorCode
  | PersistedEditableArtifactOutboxDeadLetterErrorCode
  | "attempts_exhausted" {
  if (isOutboxRetryErrorCode(value) || isOutboxStoredDeadLetterErrorCode(value)) return value;
  throw corrupt("Outbox error code is invalid");
}

export function isOutboxRetryErrorCode(
  value: unknown,
): value is PersistedEditableArtifactOutboxRetryErrorCode {
  return (
    value === "broker_unavailable" || value === "broker_backpressure" || value === "publish_timeout"
  );
}

export function isOutboxStoredDeadLetterErrorCode(
  value: unknown,
): value is PersistedEditableArtifactOutboxDeadLetterErrorCode | "attempts_exhausted" {
  return value === "invalid_hint" || value === "oversized_hint" || value === "attempts_exhausted";
}

export function validateBoundedText(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string" || value.trim() !== value)
    throw new TypeError(`${label} is invalid`);
  const bytes = new TextEncoder().encode(value).byteLength;
  if (bytes < 1 || bytes > maxBytes) throw new TypeError(`${label} exceeds its byte limit`);
  return value;
}

export function validateTitle(value: string): void {
  validateBoundedText(value, "artifact title", 512);
}

export function artifactModality(
  value: unknown,
  label: string,
): PersistedEditableArtifact["modality"] {
  if (value !== "spreadsheet" && value !== "document" && value !== "presentation") {
    throw corrupt(`${label} is invalid`);
  }
  return value;
}

export function serializedModality(value: unknown, label: string): "document" | "presentation" {
  if (value !== "document" && value !== "presentation") {
    throw corrupt(`${label} is not a serialized modality`);
  }
  return value;
}

export function equalByteArrays(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function assertSerializedColumnsAbsent(row: CommittedTransactionRow): void {
  if (
    row.commit_protocol_version !== null ||
    row.prior_native_revision !== null ||
    row.native_revision !== null ||
    row.command_count !== null ||
    row.native_receipt_byte_size !== null ||
    row.native_receipt_hash !== null ||
    row.native_receipt_bytes !== null
  ) {
    throw corrupt("Spreadsheet transaction contains serialized projection fields");
  }
}

export function readNativeReceiptBytes(row: CommittedTransactionRow): Uint8Array {
  if (!(row.native_receipt_bytes instanceof Uint8Array)) {
    throw corrupt("Serialized native receipt bytes are missing");
  }
  const bytes = new Uint8Array(row.native_receipt_bytes);
  const byteSize = validateInteger(
    row.native_receipt_byte_size,
    "serialized native receipt byte size",
    1,
    EDITABLE_ARTIFACT_NATIVE_RECEIPT_MAX_BYTES,
  );
  if (bytes.byteLength !== byteSize) {
    throw corrupt("Serialized native receipt size disagrees with its bytes");
  }
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (digest !== validateHash(row.native_receipt_hash, "serialized native receipt hash")) {
    throw corrupt("Serialized native receipt digest verification failed");
  }
  return bytes;
}

export function validateInteger(
  value: unknown,
  label: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${label} must be a safe integer from ${min} through ${max}`);
  }
  return value;
}

export function safeInteger(
  value: string | number | bigint | null,
  label: string,
  min = 0,
): number {
  if (value === null) throw corrupt(`${label} is missing`);
  const number = typeof value === "number" ? value : Number(value);
  return validateInteger(number, label, min);
}

function validateDate(value: Date, label: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
    throw new TypeError(`${label} is invalid`);
  return new Date(value.getTime());
}

export function canonicalIsoString(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new TypeError(`${label} must be a canonical UTC timestamp`);
  }
  return value;
}

export function iso(value: Date | string, label: string): string {
  if (value instanceof Date) return validateDate(value, label).toISOString();
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw corrupt(`${label} is invalid`);
  return date.toISOString();
}

export function json(value: unknown): string {
  return JSON.stringify(value);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const keys = Object.keys(value).sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${label} contains unknown or missing fields`);
  }
}
