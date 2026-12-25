import type { EditableArtifactImportFormulaValues } from "@opengeni/contracts/editable-artifacts";
import type { Database } from "../database";

/**
 * Persistence DTOs intentionally live below @opengeni/core. Core already
 * depends on @opengeni/db, so importing its nominal types here would create a
 * publish-time package cycle. These shapes mirror the editable-artifact domain
 * port exactly; core owns the one-way typed adapter.
 */
export type PersistedEditableArtifactScope = Readonly<{
  accountId: string;
  workspaceId: string;
}>;

export type PersistedEditableArtifactActor =
  | Readonly<{ kind: "human"; subjectId: string; replicaId: string }>
  | Readonly<{
      kind: "agent";
      subjectId: string;
      replicaId: string;
      sessionId: string;
      turnId: string;
      attemptId: string;
      generation: number;
    }>
  | Readonly<{
      kind: "service";
      subjectId: string;
      replicaId: string;
      service: string;
    }>;

export type PersistedEditableArtifactLiveTicketActor = PersistedEditableArtifactActor;

export type PersistedEditableArtifactLiveTicketRecord = Readonly<{
  tokenDigest: string;
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  modality: "spreadsheet" | "presentation" | "document";
  actor: PersistedEditableArtifactLiveTicketActor;
  allowEdit: boolean;
  protocolVersion: number;
  issuedAt: string;
  expiresAt: string;
}>;

export type PersistedEditableArtifactCausalEntry = Readonly<{
  replicaId: string;
  counter: number;
}>;

export type PersistedEditableArtifactCausalFrontier =
  readonly PersistedEditableArtifactCausalEntry[];

type PersistedEditableArtifactCommon = Readonly<{
  scope: PersistedEditableArtifactScope;
  id: string;
  title: string;
  lifecycle: "active" | "archived";
  authorizationRevision: number;
  headSequence: number;
  stateHash: string;
  currentSnapshotId: string | null;
  /** Kinds of content the Office import left out of this copy; absent when none. */
  importLeftOut?: readonly string[];
  /** Cells this copy holds differently from the file; absent when none. */
  importFormulaValues?: EditableArtifactImportFormulaValues;
  createdAt: string;
  updatedAt: string;
}>;

export type PersistedEditableArtifact =
  | (PersistedEditableArtifactCommon &
      Readonly<{
        modality: "spreadsheet";
        causalFrontier: PersistedEditableArtifactCausalFrontier;
      }>)
  | (PersistedEditableArtifactCommon & Readonly<{ modality: "document" | "presentation" }>);

export type PersistedEditableArtifactCreationReceipt = Readonly<{
  receiptId: string;
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  operationKind: "create" | "import";
  authorityKey: string;
  idempotencyKey: string;
  requestHash: string;
  genesisSnapshotId: string;
  createdAt: string;
}>;

export type CreatePersistedEditableArtifactResult = Readonly<{
  artifact: PersistedEditableArtifact;
  genesisSnapshot: PersistedEditableArtifactSnapshotMetadata;
  creationReceipt: PersistedEditableArtifactCreationReceipt;
  replayed: boolean;
}>;

export type CreatePersistedEditableArtifactStoreResult =
  | Readonly<{ kind: "result"; value: CreatePersistedEditableArtifactResult }>
  | Readonly<{ kind: "authorization_stale" }>;

export type ReadPersistedEditableArtifactAtAuthorizationRevisionResult =
  | Readonly<{ kind: "result"; artifact: PersistedEditableArtifact | null }>
  | Readonly<{ kind: "authorization_stale" }>;

export type PersistedEditableArtifactOperationRecord = Readonly<{
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  serverTransactionId: string;
  sequence: number;
  actorKey: string;
  createdAt: string;
  operationId: string;
  dot: PersistedEditableArtifactCausalEntry;
}>;

