import { COMMITTED_TRANSACTION_PROTOCOL_VERSION } from "@opengeni/contracts/editable-artifact-committed-transaction";
import { EDITABLE_ARTIFACT_CODEC_REGISTRY } from "@opengeni/contracts/editable-artifacts";
import {
  dataProperty,
  normalizeAudience,
  normalizeOriginalImport,
  plainDataRecord,
  rejectUnknownKeys,
} from "./service-requests";
import {
  type CreateEditableArtifactRequest,
  type EditableArtifactCausalFrontier,
  type EditableArtifactSnapshotMetadata,
  type ImportEditableArtifactRequest,
  type PublishEditableArtifactSnapshotRequest,
  assertBoundedArtifactTitle,
  assertBoundedKernelVersion,
  assertBoundedOpaqueReference,
  assertIsoTimestamp,
  assertNonnegativeSafeInteger,
  assertPositiveSafeInteger,
  causalFrontiersEqual,
  editableArtifactCausalFrontier,
  editableArtifactClientTransactionId,
  editableArtifactContentHash,
  editableArtifactSnapshotId,
  editableArtifactStateHash,
} from "./types";

export function normalizeCreateRequest(
  input: CreateEditableArtifactRequest,
): CreateEditableArtifactRequest {
  const record = plainDataRecord(input, "artifact create request");
  rejectUnknownKeys(
    record,
    ["idempotencyKey", "modality", "title", "audience"],
    "artifact create request",
  );
  const rawIdempotencyKey = dataProperty(record, "idempotencyKey", true);
  const modality = dataProperty(record, "modality", true);
  const title = dataProperty(record, "title", true);
  const audience = normalizeAudience(dataProperty(record, "audience", false));
  if (
    typeof rawIdempotencyKey !== "string" ||
    typeof title !== "string" ||
    (modality !== "spreadsheet" && modality !== "presentation" && modality !== "document")
  ) {
    throw new TypeError("Artifact create request fields are malformed");
  }
  assertBoundedArtifactTitle(title);
  return Object.freeze({
    idempotencyKey: editableArtifactClientTransactionId(rawIdempotencyKey),
    modality,
    title,
    ...(audience ? { audience } : {}),
  });
}

export function normalizeImportRequest(
  input: ImportEditableArtifactRequest,
): ImportEditableArtifactRequest {
  const record = plainDataRecord(input, "artifact import request");
  rejectUnknownKeys(
    record,
    ["idempotencyKey", "modality", "title", "originalImport", "snapshot", "audience"],
    "artifact import request",
  );
  const rawIdempotencyKey = dataProperty(record, "idempotencyKey", true);
  const modality = dataProperty(record, "modality", true);
  const title = dataProperty(record, "title", true);
  const rawOriginalImport = dataProperty(record, "originalImport", true);
  const rawSnapshot = dataProperty(record, "snapshot", true);
  const audience = normalizeAudience(dataProperty(record, "audience", false));
  if (
    typeof rawIdempotencyKey !== "string" ||
    typeof title !== "string" ||
    (modality !== "spreadsheet" && modality !== "presentation" && modality !== "document")
  ) {
    throw new TypeError("Artifact import request fields are malformed");
  }
  assertBoundedArtifactTitle(title);
  const originalImport = normalizeOriginalImport(rawOriginalImport, modality);
  const snapshotRecord = plainDataRecord(rawSnapshot, "artifact import snapshot");
  if (
    Reflect.ownKeys(snapshotRecord).includes("snapshotId") ||
    Reflect.ownKeys(snapshotRecord).includes("verifiedAt")
  ) {
    throw new TypeError("Artifact import snapshot identity and timestamps are server-assigned");
  }
  const candidate = Object.fromEntries(
    Reflect.ownKeys(snapshotRecord).map((key) => {
      if (typeof key !== "string") throw new TypeError("Artifact import snapshot has symbols");
      return [key, dataProperty(snapshotRecord, key, true)];
    }),
  );
  const normalized = validateSnapshotRequest({
    ...candidate,
    snapshotId: "00000000000000000000000000000001",
    verifiedAt: "1970-01-01T00:00:00.000Z",
  } as PublishEditableArtifactSnapshotRequest);
  if (normalized.modality !== modality || normalized.coveredHeadSequence !== 0) {
    throw new TypeError("Artifact import snapshot boundary is malformed");
  }
  const {
    snapshotId: _serverAssignedSnapshotId,
    verifiedAt: _serverAssignedVerifiedAt,
    ...snapshot
  } = normalized;
  return Object.freeze({
    idempotencyKey: editableArtifactClientTransactionId(rawIdempotencyKey),
    modality,
    title,
    originalImport,
    snapshot: Object.freeze(snapshot) as ImportEditableArtifactRequest["snapshot"],
    ...(audience ? { audience } : {}),
  });
}

