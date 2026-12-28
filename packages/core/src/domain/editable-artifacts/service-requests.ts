import { MAX_COMMITTED_TRANSACTION_OPERATIONS } from "@opengeni/contracts/editable-artifact-committed-transaction";
import {
  EDITABLE_ARTIFACT_COMMAND_MAX_BYTES,
  EDITABLE_ARTIFACT_INTENT_MAX_BYTES,
  EDITABLE_ARTIFACT_INTENT_MAX_UNDO_TARGETS,
  EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION,
  EDITABLE_ARTIFACT_INTENT_VERSION,
  type EditableArtifactImportFormulaValues,
  parseEditableArtifactImportFormulaValues,
} from "@opengeni/contracts/editable-artifacts";
import {
  type ApplyEditableArtifactTransactionRequest,
  EDITABLE_ARTIFACT_IMPORT_LEFT_OUT_MAX_KINDS,
  EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES,
  type EditableArtifact,
  type EditableArtifactActor,
  type EditableArtifactAudience,
  type EditableArtifactCausalFrontier,
  type EditableArtifactMutationIntent,
  type EditableArtifactOriginalImport,
  type EditableArtifactScope,
  type ImportEditableArtifactRequest,
  type ValidatedEditableArtifactMutationIntent,
  assertBoundedOpaqueReference,
  assertNonnegativeSafeInteger,
  assertPositiveSafeInteger,
  compareCodeUnits,
  editableArtifactCausalFrontier,
  editableArtifactClientTransactionId,
  editableArtifactContentHash,
  editableArtifactId,
  editableArtifactOperationId,
  editableArtifactReplicaId,
  editableArtifactRequestHash,
  editableArtifactScope,
  editableArtifactStateHash,
  validateEditableArtifactActor,
} from "./types";

export const EDITABLE_ARTIFACT_MAX_UNDO_TARGETS_PER_TRANSACTION = Math.min(
  EDITABLE_ARTIFACT_INTENT_MAX_UNDO_TARGETS,
  MAX_COMMITTED_TRANSACTION_OPERATIONS,
);

export const EDITABLE_ARTIFACT_MAX_COMMAND_BYTES_PER_TRANSACTION =
  EDITABLE_ARTIFACT_COMMAND_MAX_BYTES;

export const EDITABLE_ARTIFACT_MAX_INTENT_BYTES_PER_TRANSACTION =
  EDITABLE_ARTIFACT_INTENT_MAX_BYTES;

export function normalizeAudience(input: unknown): EditableArtifactAudience | undefined {
  if (input === undefined) return undefined;
  const record = plainDataRecord(input, "artifact audience");
  rejectUnknownKeys(record, ["visibility", "ownerSubjectId"], "artifact audience");
  const visibility = dataProperty(record, "visibility", true);
  const ownerSubjectId = dataProperty(record, "ownerSubjectId", true);
  if (
    (visibility !== "workspace_shared" && visibility !== "user_private") ||
    (ownerSubjectId !== null &&
      (typeof ownerSubjectId !== "string" ||
        ownerSubjectId.length < 1 ||
        ownerSubjectId.length > 256 ||
        ownerSubjectId.trim() !== ownerSubjectId)) ||
    (visibility === "user_private" && ownerSubjectId === null)
  ) {
    throw new TypeError("Artifact audience is malformed");
  }
  return Object.freeze({ visibility, ownerSubjectId });
}

export function normalizeOriginalImport(
  input: unknown,
  modality: ImportEditableArtifactRequest["modality"],
): EditableArtifactOriginalImport {
  const record = plainDataRecord(input, "artifact original import");
  rejectUnknownKeys(
    record,
    ["fileId", "blobReference", "byteSize", "contentHash", "mimeType", "leftOut", "formulaValues"],
    "artifact original import",
  );
  const fileId = dataProperty(record, "fileId", true);
  const blobReference = dataProperty(record, "blobReference", true);
  const byteSize = dataProperty(record, "byteSize", true);
  const contentHash = dataProperty(record, "contentHash", true);
  const mimeType = dataProperty(record, "mimeType", true);
  const leftOut = normalizeImportLeftOut(dataProperty(record, "leftOut", false));
  const formulaValues = normalizeImportFormulaValues(dataProperty(record, "formulaValues", false));
  const expectedMimeType =
    modality === "spreadsheet"
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : modality === "document"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (
    typeof fileId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(fileId) ||
    typeof blobReference !== "string" ||
    typeof byteSize !== "number" ||
    typeof contentHash !== "string" ||
    mimeType !== expectedMimeType
  ) {
    throw new TypeError("Artifact original import fields are malformed");
  }
  assertBoundedOpaqueReference(blobReference, "original import blob reference");
  assertPositiveSafeInteger(byteSize, "original import byte size");
  if (byteSize > EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES) {
    throw new TypeError("Artifact original import exceeds its byte limit");
  }
  return Object.freeze({
    fileId,
    blobReference,
    byteSize,
    contentHash: editableArtifactContentHash(contentHash),
    mimeType: expectedMimeType,
    ...(leftOut.length > 0 ? { leftOut } : {}),
    ...(formulaValues ? { formulaValues } : {}),
  });
}