type PersistedEditableArtifactCommittedTransactionCommon = Readonly<{
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  modality: PersistedEditableArtifact["modality"];
  serverTransactionId: string;
  requestHash: string;
  sequenceStart: number;
  sequenceEnd: number;
  priorStateHash: string;
  stateHash: string;
  modelSchemaVersion: number;
  kernelVersion: string;
  committedTransactionBytes: Uint8Array;
  committedAt: string;
}>;

export type PersistedEditableArtifactCommittedTransactionRecord =
  | (PersistedEditableArtifactCommittedTransactionCommon &
      Readonly<{
        modality: "spreadsheet";
        dot: PersistedEditableArtifactCausalEntry;
        resolvedCausalBase: PersistedEditableArtifactCausalFrontier;
        resultingCausalFrontier: PersistedEditableArtifactCausalFrontier;
        operationIds: readonly string[];
        operationProtocolVersion: number;
      }>)
  | (PersistedEditableArtifactCommittedTransactionCommon &
      Readonly<{
        modality: "document" | "presentation";
        commitProtocolVersion: number;
        priorNativeRevision: number;
        nativeRevision: number;
        commandCount: number;
        nativeReceiptBytes: Uint8Array;
      }>);

type PersistedEditableArtifactReceiptCommon = Readonly<{
  receiptId: string;
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  modality: PersistedEditableArtifact["modality"];
  serverTransactionId: string;
  clientTransactionId: string;
  replicaId: string;
  replicaCounter: number;
  previousLocalTransactionId: string | null;
  intentBytes: Uint8Array;
  requestHash: string;
  actorKey: string;
  sequenceStart: number;
  sequenceEnd: number;
  priorStateHash: string;
  stateHash: string;
  intentEnvelopeVersion: number;
  intentProtocolVersion: number;
  commandProtocolVersion: number;
  kernelVersion: string;
  modelSchemaVersion: number;
  committedAt: string;
}>;

export type PersistedEditableArtifactReceipt =
  | (PersistedEditableArtifactReceiptCommon &
      Readonly<{
        modality: "spreadsheet";
        causalBase: PersistedEditableArtifactCausalFrontier;
        resolvedCausalBase: PersistedEditableArtifactCausalFrontier;
        resultingCausalFrontier: PersistedEditableArtifactCausalFrontier;
        operationCount: number;
        selectiveUndoOperationIds: readonly string[];
        operationProtocolVersion: number;
      }>)
  | (PersistedEditableArtifactReceiptCommon &
      Readonly<{
        modality: "document" | "presentation";
        commitProtocolVersion: number;
        priorNativeRevision: number;
        nativeRevision: number;
        commandCount: number;
      }>);

type PersistedEditableArtifactSnapshotMetadataCommon = Readonly<{
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  modality: PersistedEditableArtifact["modality"];
  snapshotId: string;
  blobReference: string;
  byteSize: number;
  contentHash: string;
  mimeType: "application/vnd.opengeni.editable-artifact-snapshot";
  coveredHeadSequence: number;
  stateHash: string;
  modelSchemaVersion: number;
  kernelVersion: string;
  verifiedAt: string;
  publishedAt: string;
}>;

export type PersistedEditableArtifactSnapshotMetadata =
  | (PersistedEditableArtifactSnapshotMetadataCommon &
      Readonly<{
        modality: "spreadsheet";
        coveredCausalFrontier: PersistedEditableArtifactCausalFrontier;
        operationProtocolVersion: number;
        crdtStateVersion: number;
      }>)
  | (PersistedEditableArtifactSnapshotMetadataCommon &
      Readonly<{
        modality: "document" | "presentation";
        nativeRevision: number;
      }>);

export type PersistedEditableArtifactSequenceCheckpoint =
  | Readonly<{
      modality: "spreadsheet";
      headSequence: number;
      causalFrontier: PersistedEditableArtifactCausalFrontier;
      stateHash: string;
    }>
  | Readonly<{
      modality: "document" | "presentation";
      headSequence: number;
      nativeRevision: number;
      stateHash: string;
    }>;