export function validateSnapshotRequest(
  request: PublishEditableArtifactSnapshotRequest,
): PublishEditableArtifactSnapshotRequest {
  const record = plainDataRecord(request, "snapshot request");
  const rawModality = dataProperty(record, "modality", true);
  if (
    rawModality !== "spreadsheet" &&
    rawModality !== "document" &&
    rawModality !== "presentation"
  ) {
    throw new TypeError("Snapshot modality is invalid");
  }
  rejectUnknownKeys(
    record,
    rawModality === "spreadsheet"
      ? [
          "modality",
          "snapshotId",
          "blobReference",
          "byteSize",
          "contentHash",
          "mimeType",
          "coveredHeadSequence",
          "coveredCausalFrontier",
          "stateHash",
          "modelSchemaVersion",
          "operationProtocolVersion",
          "kernelVersion",
          "crdtStateVersion",
          "verifiedAt",
        ]
      : [
          "modality",
          "snapshotId",
          "blobReference",
          "byteSize",
          "contentHash",
          "mimeType",
          "coveredHeadSequence",
          "stateHash",
          "modelSchemaVersion",
          "kernelVersion",
          "nativeRevision",
          "verifiedAt",
        ],
    "snapshot request",
  );
  const rawSnapshotId = dataProperty(record, "snapshotId", true);
  const rawBlobReference = dataProperty(record, "blobReference", true);
  const rawByteSize = dataProperty(record, "byteSize", true);
  const rawContentHash = dataProperty(record, "contentHash", true);
  const rawMimeType = dataProperty(record, "mimeType", true);
  const rawCoveredHeadSequence = dataProperty(record, "coveredHeadSequence", true);
  const rawStateHash = dataProperty(record, "stateHash", true);
  const rawModelSchemaVersion = dataProperty(record, "modelSchemaVersion", true);
  const rawKernelVersion = dataProperty(record, "kernelVersion", true);
  const rawVerifiedAt = dataProperty(record, "verifiedAt", true);
  if (
    typeof rawSnapshotId !== "string" ||
    typeof rawBlobReference !== "string" ||
    typeof rawByteSize !== "number" ||
    typeof rawContentHash !== "string" ||
    typeof rawCoveredHeadSequence !== "number" ||
    typeof rawStateHash !== "string" ||
    typeof rawModelSchemaVersion !== "number" ||
    typeof rawKernelVersion !== "string" ||
    typeof rawVerifiedAt !== "string"
  ) {
    throw new TypeError("Snapshot request fields are malformed");
  }
  if (rawMimeType !== "application/vnd.opengeni.editable-artifact-snapshot") {
    throw new TypeError("Snapshot MIME type is unsupported");
  }
  const snapshotId = editableArtifactSnapshotId(rawSnapshotId);
  assertBoundedOpaqueReference(rawBlobReference, "snapshot blob reference");
  assertPositiveSafeInteger(rawByteSize, "snapshot byte size");
  const contentHash = editableArtifactContentHash(rawContentHash);
  assertNonnegativeSafeInteger(rawCoveredHeadSequence, "snapshot covered head sequence");
  const stateHash = editableArtifactStateHash(rawStateHash);
  assertPositiveSafeInteger(rawModelSchemaVersion, "snapshot model schema version");
  const currentCodec = EDITABLE_ARTIFACT_CODEC_REGISTRY[rawModality];
  if (rawModelSchemaVersion !== currentCodec.modelSchemaVersion) {
    throw new TypeError("Snapshot model schema version is unsupported");
  }
  assertBoundedKernelVersion(rawKernelVersion);
  assertIsoTimestamp(rawVerifiedAt, "snapshot verified timestamp");
  const common = {
    modality: rawModality,
    snapshotId,
    blobReference: rawBlobReference,
    byteSize: rawByteSize,
    contentHash,
    mimeType: "application/vnd.opengeni.editable-artifact-snapshot",
    coveredHeadSequence: rawCoveredHeadSequence,
    stateHash,
    modelSchemaVersion: rawModelSchemaVersion,
    kernelVersion: rawKernelVersion,
    verifiedAt: rawVerifiedAt,
  } as const;
  if (rawModality === "spreadsheet") {
    const rawCoveredCausalFrontier = dataProperty(record, "coveredCausalFrontier", true);
    const rawOperationProtocolVersion = dataProperty(record, "operationProtocolVersion", true);
    const rawCrdtStateVersion = dataProperty(record, "crdtStateVersion", true);
    if (
      !Array.isArray(rawCoveredCausalFrontier) ||
      typeof rawOperationProtocolVersion !== "number" ||
      typeof rawCrdtStateVersion !== "number"
    ) {
      throw new TypeError("Spreadsheet snapshot fields are malformed");
    }
    assertPositiveSafeInteger(rawOperationProtocolVersion, "snapshot operation protocol version");
    assertPositiveSafeInteger(rawCrdtStateVersion, "snapshot CRDT state version");
    if (
      rawOperationProtocolVersion !== COMMITTED_TRANSACTION_PROTOCOL_VERSION ||
      rawCrdtStateVersion !== currentCodec.snapshotVersion
    ) {
      throw new TypeError("Spreadsheet snapshot version is unsupported");
    }
    return Object.freeze({
      ...common,
      modality: "spreadsheet",
      coveredCausalFrontier: editableArtifactCausalFrontier(
        rawCoveredCausalFrontier as EditableArtifactCausalFrontier,
      ),
      operationProtocolVersion: rawOperationProtocolVersion,
      crdtStateVersion: rawCrdtStateVersion,
    });
  }
  const rawNativeRevision = dataProperty(record, "nativeRevision", true);
  if (typeof rawNativeRevision !== "number") {
    throw new TypeError("Serialized snapshot native revision is malformed");
  }
  assertNonnegativeSafeInteger(rawNativeRevision, "snapshot native revision");
  return Object.freeze({
    ...common,
    modality: rawModality,
    nativeRevision: rawNativeRevision,
  });
}

