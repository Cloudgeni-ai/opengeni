import type { EditableArtifactOpenFailureReporter } from "../open-failure";
import type { EditableArtifactStoragePort } from "../storage";
import type {
  EditableArtifactCausalFrontier,
  EditableArtifactId,
  EditableArtifactLiveMessage,
  EditableArtifactModality,
  EditableArtifactPendingTransaction,
  EditableArtifactSerializedModality,
  EditableArtifactSerializedSnapshot,
  EditableArtifactSpreadsheetSnapshot,
  EditableArtifactSyncListener,
  EditableArtifactSyncScheduler,
  EditableArtifactSyncTransport,
  EditableArtifactSyncView,
  EditableArtifactWorkerKernel,
} from "../types";

export type CreateEditableArtifactSyncControllerOptions = {
  artifactId: EditableArtifactId;
  modality: EditableArtifactModality;
  /** Authenticated cache authority; every field participates in IndexedDB partitioning. */
  storageAuthority: EditableArtifactCacheAuthority;
  transport: EditableArtifactSyncTransport;
  storage: EditableArtifactStoragePort;
  kernel: EditableArtifactWorkerKernel;
  kernelVersion: string;
  modelSchemaVersion: number;
  commandVersion: number;
  protocolVersion: number;
  replayPageSize?: number;
  maxQueuedMessages?: number;
  maxQueuedBytes?: number;
  maxStoredTailTransactions?: number;
  maxSnapshotBytes?: number;
  maxCommandBytes?: number;
  maxCommittedTransactionBytes?: number;
  maxReplayPageBytes?: number;
  maxPendingTransactions?: number;
  maxPendingBytes?: number;
  minTicketTtlMs?: number;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  scheduler?: EditableArtifactSyncScheduler;
  clientTransactionIdFactory?: () => string;
  /** Receives bounded categories/codes only; never workbook or formula content. */
  onOpenFailure?: EditableArtifactOpenFailureReporter;
  /** Tests/embedded runtimes may inject; defaults to a fresh per-controller UUID. */
  writerReplicaIdFactory?: () => string;
};

export type EditableArtifactCacheAuthority = {
  deploymentOrigin: string;
  accountId: string;
  workspaceId: string;
  principalId: string;
  /** Host-auth revision/session epoch; rotate on logout, grant change, or account switch. */
  authorizationEpoch: string;
};

export type EditableArtifactQueueCommandsInput = {
  commandBytes: Uint8Array;
  selectiveUndoTargets?: readonly string[];
  /** Optional deterministic ID for host-driven retries before WAL persistence. */
  clientTransactionId?: string;
};

export type EditableArtifactSyncController = {
  readonly artifactId: EditableArtifactId;
  readonly modality: EditableArtifactModality;
  start: () => void;
  whenLive: () => Promise<void>;
  close: () => Promise<void>;
  getView: () => EditableArtifactSyncView;
  subscribe: (listener: EditableArtifactSyncListener) => () => void;
  /** Kernel authors/hashes the immutable envelope; SDK WAL persists before delivery. */
  queueCommands: (
    input: EditableArtifactQueueCommandsInput,
  ) => Promise<EditableArtifactPendingTransaction>;
};

export type QueuedLiveMessage = {
  message: EditableArtifactLiveMessage;
  bytes: number;
};

export type LiveWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
};

type ControllerReplicaCommon = {
  cursor: number;
  stateHash: string;
  updatedAt: number;
};

export type ControllerReplica = ControllerReplicaCommon &
  (
    | {
        modality: "spreadsheet";
        snapshot: EditableArtifactSpreadsheetSnapshot;
        causalFrontier: EditableArtifactCausalFrontier;
      }
    | {
        modality: EditableArtifactSerializedModality;
        snapshot: EditableArtifactSerializedSnapshot;
        nativeRevision: number;
      }
  );