type PersistedEditableArtifactTransactionEventCommon = Readonly<{
  kind: "transaction_committed";
  schemaVersion: 1;
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  serverTransactionId: string;
  sequenceStart: number;
  sequenceEnd: number;
  stateHash: string;
  committedAt: string;
}>;

type PersistedEditableArtifactSnapshotEventCommon = Readonly<{
  kind: "snapshot_published";
  schemaVersion: 1;
  scope: PersistedEditableArtifactScope;
  artifactId: string;
  snapshotId: string;
  coveredHeadSequence: number;
  stateHash: string;
  publishedAt: string;
}>;

export type PersistedEditableArtifactLiveEvent =
  | (PersistedEditableArtifactTransactionEventCommon &
      Readonly<{
        modality: "spreadsheet";
        operationProtocolVersion: number;
      }>)
  | (PersistedEditableArtifactTransactionEventCommon &
      Readonly<{
        modality: "document" | "presentation";
        commitProtocolVersion: number;
      }>)
  | (PersistedEditableArtifactSnapshotEventCommon &
      Readonly<{
        modality: "spreadsheet";
        operationProtocolVersion: number;
      }>)
  | (PersistedEditableArtifactSnapshotEventCommon &
      Readonly<{ modality: "document" | "presentation" }>);

export type PersistedEditableArtifactLiveOutboxRecord = Readonly<{
  outboxId: string;
  event: PersistedEditableArtifactLiveEvent;
  state: "pending" | "publishing" | "published" | "dead_lettered";
  attemptCount: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  nextAttemptAt: string;
  lastErrorCode: string | null;
  publishedAt: string | null;
  deadLetteredAt: string | null;
  createdAt: string;
}>;

type PersistedEditableArtifactLiveBoundaryCommon = Readonly<{
  modality: PersistedEditableArtifact["modality"];
  headSequence: number;
  stateHash: string;
  minimumReplaySequence: number;
}>;

export type PersistedEditableArtifactLiveHead =
  | (PersistedEditableArtifactLiveBoundaryCommon &
      Readonly<{
        modality: "spreadsheet";
        causalFrontier: PersistedEditableArtifactCausalFrontier;
      }>)
  | (PersistedEditableArtifactLiveBoundaryCommon &
      Readonly<{
        modality: "document" | "presentation";
        nativeRevision: number;
      }>);

export type PersistedEditableArtifactLiveResume =
  | Readonly<{
      modality: "spreadsheet";
      localCursor: number | null;
      localStateHash: string | null;
      localCausalFrontier: PersistedEditableArtifactCausalFrontier;
      requireSnapshot: boolean;
    }>
  | Readonly<{
      modality: "document" | "presentation";
      localCursor: number | null;
      localStateHash: string | null;
      localNativeRevision: number | null;
      requireSnapshot: boolean;
    }>;

export type PersistedEditableArtifactLiveSnapshot =
  | Readonly<{
      modality: "spreadsheet";
      artifactId: string;
      sequence: number;
      stateHash: string;
      causalFrontier: PersistedEditableArtifactCausalFrontier;
      digest: string;
      operationProtocolVersion: number;
      snapshotVersion: number;
      kernelVersion: string;
      modelSchemaVersion: number;
      bytes: Uint8Array;
    }>
  | Readonly<{
      modality: "document" | "presentation";
      artifactId: string;
      sequence: number;
      stateHash: string;
      nativeRevision: number;
      digest: string;
      kernelVersion: string;
      modelSchemaVersion: number;
      bytes: Uint8Array;
    }>;