export function sameSnapshotRequest(
  existing: EditableArtifactSnapshotMetadata,
  candidate: PublishEditableArtifactSnapshotRequest,
): boolean {
  if (
    existing.modality !== candidate.modality ||
    !(
      existing.snapshotId === candidate.snapshotId &&
      existing.blobReference === candidate.blobReference &&
      existing.byteSize === candidate.byteSize &&
      existing.contentHash === candidate.contentHash &&
      existing.mimeType === candidate.mimeType &&
      existing.coveredHeadSequence === candidate.coveredHeadSequence &&
      existing.stateHash === candidate.stateHash &&
      existing.modelSchemaVersion === candidate.modelSchemaVersion &&
      existing.kernelVersion === candidate.kernelVersion &&
      existing.verifiedAt === candidate.verifiedAt
    )
  ) {
    return false;
  }
  if (existing.modality === "spreadsheet" && candidate.modality === "spreadsheet") {
    return (
      causalFrontiersEqual(existing.coveredCausalFrontier, candidate.coveredCausalFrontier) &&
      existing.operationProtocolVersion === candidate.operationProtocolVersion &&
      existing.crdtStateVersion === candidate.crdtStateVersion
    );
  }
  return (
    existing.modality !== "spreadsheet" &&
    candidate.modality !== "spreadsheet" &&
    existing.nativeRevision === candidate.nativeRevision
  );
}
