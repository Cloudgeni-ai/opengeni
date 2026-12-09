/**
 * Modality-specific durable semantic/schema versions.
 * Spreadsheet dimensions are an additive current-schema extension: existing
 * command/operation tags and dimension-free snapshot bytes stay unchanged.
 * Direct snapshots and private projections advertise their explicit extension
 * flags; old executables reject new tags/flags, never silently discard them.
 */
export const SPREADSHEET_ARTIFACT_MODEL_SCHEMA_VERSION = 2 as const;
export const DOCUMENT_ARTIFACT_MODEL_SCHEMA_VERSION = 1 as const;
export const PRESENTATION_ARTIFACT_MODEL_SCHEMA_VERSION = 1 as const;

/** Direct kernel workbook snapshot version (OGARTK02), never the durable CRDT snapshot. */
export const SPREADSHEET_KERNEL_SNAPSHOT_VERSION = 2 as const;

/** Modality-specific canonical snapshot versions. */
export const DOCUMENT_ARTIFACT_SNAPSHOT_VERSION = 1 as const;
export const PRESENTATION_ARTIFACT_SNAPSHOT_VERSION = 1 as const;

/** Canonical internal spreadsheet kernel command-envelope version. */
export const SPREADSHEET_KERNEL_COMMAND_VERSION = 2 as const;

/** Canonical public, identity-free spreadsheet command-envelope version. */
export const SPREADSHEET_ARTIFACT_COMMAND_VERSION = 2 as const;

/** Canonical durable spreadsheet collaboration-snapshot version. */
export const SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION = 2 as const;

/** Canonical committed spreadsheet transaction protocol version. */
export const COMMITTED_TRANSACTION_PROTOCOL_VERSION = 2 as const;

/** Canonical document/presentation serialized-commit protocol version. */
export const EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION = 1 as const;

/** Canonical editable-artifact live transport protocol version. */
export const EDITABLE_ARTIFACT_LIVE_WIRE_VERSION = 2 as const;

/**
 * Durable versions a materialization source snapshot carries, per modality.
 * Spreadsheet snapshots record their CRDT operation and state versions;
 * document and presentation snapshots have neither, so both are null.
 */
export const EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS = Object.freeze({
  spreadsheet: Object.freeze({
    modelSchemaVersion: SPREADSHEET_ARTIFACT_MODEL_SCHEMA_VERSION,
    operationProtocolVersion: COMMITTED_TRANSACTION_PROTOCOL_VERSION,
    snapshotProtocolVersion: SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION,
  }),
  document: Object.freeze({
    modelSchemaVersion: DOCUMENT_ARTIFACT_MODEL_SCHEMA_VERSION,
    operationProtocolVersion: null,
    snapshotProtocolVersion: null,
  }),
  presentation: Object.freeze({
    modelSchemaVersion: PRESENTATION_ARTIFACT_MODEL_SCHEMA_VERSION,
    operationProtocolVersion: null,
    snapshotProtocolVersion: null,
  }),
} as const);

export type EditableArtifactMaterializationSourceVersions = Readonly<{
  modelSchemaVersion: number;
  operationProtocolVersion: number | null;
  snapshotProtocolVersion: number | null;
}>;