export type PersistedEditableArtifactLiveCommittedTransaction =
  | Readonly<{
      modality: "spreadsheet";
      artifactId: string;
      transactionId: string;
      requestHash: string;
      startSequence: number;
      endSequence: number;
      priorStateHash: string;
      stateHash: string;
      causalFrontier: PersistedEditableArtifactCausalFrontier;
      operationProtocolVersion: number;
      committedTransactionBytes: Uint8Array;
    }>
  | Readonly<{
      modality: "document" | "presentation";
      artifactId: string;
      transactionId: string;
      requestHash: string;
      startSequence: number;
      endSequence: number;
      priorStateHash: string;
      stateHash: string;
      priorNativeRevision: number;
      nativeRevision: number;
      commitProtocolVersion: number;
      committedTransactionBytes: Uint8Array;
    }>;

export type PersistedEditableArtifactLiveBootstrap = PersistedEditableArtifactLiveHead &
  Readonly<{
    resumeAccepted: boolean;
    resumeSequence: number;
    resumeStateHash: string;
    snapshot: PersistedEditableArtifactLiveSnapshot | null;
  }>;

export interface PersistedEditableArtifactSnapshotBytesPort {
  readSnapshotBytes(snapshot: PersistedEditableArtifactSnapshotMetadata): Promise<Uint8Array>;
}

export type PersistedEditableArtifactKernelState =
  | Readonly<{
      modality: "spreadsheet";
      artifact: Extract<PersistedEditableArtifact, { modality: "spreadsheet" }>;
      snapshot: Extract<
        PersistedEditableArtifactSnapshotMetadata,
        { modality: "spreadsheet" }
      > | null;
      tailTransactionCount: number;
      tailByteSize: number;
      committedTransactionTail: readonly Extract<
        PersistedEditableArtifactCommittedTransactionRecord,
        { modality: "spreadsheet" }
      >[];
    }>
  | Readonly<{
      modality: "document" | "presentation";
      artifact: Extract<PersistedEditableArtifact, { modality: "document" | "presentation" }>;
      snapshot: Extract<
        PersistedEditableArtifactSnapshotMetadata,
        { modality: "document" | "presentation" }
      > | null;
      tailTransactionCount: number;
      tailByteSize: number;
      baseNativeRevision: number;
      committedTransactionTail: readonly Extract<
        PersistedEditableArtifactCommittedTransactionRecord,
        { modality: "document" | "presentation" }
      >[];
    }>;

export type CommitPersistedEditableArtifactTransaction = Readonly<{
  expectedHeadSequence: number;
  serverTransactionId: string;
  receipt: PersistedEditableArtifactReceipt;
  committedTransaction: PersistedEditableArtifactCommittedTransactionRecord;
  operations: readonly PersistedEditableArtifactOperationRecord[];
  outbox: PersistedEditableArtifactLiveOutboxRecord;
}>;

export type ReadPersistedEditableArtifactTransactionBasisRequest = Readonly<{
  actorKey: string;
  clientTransactionId: string;
  previousLocalTransactionId: string | null;
  selectiveUndoOperationIds: readonly string[];
  authorizeCommit?: (tx: Database) => Promise<void>;
}>;

export type PersistedEditableArtifactTransactionUndoBasis = Readonly<{
  operationId: string;
  operation: PersistedEditableArtifactOperationRecord | null;
  claimedBy: string | null;
}>;

export type PersistedEditableArtifactTransactionBasis =
  | Readonly<{
      kind: "existing";
      receipt: PersistedEditableArtifactReceipt;
    }>
  | Readonly<{
      kind: "basis";
      artifact: PersistedEditableArtifact;
      predecessor: PersistedEditableArtifactReceipt | null;
      undoTargets: readonly PersistedEditableArtifactTransactionUndoBasis[];
      kernelState: PersistedEditableArtifactKernelState;
    }>;

export type ExpectedPersistedEditableArtifactPredecessor = Readonly<{
  receiptId: string;
  serverTransactionId: string;
  actorKey: string;
  clientTransactionId: string;
  replicaId: string;
  replicaCounter: number;
}>;