function normalizeImportLeftOut(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > EDITABLE_ARTIFACT_IMPORT_LEFT_OUT_MAX_KINDS ||
    !value.every((kind) => typeof kind === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(kind))
  ) {
    throw new TypeError("Artifact original import left-out content is malformed");
  }
  return Object.freeze([...value] as string[]);
}

function normalizeImportFormulaValues(
  value: unknown,
): EditableArtifactImportFormulaValues | undefined {
  if (value === undefined) return undefined;
  const values = parseEditableArtifactImportFormulaValues(value);
  if (!values) throw new TypeError("Artifact original import formula cells are malformed");
  return values;
}

export function normalizeBoundaryContext(input: {
  scope: EditableArtifactScope;
  artifactId: EditableArtifact["id"];
  actor: EditableArtifactActor;
}): Readonly<{
  scope: EditableArtifactScope;
  artifactId: EditableArtifact["id"];
  actor: EditableArtifactActor;
}> {
  const scope = editableArtifactScope(input.scope);
  const artifactId = editableArtifactId(input.artifactId);
  validateEditableArtifactActor(input.actor);
  const actor: EditableArtifactActor = Object.freeze({ ...input.actor });
  return Object.freeze({ scope, artifactId, actor });
}

export function normalizeTransactionEnvelope(
  request: ApplyEditableArtifactTransactionRequest,
): ApplyEditableArtifactTransactionRequest {
  const record = plainDataRecord(request, "mutation envelope");
  rejectUnknownKeys(record, ["intentBytes", "requestHash", "expectedHead"], "mutation envelope");
  const rawIntentBytes = dataProperty(record, "intentBytes", true);
  const rawRequestHash = dataProperty(record, "requestHash", true);
  const rawExpectedHead = dataProperty(record, "expectedHead", false);
  if (!(rawIntentBytes instanceof Uint8Array)) {
    throw new TypeError("Mutation intent bytes must be a Uint8Array");
  }
  if (
    rawIntentBytes.byteLength < 1 ||
    rawIntentBytes.byteLength > EDITABLE_ARTIFACT_MAX_INTENT_BYTES_PER_TRANSACTION
  ) {
    throw new TypeError("Mutation intent bytes exceed the bounded envelope size");
  }
  if (typeof rawRequestHash !== "string") {
    throw new TypeError("Mutation request hash must be a string");
  }
  let expectedHead: ApplyEditableArtifactTransactionRequest["expectedHead"];
  if (rawExpectedHead !== undefined) {
    const expected = plainDataRecord(rawExpectedHead, "mutation expected head");
    rejectUnknownKeys(expected, ["sequence", "stateHash"], "mutation expected head");
    const sequence = dataProperty(expected, "sequence", true);
    const stateHash = dataProperty(expected, "stateHash", true);
    if (typeof sequence !== "number" || typeof stateHash !== "string") {
      throw new TypeError("Mutation expected head fields are malformed");
    }
    assertNonnegativeSafeInteger(sequence, "mutation expected head sequence");
    expectedHead = Object.freeze({
      sequence,
      stateHash: editableArtifactStateHash(stateHash),
    });
  }
  return Object.freeze({
    intentBytes: rawIntentBytes.slice(),
    requestHash: editableArtifactRequestHash(rawRequestHash),
    ...(expectedHead ? { expectedHead } : {}),
  });
}