export type TryCommitPersistedEditableArtifactTransactionRequest =
  CommitPersistedEditableArtifactTransaction &
    Readonly<{
      scope: PersistedEditableArtifactScope;
      artifactId: string;
      expectedLifecycle: "active";
      expectedAuthorizationRevision: number;
      authorizationActor: PersistedEditableArtifactActor;
      /** Backend authority checked on this exact commit transaction. */
      authorizeCommit?: (tx: Database) => Promise<void>;
      actorKey: string;
      clientTransactionId: string;
      requestHash: string;
      expectedPredecessor: ExpectedPersistedEditableArtifactPredecessor | null;
      expectedUnclaimedUndoTargets: readonly string[];
    }>;

export type TryCommitPersistedEditableArtifactTransactionResult =
  | Readonly<{ kind: "committed"; receipt: PersistedEditableArtifactReceipt }>
  | Readonly<{ kind: "replayed"; receipt: PersistedEditableArtifactReceipt }>
  | Readonly<{ kind: "stale" }>;

export type CommitPersistedEditableArtifactSnapshot = Readonly<{
  expectedCurrentSnapshotId: string | null;
  expectedAuthorizationRevision: number;
  authorizationActor: PersistedEditableArtifactActor;
  authorizationPermission?: "manage" | "read" | "edit";
  snapshot: PersistedEditableArtifactSnapshotMetadata;
  outbox: PersistedEditableArtifactLiveOutboxRecord;
}>;

export type CommitPersistedEditableArtifactSnapshotResult =
  | Readonly<{ kind: "committed" }>
  | Readonly<{ kind: "authorization_stale" }>;

export interface PersistedEditableArtifactUnitOfWork {
  artifact(): PersistedEditableArtifact;
  findReceipt(
    actorKey: string,
    clientTransactionId: string,
  ): Promise<PersistedEditableArtifactReceipt | null>;
  findOperation(operationId: string): Promise<PersistedEditableArtifactOperationRecord | null>;
  findUndoClaim(operationId: string): Promise<string | null>;
  kernelState(): Promise<PersistedEditableArtifactKernelState>;
  checkpoint(headSequence: number): Promise<PersistedEditableArtifactSequenceCheckpoint | null>;
  findSnapshot(snapshotId: string): Promise<PersistedEditableArtifactSnapshotMetadata | null>;
  commitAppliedTransaction(input: CommitPersistedEditableArtifactTransaction): Promise<void>;
  commitSnapshot(
    input: CommitPersistedEditableArtifactSnapshot,
  ): Promise<CommitPersistedEditableArtifactSnapshotResult>;
}

export interface PersistedEditableArtifactSnapshotPublicationUnitOfWork {
  artifact(): PersistedEditableArtifact;
  checkpoint(headSequence: number): Promise<PersistedEditableArtifactSequenceCheckpoint | null>;
  findSnapshot(snapshotId: string): Promise<PersistedEditableArtifactSnapshotMetadata | null>;
  commitSnapshot(
    input: CommitPersistedEditableArtifactSnapshot,
  ): Promise<CommitPersistedEditableArtifactSnapshotResult>;
}

export type ClaimPersistedEditableArtifactLiveOutboxRequest = Readonly<{
  owner: string;
  leaseDurationMs: number;
  limit: number;
}>;

export type PersistedEditableArtifactOutboxRetryErrorCode =
  | "broker_unavailable"
  | "broker_backpressure"
  | "publish_timeout";

export type PersistedEditableArtifactOutboxDeadLetterErrorCode = "invalid_hint" | "oversized_hint";

export type AdvancePersistedEditableArtifactAuthorizationRevisionResult = Readonly<{
  applied: boolean;
  authorizationRevision: number;
}>;

export type PersistedEditableArtifactScopeAuthorizationHead = Readonly<{
  scope: PersistedEditableArtifactScope;
  createRevision: number;
}>;