export function normalizeMutationIntent(
  input: EditableArtifactMutationIntent,
): ValidatedEditableArtifactMutationIntent {
  const record = plainDataRecord(input, "decoded mutation intent");
  rejectUnknownKeys(
    record,
    [
      "envelopeVersion",
      "protocolVersion",
      "modelSchemaVersion",
      "commandProtocolVersion",
      "artifactId",
      "clientTransactionId",
      "replicaId",
      "replicaCounter",
      "previousLocalTransactionId",
      "observedHeadSequence",
      "causalBase",
      "selectiveUndoOperationIds",
      "commandBytes",
    ],
    "decoded mutation intent",
  );
  const envelopeVersion = dataProperty(record, "envelopeVersion", true);
  const protocolVersion = dataProperty(record, "protocolVersion", true);
  const modelSchemaVersion = dataProperty(record, "modelSchemaVersion", true);
  const commandProtocolVersion = dataProperty(record, "commandProtocolVersion", true);
  const rawArtifactId = dataProperty(record, "artifactId", true);
  const rawClientTransactionId = dataProperty(record, "clientTransactionId", true);
  const rawReplicaId = dataProperty(record, "replicaId", true);
  const replicaCounter = dataProperty(record, "replicaCounter", true);
  const rawPreviousLocalTransactionId = dataProperty(record, "previousLocalTransactionId", true);
  const observedHeadSequence = dataProperty(record, "observedHeadSequence", true);
  const rawCausalBase = dataProperty(record, "causalBase", true);
  const rawUndoTargets = dataProperty(record, "selectiveUndoOperationIds", true);
  const rawCommandBytes = dataProperty(record, "commandBytes", true);
  if (
    typeof envelopeVersion !== "number" ||
    typeof protocolVersion !== "number" ||
    typeof modelSchemaVersion !== "number" ||
    typeof commandProtocolVersion !== "number" ||
    typeof rawArtifactId !== "string" ||
    typeof rawClientTransactionId !== "string" ||
    typeof rawReplicaId !== "string" ||
    typeof replicaCounter !== "number" ||
    (rawPreviousLocalTransactionId !== null && typeof rawPreviousLocalTransactionId !== "string") ||
    typeof observedHeadSequence !== "number" ||
    !Array.isArray(rawCausalBase) ||
    !Array.isArray(rawUndoTargets) ||
    !(rawCommandBytes instanceof Uint8Array)
  ) {
    throw new TypeError("Decoded mutation intent fields are malformed");
  }
  if (envelopeVersion !== EDITABLE_ARTIFACT_INTENT_VERSION) {
    throw new TypeError("Mutation intent envelope version is unsupported");
  }
  assertPositiveSafeInteger(protocolVersion, "intent protocol version");
  if (protocolVersion !== EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION) {
    throw new TypeError("Mutation intent protocol version is unsupported");
  }
  assertPositiveSafeInteger(modelSchemaVersion, "intent model schema version");
  assertPositiveSafeInteger(commandProtocolVersion, "intent command protocol version");
  const artifactId = editableArtifactId(rawArtifactId);
  const clientTransactionId = editableArtifactClientTransactionId(rawClientTransactionId);
  const replicaId = editableArtifactReplicaId(rawReplicaId);
  assertPositiveSafeInteger(replicaCounter, "replica counter");
  const previousLocalTransactionId =
    rawPreviousLocalTransactionId === null
      ? null
      : editableArtifactClientTransactionId(rawPreviousLocalTransactionId);
  if (previousLocalTransactionId === clientTransactionId) {
    throw new TypeError("A transaction cannot name itself as its local predecessor");
  }
  assertNonnegativeSafeInteger(observedHeadSequence, "observed head sequence");
  const causalBase = editableArtifactCausalFrontier(
    rawCausalBase as EditableArtifactCausalFrontier,
  );
  if (rawUndoTargets.length > EDITABLE_ARTIFACT_MAX_UNDO_TARGETS_PER_TRANSACTION) {
    throw new TypeError("Editable artifact transaction has too many undo targets");
  }
  const selectiveUndoOperationIds = rawUndoTargets.map((target) => {
    if (typeof target !== "string") {
      throw new TypeError("Selective undo target must be a string");
    }
    return editableArtifactOperationId(target);
  });
  if (new Set(selectiveUndoOperationIds).size !== selectiveUndoOperationIds.length) {
    throw new TypeError("Selective undo targets must be unique");
  }
  const sortedUndoTargets = [...selectiveUndoOperationIds].sort(compareCodeUnits);
  if (sortedUndoTargets.some((target, index) => target !== selectiveUndoOperationIds[index])) {
    throw new TypeError("Selective undo targets must be canonically sorted");
  }
  if (
    rawCommandBytes.byteLength < 1 ||
    rawCommandBytes.byteLength > EDITABLE_ARTIFACT_MAX_COMMAND_BYTES_PER_TRANSACTION
  ) {
    throw new TypeError("Mutation command bytes exceed the transaction limit");
  }
  return Object.freeze({
    envelopeVersion,
    protocolVersion,
    modelSchemaVersion,
    commandProtocolVersion,
    artifactId,
    clientTransactionId,
    replicaId,
    replicaCounter,
    previousLocalTransactionId,
    observedHeadSequence,
    causalBase,
    selectiveUndoOperationIds: Object.freeze(selectiveUndoOperationIds),
    commandBytes: rawCommandBytes.slice(),
  });
}

export function plainDataRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(`${label} must not contain symbol properties`);
  }
  return value as Record<string, unknown>;
}

export function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(record).find((key) => !allowedSet.has(key));
  if (unknown) throw new TypeError(`${label} contains unknown property: ${unknown}`);
}

export function dataProperty(
  record: Record<string, unknown>,
  key: string,
  required: boolean,
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) {
    if (required) throw new TypeError(`Missing required property: ${key}`);
    return undefined;
  }
  if (!("value" in descriptor)) throw new TypeError(`Accessor property is not allowed: ${key}`);
  if (descriptor.value === undefined) {
    throw new TypeError(`Undefined property is not allowed: ${key}`);
  }
  return descriptor.value;
}
