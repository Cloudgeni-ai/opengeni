import { COMMITTED_TRANSACTION_PROTOCOL_VERSION } from "@opengeni/contracts/editable-artifact-committed-transaction";
import { EDITABLE_ARTIFACT_LIVE_WIRE_VERSION } from "@opengeni/contracts/editable-artifact-live";
import { SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION } from "@opengeni/contracts/editable-artifact-versions";
import {
  EDITABLE_ARTIFACT_COMMAND_MAX_BYTES,
  EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION,
} from "@opengeni/contracts/editable-artifacts";
import {
  cloneCommitted,
  cloneFrontier,
  clonePending,
  cloneSnapshot,
  normalizeIdentifiers,
} from "./controller/cloning";
import { defaultScheduler, waitForConnectionClose } from "./controller/connection";
import {
  errorCode,
  invalidBootstrap,
  invalidSequence,
  isRetryableFailure,
  isTerminal,
  storageError,
  transientError,
} from "./controller/errors";
import {
  DEFAULT_MAX_COMMAND_BYTES,
  DEFAULT_MAX_OPERATION_BYTES,
  DEFAULT_MAX_PENDING_BYTES,
  DEFAULT_MAX_PENDING_TRANSACTIONS,
  DEFAULT_MAX_QUEUE_BYTES,
  DEFAULT_MAX_QUEUE_MESSAGES,
  DEFAULT_MAX_REPLAY_PAGE_BYTES,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  DEFAULT_MAX_STORED_TAIL,
  DEFAULT_MIN_TICKET_TTL_MS,
  DEFAULT_REPLAY_PAGE_SIZE,
  MAX_IDENTIFIER_BYTES,
  MAX_KERNEL_VERSION_BYTES,
  MAX_TICKET_BYTES,
} from "./controller/limits";
import { orderPendingTransactions } from "./controller/ordering";
import type {
  ControllerReplica,
  CreateEditableArtifactSyncControllerOptions,
  EditableArtifactQueueCommandsInput,
  EditableArtifactSyncController,
  LiveWaiter,
  QueuedLiveMessage,
} from "./controller/types";
import {
  estimateCommittedTransactionBytes,
  estimateLiveMessageBytes,
  requireDigest,
  requireFrontier,
  requireStateHash,
  validateCommittedTransaction,
  validateFrontier,
  validateLiveLimits,
  validateLiveMessage,
  validatePendingTransaction,
  validateSnapshot,
  verifyAuthoredPending,
} from "./controller/validation";
import {
  boundedNonEmpty,
  defaultWriterReplicaId,
  editableArtifactCacheNamespace,
  nonNegativeSafeInteger,
  positiveSafeInteger,
  requireClientTransactionId,
  requireModality,
  requireNativeRevision,
  requireNativeRevisionEqual,
  requireReplicaId,
  requireSha256,
  requireStableId,
  safeSequence,
} from "./controller/values";
import { EDITABLE_ARTIFACT_COMMAND_REJECTED, EditableArtifactSyncError } from "./errors";
import {
  type EditableArtifactOpenFailureReporter,
  classifyEditableArtifactOpenFailure,
} from "./open-failure";
import {
  EditableArtifactStorageConflictError,
  type EditableArtifactStoragePort,
  type EditableArtifactStorageScope,
} from "./storage";
import type {
  EditableArtifactBlockedPending,
  EditableArtifactBootstrap,
  EditableArtifactCausalFrontier,
  EditableArtifactCommittedTransaction,
  EditableArtifactId,
  EditableArtifactLiveConnection,
  EditableArtifactLiveLimits,
  EditableArtifactLiveMessage,
  EditableArtifactModality,
  EditableArtifactPendingTransaction,
  EditableArtifactStoredReplica,
  EditableArtifactSubmitReceipt,
  EditableArtifactSyncListener,
  EditableArtifactSyncScheduler,
  EditableArtifactSyncState,
  EditableArtifactSyncTicket,
  EditableArtifactSyncTransport,
  EditableArtifactSyncView,
  EditableArtifactWorkerKernel,
} from "./types";
import { compareCodeUnits, asError, equalBytes, sameStringList } from "@opengeni/contracts/values";

export type {
  CreateEditableArtifactSyncControllerOptions,
  EditableArtifactCacheAuthority,
  EditableArtifactQueueCommandsInput,
  EditableArtifactSyncController,
} from "./controller/types";
export { editableArtifactCacheNamespace } from "./controller/values";

export function createEditableArtifactSyncController(
  options: CreateEditableArtifactSyncControllerOptions,
): EditableArtifactSyncController {
  return new EditableArtifactSyncControllerImpl(options);
}

class EditableArtifactSyncControllerImpl implements EditableArtifactSyncController {
  readonly artifactId: EditableArtifactId;
  readonly modality: EditableArtifactModality;

  private readonly transport: EditableArtifactSyncTransport;
  private readonly storage: EditableArtifactStoragePort;
  private readonly storageScope: EditableArtifactStorageScope;
  private readonly kernel: EditableArtifactWorkerKernel;
  private readonly writerReplicaId: string;
  private readonly kernelVersion: string;
  private readonly modelSchemaVersion: number;
  private readonly commandVersion: number;
  private readonly protocolVersion: number;
  private readonly replayPageSize: number;
  private readonly maxQueuedMessages: number;
  private readonly maxQueuedBytes: number;
  private readonly maxStoredTailTransactions: number;
  private readonly maxSnapshotBytes: number;
  private readonly maxCommandBytes: number;
  private readonly maxCommittedTransactionBytes: number;
  private readonly maxReplayPageBytes: number;
  private readonly maxPendingTransactions: number;
  private readonly maxPendingBytes: number;
  private readonly minTicketTtlMs: number;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly scheduler: EditableArtifactSyncScheduler;
  private readonly clientTransactionIdFactory: () => string;
  private readonly onOpenFailure: EditableArtifactOpenFailureReporter | undefined;

  private readonly abortController = new AbortController();
  private readonly listeners = new Set<EditableArtifactSyncListener>();
  private readonly liveWaiters = new Set<LiveWaiter>();
  private readonly pending = new Map<string, EditableArtifactPendingTransaction>();
  private blockedPending: readonly EditableArtifactBlockedPending[] = [];
  private readonly submitBlockedPending = new Map<string, EditableArtifactBlockedPending>();

  private state: EditableArtifactSyncState = "idle";
  private cursor = 0;
  private headSequence = 0;
  private reconnectAttempt = 0;
  private lastError: Error | null = null;
  private writable = false;
  private replica: ControllerReplica | null = null;
  private retainedTailTransactions = 0;
  private retainedStorageHead: { cursor: number; stateHash: string } | null = null;
  private initialized = false;
  private initializeTask: Promise<void> | null = null;
  private runTask: Promise<void> | null = null;
  private activeTicket: EditableArtifactSyncTicket | null = null;
  private activeConnection: EditableArtifactLiveConnection | null = null;
  private activeLimits: EditableArtifactLiveLimits | null = null;
  private activeEpoch = 0;
  private connectionReady = false;
  private requireSnapshot = false;
  private queuedBytes = 0;
  private readonly liveQueue: QueuedLiveMessage[] = [];
  private drainTask: Promise<void> | null = null;
  private processingFailure: Error | null = null;
  private flushTask: Promise<void> | null = null;
  private readonly flushTasks = new Set<Promise<void>>();
  /**
   * Serializes every operation that moves the Worker and controller causal
   * heads. The Worker commits before its RPC response reaches this thread, so
   * authoring must not observe the controller cursor during that response gap.
   */
  private causalTail: Promise<void> = Promise.resolve();
  private resyncRevision = 0;
  private readonly submittedEpoch = new Map<string, number>();
  /** Receipt-proven mapping from authoritative OGACO/OGAST ids to caller OGATX ids. */
  private readonly acceptedMappings = new Map<
    string,
    Readonly<{ clientTransactionId: string; requestHash: string }>
  >();
  private lastLocalTransactionId: string | null = null;
  private lastLocalReplicaCounter = 0;

  constructor(options: CreateEditableArtifactSyncControllerOptions) {
    this.artifactId = requireStableId(options.artifactId, "artifactId");
    this.modality = requireModality(options.modality);
    this.transport = options.transport;
    this.storage = options.storage;
    this.storageScope = {
      namespace: editableArtifactCacheNamespace(options.storageAuthority),
      artifactId: this.artifactId,
      modality: this.modality,
    };
    this.kernel = options.kernel;
    this.writerReplicaId = boundedNonEmpty(
      (options.writerReplicaIdFactory ?? defaultWriterReplicaId)(),
      "writerReplicaId",
      MAX_IDENTIFIER_BYTES,
    );
    requireReplicaId(this.writerReplicaId, "writerReplicaId");
    this.kernelVersion = boundedNonEmpty(
      options.kernelVersion,
      "kernelVersion",
      MAX_KERNEL_VERSION_BYTES,
    );
    this.modelSchemaVersion = positiveSafeInteger(options.modelSchemaVersion, "modelSchemaVersion");
    this.commandVersion = positiveSafeInteger(options.commandVersion, "commandVersion");
    this.protocolVersion = positiveSafeInteger(options.protocolVersion, "protocolVersion");
    if (this.protocolVersion !== EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION) {
      throw new TypeError("protocolVersion is incompatible with the current intent protocol");
    }
    this.replayPageSize = positiveSafeInteger(
      options.replayPageSize ?? DEFAULT_REPLAY_PAGE_SIZE,
      "replayPageSize",
    );
    this.maxQueuedMessages = positiveSafeInteger(
      options.maxQueuedMessages ?? DEFAULT_MAX_QUEUE_MESSAGES,
      "maxQueuedMessages",
    );
    this.maxQueuedBytes = positiveSafeInteger(
      options.maxQueuedBytes ?? DEFAULT_MAX_QUEUE_BYTES,
      "maxQueuedBytes",
    );
    this.maxStoredTailTransactions = positiveSafeInteger(
      options.maxStoredTailTransactions ?? DEFAULT_MAX_STORED_TAIL,
      "maxStoredTailTransactions",
    );
    this.maxSnapshotBytes = positiveSafeInteger(
      options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES,
      "maxSnapshotBytes",
    );
    this.maxCommandBytes = positiveSafeInteger(
      options.maxCommandBytes ?? DEFAULT_MAX_COMMAND_BYTES,
      "maxCommandBytes",
    );
    if (this.maxCommandBytes > EDITABLE_ARTIFACT_COMMAND_MAX_BYTES) {
      throw new RangeError("maxCommandBytes exceeds the editable-artifact contract bound");
    }
    this.maxCommittedTransactionBytes = positiveSafeInteger(
      options.maxCommittedTransactionBytes ?? DEFAULT_MAX_OPERATION_BYTES,
      "maxCommittedTransactionBytes",
    );
    this.maxReplayPageBytes = positiveSafeInteger(
      options.maxReplayPageBytes ?? DEFAULT_MAX_REPLAY_PAGE_BYTES,
      "maxReplayPageBytes",
    );
    this.maxPendingTransactions = positiveSafeInteger(
      options.maxPendingTransactions ?? DEFAULT_MAX_PENDING_TRANSACTIONS,
      "maxPendingTransactions",
    );
    this.maxPendingBytes = positiveSafeInteger(
      options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES,
      "maxPendingBytes",
    );
    this.minTicketTtlMs = nonNegativeSafeInteger(
      options.minTicketTtlMs ?? DEFAULT_MIN_TICKET_TTL_MS,
      "minTicketTtlMs",
    );
    this.reconnectDelayMs = nonNegativeSafeInteger(
      options.reconnectDelayMs ?? 250,
      "reconnectDelayMs",
    );
    this.maxReconnectDelayMs = nonNegativeSafeInteger(
      options.maxReconnectDelayMs ?? 5_000,
      "maxReconnectDelayMs",
    );
    this.maxReconnectAttempts =
      options.maxReconnectAttempts === undefined
        ? Number.POSITIVE_INFINITY
        : nonNegativeSafeInteger(options.maxReconnectAttempts, "maxReconnectAttempts");
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.clientTransactionIdFactory =
      options.clientTransactionIdFactory ?? (() => crypto.randomUUID());
    this.onOpenFailure = options.onOpenFailure;
  }

  start(): void {
    if (this.runTask || this.state === "closed") return;
    this.runTask = this.run().catch((error: unknown) => {
      if (this.abortController.signal.aborted) return;
      const failure = asError(error);
      this.reportOpenFailure(failure);
      if (failure instanceof EditableArtifactSyncError && failure.code === "unsupported_protocol") {
        this.lastError = failure;
        this.setState("unsupported");
        this.rejectLiveWaiters(failure);
        return;
      }
      this.fail(failure);
    });
  }

  async whenLive(): Promise<void> {
    if (this.state === "live") return;
    if (isTerminal(this.state)) throw this.lastError ?? new Error(`artifact sync is ${this.state}`);
    this.start();
    await new Promise<void>((resolve, reject) => {
      this.liveWaiters.add({ resolve, reject });
    });
  }

  async close(): Promise<void> {
    if (this.state === "closed") return;
    this.abortController.abort();
    this.activeEpoch += 1;
    this.connectionReady = false;
    this.activeConnection?.close("client_closed");
    this.activeConnection = null;
    this.clearLiveQueue();
    if (this.runTask) await this.runTask.catch(() => {});
    await Promise.allSettled([...this.flushTasks]);
    await this.causalTail.catch(() => {});
    this.setState("closed");
    this.rejectLiveWaiters(new Error("artifact sync controller closed"));
  }

  getView(): EditableArtifactSyncView {
    const blockedPending = this.allBlockedPending();
    const authoringBlockedReason =
      this.modality !== "spreadsheet" && blockedPending.length > 0
        ? "pending_conflict"
        : this.orderedPending().some(
              (transaction) => transaction.replicaId !== this.writerReplicaId,
            )
          ? "prior_writer"
          : undefined;
    return {
      artifactId: this.artifactId,
      modality: this.modality,
      state: this.state,
      cursor: this.cursor,
      headSequence: this.headSequence,
      writable: this.writable,
      pendingTransactions: this.pending.size,
      blockedPending,
      authoringBlockedReason,
      queuedMessages: this.liveQueue.length,
      reconnectAttempt: this.reconnectAttempt,
      lastError: this.lastError,
    };
  }

  subscribe(listener: EditableArtifactSyncListener): () => void {
    this.listeners.add(listener);
    listener(this.getView());
    return () => this.listeners.delete(listener);
  }

  queueCommands(
    input: EditableArtifactQueueCommandsInput,
  ): Promise<EditableArtifactPendingTransaction> {
    if (!(input.commandBytes instanceof Uint8Array)) {
      return Promise.reject(new TypeError("commandBytes must be a Uint8Array"));
    }
    const captured: EditableArtifactQueueCommandsInput = {
      ...input,
      commandBytes: input.commandBytes.slice(),
      ...(input.selectiveUndoTargets === undefined
        ? {}
        : { selectiveUndoTargets: [...input.selectiveUndoTargets] }),
    };
    return this.runCausalOperation(() => this.queueCommandsExclusive(captured));
  }

  private runCausalOperation<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.causalTail.then(operation);
    this.causalTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async queueCommandsExclusive(
    input: EditableArtifactQueueCommandsInput,
  ): Promise<EditableArtifactPendingTransaction> {
    if (this.abortController.signal.aborted) {
      throw new Error("artifact sync controller is closed");
    }
    if (!(input.commandBytes instanceof Uint8Array) || input.commandBytes.byteLength === 0) {
      throw new TypeError("commandBytes must be a non-empty Uint8Array");
    }
    const effectiveCommandBytes = Math.min(
      this.maxCommandBytes,
      this.activeLimits?.maxCommandBytes ?? this.maxCommandBytes,
    );
    if (input.commandBytes.byteLength > effectiveCommandBytes) {
      throw new RangeError("commandBytes exceeds the configured bound");
    }
    await this.initialize();
    if (this.abortController.signal.aborted) {
      throw new Error("artifact sync controller is closed");
    }
    const clientTransactionId = requireClientTransactionId(
      input.clientTransactionId ?? this.clientTransactionIdFactory(),
      "clientTransactionId",
    );
    const selectiveUndoTargets = normalizeIdentifiers(
      input.selectiveUndoTargets ?? [],
      "selectiveUndoTargets",
    );
    if (this.modality !== "spreadsheet" && selectiveUndoTargets.length > 0) {
      throw new TypeError("selective undo is only supported for spreadsheet artifacts");
    }
    const existing = this.pending.get(clientTransactionId);
    if (existing) {
      if (
        existing.modality !== this.modality ||
        !equalBytes(existing.commandBytes, input.commandBytes) ||
        (existing.modality === "spreadsheet" &&
          !sameStringList(existing.selectiveUndoTargets, selectiveUndoTargets))
      ) {
        throw new TypeError(
          `clientTransactionId ${clientTransactionId} is already bound to other commands`,
        );
      }
      if (this.replica) {
        try {
          await this.replacePendingOverlay();
        } catch (error) {
          this.requestSnapshotResync(
            `artifact Worker could not restore pending projection: ${asError(error).message}`,
            "resync_required",
          );
        }
      }
      this.rotateReplicaConnectionIfNeeded();
      if (this.state === "live") this.schedulePendingFlush();
      return clonePending(existing);
    }
    if (this.modality !== "spreadsheet" && this.allBlockedPending().length > 0) {
      throw new EditableArtifactSyncError(
        "pending_conflict",
        "resolve the stale serialized edit before authoring another command",
      );
    }
    if (this.pending.size >= this.maxPendingTransactions) {
      throw new RangeError("pending transaction count exceeds the configured bound");
    }
    if (this.pendingBytes() + input.commandBytes.byteLength > this.maxPendingBytes) {
      throw new RangeError("pending transaction bytes exceed the configured bound");
    }
    const foreignPending = this.orderedPending().find(
      (transaction) => transaction.replicaId !== this.writerReplicaId,
    );
    if (foreignPending) {
      throw new Error(
        "pending edits from a prior writer must settle before authoring dependent commands",
      );
    }
    const previous = this.orderedPending()
      .filter((transaction) => transaction.replicaId === this.writerReplicaId)
      .at(-1);
    const confirmedCounter =
      this.modality === "spreadsheet"
        ? (this.currentFrontier().find((entry) => entry.replicaId === this.writerReplicaId)
            ?.counter ?? 0)
        : this.lastLocalReplicaCounter;
    if (previous && previous.replicaCounter < confirmedCounter) {
      throw new Error("pending writer counter is behind its confirmed causal frontier");
    }
    const replicaCounter = positiveSafeInteger(
      (previous?.replicaCounter ?? confirmedCounter) + 1,
      "replicaCounter",
    );
    const previousLocalTransactionId = previous?.clientTransactionId ?? this.lastLocalTransactionId;
    if (replicaCounter > 1 && previousLocalTransactionId === null) {
      throw new Error("writer replica epoch was reused without its causal predecessor");
    }
    const createdAt = this.scheduler.now();
    const observedHeadSequence =
      this.modality === "spreadsheet" ? this.cursor : this.cursor + this.pending.size;
    const authored = await this.kernel.authorPending({
      modality: this.modality,
      protocolVersion: this.protocolVersion,
      kernelVersion: this.kernelVersion,
      modelSchemaVersion: this.modelSchemaVersion,
      commandVersion: this.commandVersion,
      artifactId: this.artifactId,
      clientTransactionId,
      replicaId: this.writerReplicaId,
      replicaCounter,
      previousLocalTransactionId,
      observedHeadSequence,
      ...(this.modality === "spreadsheet"
        ? {
            causalBase: cloneFrontier(this.currentFrontier()),
            selectiveUndoTargets,
          }
        : {}),
      commandBytes: input.commandBytes.slice(),
      createdAt,
    });
    validatePendingTransaction(authored, this.artifactId, this.modality, this.maxCommandBytes);
    if (
      this.activeLimits !== null &&
      authored.intentBytes.byteLength > this.activeLimits.maxIntentBytes
    ) {
      throw new RangeError("intentBytes exceeds the negotiated live bound");
    }
    if (
      this.pendingBytes() + authored.commandBytes.byteLength + authored.intentBytes.byteLength >
      this.maxPendingBytes
    ) {
      throw new RangeError("pending transaction bytes exceed the configured bound");
    }
    verifyAuthoredPending(authored, {
      modality: this.modality,
      clientTransactionId,
      replicaId: this.writerReplicaId,
      replicaCounter,
      previousLocalTransactionId,
      protocolVersion: this.protocolVersion,
      modelSchemaVersion: this.modelSchemaVersion,
      commandVersion: this.commandVersion,
      observedHeadSequence,
      ...(this.modality === "spreadsheet"
        ? {
            causalBase: this.currentFrontier(),
            selectiveUndoTargets,
          }
        : {}),
      commandBytes: input.commandBytes,
      createdAt,
    });
    await this.storage.putPending(this.storageScope, clonePending(authored));
    this.pending.set(authored.clientTransactionId, clonePending(authored));
    if (this.replica) {
      try {
        await this.replacePendingOverlay();
      } catch (error) {
        // The WAL write is the acceptance boundary. Never report this command
        // as rejected after its immutable intent is durable; rebuild the
        // speculative projection from authority + WAL on the next connection.
        this.requestSnapshotResync(
          `artifact Worker could not project durable pending intent: ${asError(error).message}`,
          "resync_required",
        );
      }
    }
    this.emit();
    this.rotateReplicaConnectionIfNeeded();
    if (this.state === "live") this.schedulePendingFlush();
    return clonePending(authored);
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initializeTask) return await this.initializeTask;
    this.initializeTask = this.initializeOnce();
    try {
      await this.initializeTask;
      this.initialized = true;
    } finally {
      this.initializeTask = null;
    }
  }

  private async initializeOnce(): Promise<void> {
    const pending = await this.storage.listPending(this.storageScope);
    for (const transaction of pending) {
      validatePendingTransaction(transaction, this.artifactId, this.modality, this.maxCommandBytes);
      if (
        transaction.protocolVersion !== this.protocolVersion ||
        transaction.modelSchemaVersion !== this.modelSchemaVersion ||
        transaction.commandVersion !== this.commandVersion
      ) {
        throw new EditableArtifactSyncError(
          "unsupported_protocol",
          `retained pending transaction ${transaction.clientTransactionId} uses incompatible protocol/schema/command versions`,
        );
      }
      const existing = this.pending.get(transaction.clientTransactionId);
      if (existing && existing.requestHash !== transaction.requestHash) {
        throw storageError(`conflicting retained transaction ${transaction.clientTransactionId}`);
      }
      this.pending.set(transaction.clientTransactionId, clonePending(transaction));
      if (transaction.replicaId === this.writerReplicaId) {
        this.lastLocalReplicaCounter = Math.max(
          this.lastLocalReplicaCounter,
          transaction.replicaCounter,
        );
      }
    }
    if (
      this.pending.size > this.maxPendingTransactions ||
      this.pendingBytes() > this.maxPendingBytes
    ) {
      throw storageError("retained pending transaction WAL exceeds configured bounds");
    }

    let stored: EditableArtifactStoredReplica | null;
    try {
      stored = await this.storage.loadReplica(this.storageScope);
    } catch (error) {
      // Confirmed replica state is a reconstructible cache. A malformed or
      // over-bound local record must not permanently brick this artifact; the
      // pending WAL remains separate and is deliberately preserved.
      if (!(error instanceof TypeError) && !(error instanceof RangeError)) {
        throw storageError("failed to load retained artifact replica", error);
      }
      try {
        await this.storage.clearReplica(this.storageScope);
      } catch (clearError) {
        throw storageError("failed to clear invalid retained artifact replica", clearError);
      }
      await this.kernel.reset();
      this.replica = null;
      this.retainedTailTransactions = 0;
      this.cursor = 0;
      this.headSequence = 0;
      this.retainedStorageHead = null;
      this.requireSnapshot = true;
      this.emit();
      return;
    }
    if (!stored) {
      this.requireSnapshot = true;
      this.emit();
      return;
    }
    this.retainedStorageHead = { cursor: stored.cursor, stateHash: stored.stateHash };
    try {
      await this.restoreReplica(stored);
      await this.replacePendingOverlay();
    } catch (error) {
      this.reportOpenFailure(error);
      await this.kernel.reset();
      this.replica = null;
      this.retainedTailTransactions = 0;
      this.cursor = 0;
      this.headSequence = 0;
      this.requireSnapshot = true;
    }
    this.emit();
  }

  private async restoreReplica(stored: EditableArtifactStoredReplica): Promise<void> {
    validateSnapshot(
      stored.snapshot,
      this.artifactId,
      this.modality,
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
      SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION,
      this.modelSchemaVersion,
      this.maxSnapshotBytes,
    );
    if (stored.artifactId !== this.artifactId || stored.modality !== this.modality) {
      throw new TypeError("stored artifact authority mismatch");
    }
    await this.kernel.reset();
    const loaded = await this.kernel.loadSnapshot(stored.snapshot);
    requireStateHash(loaded.stateHash, stored.snapshot.stateHash, "retained snapshot");
    requireDigest(loaded.digest, stored.snapshot.digest, "retained snapshot");
    if (stored.tail.length > this.maxStoredTailTransactions) {
      throw new RangeError("retained operation tail exceeds the configured bound");
    }
    let cursor = stored.snapshot.sequence;
    let stateHash = stored.snapshot.stateHash;
    let causalFrontier =
      stored.snapshot.modality === "spreadsheet" ? stored.snapshot.causalFrontier : null;
    let nativeRevision =
      stored.snapshot.modality === "spreadsheet" ? null : stored.snapshot.nativeRevision;
    const retainedAcceptances: {
      transaction: EditableArtifactCommittedTransaction;
      pending: Pick<
        EditableArtifactPendingTransaction,
        "clientTransactionId" | "requestHash" | "intentBytes"
      >;
    }[] = [];
    for (const transaction of stored.tail) {
      const embeddedPending = validateCommittedTransaction(
        transaction,
        this.artifactId,
        this.modality,
        COMMITTED_TRANSACTION_PROTOCOL_VERSION,
        this.maxCommittedTransactionBytes,
      );
      if (transaction.startSequence !== cursor + 1) {
        throw new TypeError("retained transaction tail is not contiguous");
      }
      requireStateHash(transaction.priorStateHash, stateHash, "retained transaction prior state");
      const applied = await this.kernel.applyRecovered(transaction);
      requireStateHash(applied.stateHash, transaction.stateHash, "retained transaction");
      if (embeddedPending) {
        const pending = this.pending.get(embeddedPending.clientTransactionId);
        if (
          pending?.requestHash === embeddedPending.requestHash &&
          equalBytes(pending.intentBytes, embeddedPending.intentBytes)
        ) {
          retainedAcceptances.push({ transaction, pending: embeddedPending });
        }
      }
      cursor = transaction.endSequence;
      stateHash = transaction.stateHash;
      if (transaction.modality === "spreadsheet") {
        causalFrontier = transaction.causalFrontier;
      } else {
        if (nativeRevision !== transaction.priorNativeRevision) {
          throw new TypeError("retained transaction native revision is not contiguous");
        }
        nativeRevision = transaction.nativeRevision;
      }
    }
    if (stored.cursor !== cursor || stored.stateHash !== stateHash) {
      throw new TypeError("retained artifact cursor does not match its snapshot and tail");
    }
    this.replica =
      stored.snapshot.modality === "spreadsheet"
        ? {
            modality: "spreadsheet",
            snapshot: cloneSnapshot(stored.snapshot),
            cursor,
            stateHash,
            updatedAt: stored.updatedAt,
            causalFrontier: cloneFrontier(causalFrontier ?? []),
          }
        : {
            modality: stored.snapshot.modality,
            snapshot: cloneSnapshot(stored.snapshot),
            cursor,
            stateHash,
            updatedAt: stored.updatedAt,
            nativeRevision: requireNativeRevision(nativeRevision, "retained native revision"),
          };
    this.retainedTailTransactions = stored.tail.length;
    this.cursor = cursor;
    this.headSequence = cursor;
    // Reload may interrupt between retaining a commit and deleting its WAL entry.
    // Only settle exact embedded identities after the entire retained head verifies;
    // otherwise speculative replay mistakes our own committed edit for a conflict.
    // Callers restore the pending overlay after this confirmed projection is ready.
    for (const { transaction, pending } of retainedAcceptances) {
      this.recordAcceptedMappingIdentity(transaction.transactionId, pending);
      await this.settlePending(transaction, true);
    }
  }

  private async run(): Promise<void> {
    await this.initialize();
    let connectedBefore = false;
    let delayMs = this.reconnectDelayMs;
    while (!this.abortController.signal.aborted) {
      this.processingFailure = null;
      this.connectionReady = false;
      this.setState(
        this.requireSnapshot ? "resyncing" : connectedBefore ? "reconnecting" : "connecting",
      );
      try {
        await this.runConnection();
        connectedBefore = true;
        this.reconnectAttempt = 0;
        delayMs = this.reconnectDelayMs;
      } catch (error) {
        if (this.abortController.signal.aborted) break;
        if (this.state === "live") {
          // A connection that reached the verified live barrier was healthy;
          // only consecutive failures before that barrier consume the budget.
          this.reconnectAttempt = 0;
          delayMs = this.reconnectDelayMs;
        }
        const failure = asError(error);
        this.reportOpenFailure(failure);
        this.lastError = failure;
        if (failure instanceof EditableArtifactSyncError && failure.requiresSnapshot) {
          this.requireSnapshot = true;
        }
        if (
          failure instanceof EditableArtifactSyncError &&
          failure.code === "unsupported_protocol"
        ) {
          this.setState("unsupported");
          this.rejectLiveWaiters(failure);
          return;
        }
        if (!isRetryableFailure(failure)) {
          this.fail(failure);
          return;
        }
        connectedBefore = true;
        this.reconnectAttempt += 1;
        this.emit();
        if (this.reconnectAttempt > this.maxReconnectAttempts) {
          this.fail(
            new EditableArtifactSyncError(
              "reconnect_exhausted",
              `artifact sync gave up after ${this.maxReconnectAttempts} reconnect attempts`,
              { cause: failure },
            ),
          );
          return;
        }
      } finally {
        // Every minted ticket owns exactly one live connection. Bootstrap,
        // replay, validation, and queue failures can all exit before the
        // transport's `closed` promise settles, so retire the socket here as
        // well as on the normal close path.
        this.activeConnection?.close("client_reconnect");
        this.activeTicket = null;
        this.activeConnection = null;
        this.activeLimits = null;
        this.connectionReady = false;
      }
      if (this.abortController.signal.aborted) break;
      this.setState(this.requireSnapshot ? "resyncing" : "reconnecting");
      await this.scheduler.sleep(delayMs, this.abortController.signal).catch(() => {});
      delayMs = Math.min(Math.max(delayMs * 2, this.reconnectDelayMs), this.maxReconnectDelayMs);
    }
  }

  private async runConnection(): Promise<void> {
    const signal = this.abortController.signal;
    // Fence callbacks from the retired socket before ticket minting. A closed
    // adapter may still deliver a final queued callback while the next HTTP
    // ticket request is in flight.
    const epoch = ++this.activeEpoch;
    // A submit owned by the retired epoch may still settle, but must neither
    // block nor mutate the successor connection.
    this.flushTask = null;
    this.clearLiveQueue();
    const connectionReplicaId = this.desiredConnectionReplicaId();
    const ticket = await this.transport.mintTicket({
      artifactId: this.artifactId,
      replicaId: connectionReplicaId,
      signal,
    });
    this.validateTicket(ticket, connectionReplicaId);
    this.activeTicket = ticket;
    const resyncRevisionAtBootstrap = this.resyncRevision;

    // The transport must subscribe before the durable head is read. Messages
    // arriving during bootstrap are retained in the bounded queue below.
    const connection = await this.transport.openLive({
      ticket,
      after: this.cursor,
      stateHash: this.replica?.stateHash ?? null,
      resume:
        this.modality === "spreadsheet"
          ? { modality: "spreadsheet", causalFrontier: cloneFrontier(this.currentFrontier()) }
          : {
              modality: this.modality,
              nativeRevision: this.replica === null ? null : this.currentNativeRevision(),
            },
      requireSnapshot: this.requireSnapshot,
      signal,
      onMessage: (message) => this.enqueueLive(epoch, message),
    });
    this.activeConnection = connection;
    validateLiveLimits(connection.limits);
    this.activeLimits = connection.limits;
    boundedNonEmpty(connection.streamEpoch, "connection.streamEpoch", MAX_IDENTIFIER_BYTES);
    if (this.processingFailure) {
      connection.close("protocol_error");
      throw this.processingFailure;
    }
    if (this.resyncRevision !== resyncRevisionAtBootstrap) {
      connection.close("resync_required");
      throw new EditableArtifactSyncError(
        "queue_overflow",
        "live input was discarded before bootstrap; restarting from a verified snapshot",
        { retryable: true, requiresSnapshot: true },
      );
    }
    this.setState(this.requireSnapshot ? "resyncing" : "syncing");
    const bootstrap = await connection.readBootstrap({
      localCursor: this.replica ? this.cursor : null,
      localStateHash: this.replica?.stateHash ?? null,
      resume:
        this.modality === "spreadsheet"
          ? {
              modality: "spreadsheet",
              localCausalFrontier: cloneFrontier(this.currentFrontier()),
            }
          : {
              modality: this.modality,
              localNativeRevision: this.replica === null ? null : this.currentNativeRevision(),
            },
      requireSnapshot: this.requireSnapshot,
      signal,
    });
    await this.applyBootstrap(bootstrap, connection, signal);
    if (this.resyncRevision !== resyncRevisionAtBootstrap) {
      this.requireSnapshot = true;
      throw new EditableArtifactSyncError(
        "queue_overflow",
        "live input was discarded during bootstrap; restarting from a verified snapshot",
        { retryable: true, requiresSnapshot: true },
      );
    }
    if (this.processingFailure) throw this.processingFailure;

    if (this.cursor < this.headSequence) {
      this.enqueueLive(epoch, {
        type: "head",
        artifactId: this.artifactId,
        headSequence: this.headSequence,
      });
    }

    this.connectionReady = true;
    this.scheduleDrain();
    await this.awaitDrain();
    if (this.processingFailure) throw this.processingFailure;
    if (this.requireSnapshot) {
      throw new EditableArtifactSyncError(
        "queue_overflow",
        "live queue requires a verified snapshot resync",
        { retryable: true, requiresSnapshot: true },
      );
    }

    this.lastError = null;
    this.reconnectAttempt = 0;
    this.setState("live");
    this.resolveLiveWaiters();
    this.rotateReplicaConnectionIfNeeded();
    this.schedulePendingFlush();

    const closed = await waitForConnectionClose(connection, signal);
    this.connectionReady = false;
    await this.awaitDrain();
    if (this.processingFailure) throw this.processingFailure;
    if (signal.aborted) return;
    if (closed.reason === "permission_changed") {
      this.writable = false;
      this.emit();
    }
    throw transientError(
      closed.error ?? new TypeError(`artifact live connection closed: ${closed.reason}`),
    );
  }

  private async applyBootstrap(
    bootstrap: EditableArtifactBootstrap,
    connection: EditableArtifactLiveConnection,
    signal: AbortSignal,
  ): Promise<void> {
    if (bootstrap.artifactId !== this.artifactId) {
      throw invalidBootstrap("bootstrap artifact does not match the controller");
    }
    if (bootstrap.modality !== this.modality) {
      throw invalidBootstrap("bootstrap modality does not match the controller");
    }
    this.requireLiveProtocol(bootstrap.liveProtocolVersion);
    if (bootstrap.modelSchemaVersion !== this.modelSchemaVersion) {
      throw new EditableArtifactSyncError(
        "unsupported_protocol",
        `artifact schema ${bootstrap.modelSchemaVersion} is incompatible with ${this.modelSchemaVersion}`,
      );
    }
    requireSha256(bootstrap.headStateHash, "bootstrap.headStateHash");
    if (bootstrap.modality === "spreadsheet") {
      validateFrontier(bootstrap.headCausalFrontier, "bootstrap.headCausalFrontier");
    } else {
      requireNativeRevision(bootstrap.headNativeRevision, "bootstrap.headNativeRevision");
    }
    this.writable = bootstrap.writable;
    safeSequence(bootstrap.headSequence, "bootstrap headSequence");
    safeSequence(bootstrap.minimumReplaySequence, "bootstrap minimumReplaySequence");
    if (bootstrap.minimumReplaySequence > bootstrap.headSequence + 1) {
      throw invalidBootstrap("minimum replay sequence exceeds the durable head");
    }
    // Bootstrap is the authoritative barrier for this new stream epoch and
    // may legitimately move backward during recovery.
    this.headSequence = bootstrap.headSequence;

    const mustReplace =
      this.requireSnapshot ||
      bootstrap.resyncRequired ||
      !this.replica ||
      this.cursor > bootstrap.headSequence ||
      this.cursor + 1 < bootstrap.minimumReplaySequence;
    const newerSnapshot = bootstrap.snapshot !== null && bootstrap.snapshot.sequence > this.cursor;
    if (mustReplace || newerSnapshot) {
      if (!bootstrap.snapshot) {
        throw invalidBootstrap("server required resync without a snapshot", true);
      }
      await this.replaceSnapshot(bootstrap.snapshot);
    }
    if (!this.replica) throw invalidBootstrap("bootstrap did not establish a snapshot", true);
    if (this.cursor > bootstrap.headSequence) {
      throw invalidBootstrap("local cursor is ahead of the durable artifact head", true);
    }

    this.requireSnapshot = false;
    await this.reconcileTo(bootstrap.headSequence, connection, signal, false);
    await this.replacePendingOverlay();
    requireStateHash(this.replica.stateHash, bootstrap.headStateHash, "bootstrap head barrier");
    if (bootstrap.modality === "spreadsheet") {
      requireFrontier(
        this.currentFrontier(),
        bootstrap.headCausalFrontier,
        "bootstrap head barrier",
      );
    } else {
      requireNativeRevisionEqual(
        this.currentNativeRevision(),
        bootstrap.headNativeRevision,
        "bootstrap head barrier",
      );
    }
    await connection.acknowledge({
      sequence: this.cursor,
      stateHash: this.replica.stateHash,
      signal,
    });
  }

  private replaceSnapshot(snapshot: EditableArtifactStoredReplica["snapshot"]): Promise<void> {
    return this.runCausalOperation(() => this.replaceSnapshotExclusive(snapshot));
  }

  private async replaceSnapshotExclusive(
    snapshot: EditableArtifactStoredReplica["snapshot"],
  ): Promise<void> {
    validateSnapshot(
      snapshot,
      this.artifactId,
      this.modality,
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
      SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION,
      this.modelSchemaVersion,
      this.maxSnapshotBytes,
    );
    await this.kernel.reset();
    const loaded = await this.kernel.loadSnapshot(snapshot);
    requireStateHash(loaded.stateHash, snapshot.stateHash, "snapshot");
    requireDigest(loaded.digest, snapshot.digest, "snapshot");
    const storedReplica: EditableArtifactStoredReplica = {
      artifactId: this.artifactId,
      modality: this.modality,
      snapshot: cloneSnapshot(snapshot),
      tail: [],
      cursor: snapshot.sequence,
      stateHash: snapshot.stateHash,
      updatedAt: this.scheduler.now(),
    };
    // Full replacement is one atomic storage generation swap and may move
    // backward during authoritative recovery. The pending WAL is separate.
    try {
      await this.storage.saveReplica(this.storageScope, storedReplica, this.retainedStorageHead);
    } catch (error) {
      if (error instanceof EditableArtifactStorageConflictError) {
        try {
          await this.reloadRetainedProjection();
          if (this.replica) return;
        } catch (reloadError) {
          throw invalidBootstrap(
            `could not adopt a concurrently retained artifact head: ${asError(reloadError).message}`,
            true,
          );
        }
        throw invalidBootstrap("concurrently retained artifact head disappeared", true);
      }
      throw storageError("failed to retain verified artifact snapshot", error);
    }
    this.retainedStorageHead = {
      cursor: storedReplica.cursor,
      stateHash: storedReplica.stateHash,
    };
    this.replica =
      storedReplica.snapshot.modality === "spreadsheet"
        ? {
            modality: "spreadsheet",
            snapshot: storedReplica.snapshot,
            cursor: storedReplica.cursor,
            stateHash: storedReplica.stateHash,
            updatedAt: storedReplica.updatedAt,
            causalFrontier: cloneFrontier(storedReplica.snapshot.causalFrontier),
          }
        : {
            modality: storedReplica.snapshot.modality,
            snapshot: storedReplica.snapshot,
            cursor: storedReplica.cursor,
            stateHash: storedReplica.stateHash,
            updatedAt: storedReplica.updatedAt,
            nativeRevision: storedReplica.snapshot.nativeRevision,
          };
    this.retainedTailTransactions = 0;
    this.cursor = snapshot.sequence;
    this.headSequence = Math.max(this.headSequence, snapshot.sequence);
    this.emit();
  }

  private async reconcileTo(
    target: number,
    connection: EditableArtifactLiveConnection,
    signal: AbortSignal,
    consumeHeadWatermark = true,
  ): Promise<void> {
    let replayThrough = safeSequence(target, "replay target");
    while (this.cursor < replayThrough) {
      const before = this.cursor;
      const page = await connection.replay({
        after: this.cursor,
        through: replayThrough,
        limit: this.replayPageSize,
        signal,
      });
      if (!page || typeof page !== "object") {
        throw invalidSequence("replay page must be an object");
      }
      if (page.artifactId !== this.artifactId) {
        throw invalidSequence("replay page belongs to another artifact");
      }
      if (!Array.isArray(page.transactions)) {
        throw invalidSequence("replay page transactions must be an array");
      }
      if (page.transactions.length > this.replayPageSize) {
        throw invalidSequence("replay page exceeds the negotiated transaction count");
      }
      safeSequence(page.headSequence, "replay headSequence");
      if (consumeHeadWatermark) replayThrough = Math.max(replayThrough, page.headSequence);
      this.headSequence = Math.max(this.headSequence, page.headSequence);
      let pageBytes = 0;
      for (const transaction of page.transactions) {
        validateCommittedTransaction(
          transaction,
          this.artifactId,
          this.modality,
          COMMITTED_TRANSACTION_PROTOCOL_VERSION,
          this.maxCommittedTransactionBytes,
        );
        pageBytes += estimateCommittedTransactionBytes(transaction);
        if (!Number.isSafeInteger(pageBytes) || pageBytes > this.maxReplayPageBytes) {
          throw invalidSequence("replay page exceeds the negotiated byte bound");
        }
      }
      for (const transaction of page.transactions) {
        if (transaction.endSequence <= this.cursor) continue;
        if (transaction.endSequence > replayThrough) {
          throw invalidSequence("replay returned a transaction beyond the requested target");
        }
        await this.applyCommitted(transaction);
      }
      if (this.cursor === before) {
        throw invalidSequence(
          `durable replay did not provide sequence ${this.cursor + 1} through ${target}`,
        );
      }
    }
  }

  private enqueueLive(epoch: number, message: EditableArtifactLiveMessage): void {
    if (epoch !== this.activeEpoch || this.abortController.signal.aborted) return;
    let bytes: number;
    try {
      validateLiveMessage(
        message,
        this.artifactId,
        this.modality,
        COMMITTED_TRANSACTION_PROTOCOL_VERSION,
        this.maxCommittedTransactionBytes,
      );
      bytes = estimateLiveMessageBytes(message);
    } catch (error) {
      this.processingFailure =
        error instanceof EditableArtifactSyncError
          ? error
          : invalidSequence(`invalid live message: ${asError(error).message}`);
      this.activeConnection?.close("protocol_error");
      return;
    }
    if (
      this.liveQueue.length + 1 > this.maxQueuedMessages ||
      this.queuedBytes + bytes > this.maxQueuedBytes
    ) {
      this.requestSnapshotResync("bounded live queue overflow");
      return;
    }
    this.liveQueue.push({ message, bytes });
    this.queuedBytes += bytes;
    this.emit();
    if (this.connectionReady) this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (!this.connectionReady || this.drainTask || this.liveQueue.length === 0) return;
    this.drainTask = this.drainLiveQueue()
      .catch((error: unknown) => {
        const failure = asError(error);
        this.processingFailure = failure;
        if (failure instanceof EditableArtifactSyncError && failure.requiresSnapshot) {
          this.requireSnapshot = true;
        }
        this.activeConnection?.close("client_reconcile_failed");
      })
      .finally(() => {
        this.drainTask = null;
        if (this.connectionReady && this.liveQueue.length > 0 && !this.processingFailure) {
          this.scheduleDrain();
        }
      });
  }

  private async drainLiveQueue(): Promise<void> {
    const connection = this.activeConnection;
    if (!connection) return;
    while (this.connectionReady && this.liveQueue.length > 0) {
      const queued = this.liveQueue.shift();
      if (!queued) break;
      this.queuedBytes -= queued.bytes;
      const message = queued.message;
      if (message.type === "resync_required") {
        this.requestSnapshotResync(message.reason, "resync_required");
        break;
      }
      if (message.type === "authorization") {
        this.writable = message.writable;
        if (message.writable) {
          if (
            this.lastError instanceof EditableArtifactSyncError &&
            this.lastError.code === "permission_changed"
          ) {
            this.lastError = null;
          }
          this.schedulePendingFlush();
        }
        this.emit();
        continue;
      }
      if (message.type === "head") {
        this.headSequence = Math.max(this.headSequence, message.headSequence);
        await this.reconcileTo(message.headSequence, connection, this.abortController.signal);
      } else {
        const transaction = message.transaction;
        this.headSequence = Math.max(this.headSequence, transaction.endSequence);
        if (transaction.startSequence > this.cursor + 1) {
          await this.reconcileTo(
            transaction.startSequence - 1,
            connection,
            this.abortController.signal,
          );
        }
        await this.applyCommitted(transaction);
      }
      this.emit();
    }
  }

  private async awaitDrain(): Promise<void> {
    while (this.drainTask) await this.drainTask;
  }

  private applyCommitted(transaction: EditableArtifactCommittedTransaction): Promise<void> {
    return this.runCausalOperation(() => this.applyCommittedExclusive(transaction));
  }

  private async applyCommittedExclusive(
    transaction: EditableArtifactCommittedTransaction,
  ): Promise<void> {
    const embeddedPending = validateCommittedTransaction(
      transaction,
      this.artifactId,
      this.modality,
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
      this.maxCommittedTransactionBytes,
    );
    if (embeddedPending) {
      const pending = this.pending.get(embeddedPending.clientTransactionId);
      if (
        pending?.requestHash === embeddedPending.requestHash &&
        equalBytes(pending.intentBytes, embeddedPending.intentBytes)
      ) {
        this.recordAcceptedMappingIdentity(transaction.transactionId, embeddedPending);
      }
    }
    if (transaction.endSequence <= this.cursor) {
      await this.settlePending(transaction, false);
      return;
    }
    if (transaction.startSequence !== this.cursor + 1) {
      throw invalidSequence(
        `expected committed sequence ${this.cursor + 1}, received ${transaction.startSequence}`,
      );
    }
    if (!this.replica)
      throw invalidBootstrap("cannot apply a transaction without a snapshot", true);
    requireStateHash(transaction.priorStateHash, this.replica.stateHash, "transaction prior state");
    const accepted = this.acceptedMappings.get(transaction.transactionId);
    const orderedPending = this.orderedPending();
    // OGACO carries the canonical mutation and resulting frontier, but not the
    // caller's client transaction id. The server deliberately sends those
    // committed bytes before mutationAccepted. Suppress an exact request-hash
    // match only from speculative replay so the same CRDT dot is not applied
    // twice; retain the WAL until the later authority mapping settles identity.
    const provisionalProjectionMatches =
      transaction.modality === "spreadsheet" && accepted === undefined
        ? orderedPending.filter((pending) => pending.requestHash === transaction.requestHash)
        : [];
    if (provisionalProjectionMatches.length > 1) {
      throw invalidSequence("multiple pending transactions share one committed request hash");
    }
    const provisionalProjectionMatch = provisionalProjectionMatches[0];
    const remainingPending = orderedPending.filter(
      (pending) =>
        (accepted === undefined ||
          pending.clientTransactionId !== accepted.clientTransactionId ||
          pending.requestHash !== accepted.requestHash) &&
        (provisionalProjectionMatch === undefined ||
          pending.clientTransactionId !== provisionalProjectionMatch.clientTransactionId ||
          pending.requestHash !== provisionalProjectionMatch.requestHash),
    );
    const updatedAt = this.scheduler.now();
    let applied: { stateHash: string };
    try {
      if (this.connectionReady) {
        const reconciled = await this.kernel.reconcileCommitted(transaction, remainingPending);
        this.setBlockedPending(reconciled.blockedPending);
        // Rebuild the Worker overlay over the same remaining set, minus what
        // was discarded, until nothing more is rejected, so its speculative
        // head matches the controller's.
        let blocked = reconciled.blockedPending;
        while (await this.discardRejectedPending(blocked)) {
          const projection = await this.kernel.replacePending(
            remainingPending.filter((pending) => this.pending.has(pending.clientTransactionId)),
          );
          this.setBlockedPending(projection.blockedPending);
          blocked = projection.blockedPending;
        }
        applied = reconciled;
      } else {
        applied = await this.kernel.applyRecovered(transaction);
      }
      requireStateHash(applied.stateHash, transaction.stateHash, "committed transaction");
    } catch (error) {
      await this.reloadRetainedProjection();
      throw error;
    }
    try {
      await this.storage.appendCommitted(this.storageScope, {
        artifactId: this.artifactId,
        expectedCursor: this.cursor,
        expectedStateHash: this.replica.stateHash,
        transaction: cloneCommitted(transaction),
        updatedAt,
      });
    } catch (error) {
      try {
        await this.reloadRetainedProjection();
      } catch (reloadError) {
        throw storageError("failed to reload retained artifact transaction state", reloadError);
      }
      if (error instanceof EditableArtifactStorageConflictError) {
        // Another tab may have already advanced or compacted the same verified
        // log. Its atomic retained head is authoritative for this browser
        // cache; adopt it instead of failing an otherwise healthy live stream.
        if (this.replica && this.cursor >= transaction.endSequence) {
          await this.settlePending(transaction, false);
          const connection = this.activeConnection;
          if (connection) {
            await connection.acknowledge({
              sequence: this.cursor,
              stateHash: this.replica.stateHash,
              signal: this.abortController.signal,
            });
          }
          this.emit();
          this.rotateReplicaConnectionIfNeeded();
          return;
        }
        throw invalidSequence(
          "retained artifact head changed without covering the live transaction",
        );
      }
      throw storageError("failed to retain committed artifact transaction", error);
    }

    this.replica.cursor = transaction.endSequence;
    this.replica.stateHash = transaction.stateHash;
    this.replica.updatedAt = updatedAt;
    if (transaction.modality === "spreadsheet") {
      if (this.replica.modality !== "spreadsheet") {
        throw invalidSequence("spreadsheet transaction reached a serialized replica");
      }
      this.replica.causalFrontier = cloneFrontier(transaction.causalFrontier);
    } else {
      if (this.replica.modality !== transaction.modality) {
        throw invalidSequence("serialized transaction modality does not match the replica");
      }
      this.replica.nativeRevision = transaction.nativeRevision;
    }
    this.retainedTailTransactions += 1;
    this.cursor = transaction.endSequence;
    this.retainedStorageHead = {
      cursor: transaction.endSequence,
      stateHash: transaction.stateHash,
    };
    this.headSequence = Math.max(this.headSequence, transaction.endSequence);
    await this.settlePending(transaction, this.connectionReady);
    const connection = this.activeConnection;
    if (connection) {
      await connection.acknowledge({
        sequence: transaction.endSequence,
        stateHash: transaction.stateHash,
        signal: this.abortController.signal,
      });
    }
    if (this.retainedTailTransactions > this.maxStoredTailTransactions) {
      this.requestSnapshotResync("retained operation tail exceeded its bound", "resync_required");
    }
    this.emit();
    this.rotateReplicaConnectionIfNeeded();
  }

  private async reloadRetainedProjection(): Promise<void> {
    const stored = await this.storage.loadReplica(this.storageScope);
    if (!stored) {
      await this.kernel.reset();
      this.replica = null;
      this.retainedTailTransactions = 0;
      this.cursor = 0;
      this.headSequence = 0;
      this.retainedStorageHead = null;
      this.requireSnapshot = true;
      return;
    }
    this.retainedStorageHead = { cursor: stored.cursor, stateHash: stored.stateHash };
    await this.restoreReplica(stored);
    await this.replacePendingOverlay();
  }

  private async settlePending(
    transaction: EditableArtifactCommittedTransaction,
    overlayAlreadyReconciled: boolean,
  ): Promise<void> {
    const accepted = this.acceptedMappings.get(transaction.transactionId);
    if (!accepted || accepted.requestHash !== transaction.requestHash) return;
    const pending = this.pending.get(accepted.clientTransactionId);
    if (!pending || pending.requestHash !== accepted.requestHash) return;
    await this.storage.deletePending(this.storageScope, accepted.clientTransactionId);
    this.pending.delete(accepted.clientTransactionId);
    this.acceptedMappings.delete(transaction.transactionId);
    if (pending.replicaId === this.writerReplicaId) {
      this.lastLocalTransactionId = pending.clientTransactionId;
      this.lastLocalReplicaCounter = Math.max(this.lastLocalReplicaCounter, pending.replicaCounter);
    }
    this.submittedEpoch.delete(accepted.clientTransactionId);
    this.submitBlockedPending.delete(accepted.clientTransactionId);
    if (!overlayAlreadyReconciled) await this.replacePendingOverlay();
    this.emit();
    this.rotateReplicaConnectionIfNeeded();
    if (this.state === "live") this.schedulePendingFlush();
  }

  private schedulePendingFlush(): void {
    if (
      this.flushTask ||
      this.state !== "live" ||
      !this.writable ||
      !this.activeTicket ||
      !this.activeConnection ||
      this.pending.size === 0
    ) {
      return;
    }
    const epoch = this.activeEpoch;
    const connection = this.activeConnection;
    let task!: Promise<void>;
    task = this.flushPending()
      .catch((error: unknown) => {
        if (epoch !== this.activeEpoch || connection !== this.activeConnection) return;
        const failure = asError(error);
        this.lastError = failure;
        this.processingFailure = failure;
        connection.close(
          isRetryableFailure(failure) ? "pending_outcome_unknown" : "pending_rejected",
        );
      })
      .finally(() => {
        this.flushTasks.delete(task);
        if (this.flushTask !== task) return;
        this.flushTask = null;
        if (this.state === "live" && !this.lastError && this.hasSubmittablePending()) {
          this.schedulePendingFlush();
        }
      });
    this.flushTask = task;
    this.flushTasks.add(task);
  }

  private async flushPending(): Promise<void> {
    const ticket = this.activeTicket;
    const connection = this.activeConnection;
    if (!ticket || !connection) return;
    const epoch = this.activeEpoch;
    const batch = this.orderedPending();
    for (const transaction of batch) {
      if (this.state !== "live" || ticket !== this.activeTicket || epoch !== this.activeEpoch)
        return;
      if (transaction.replicaId !== ticket.replicaId) continue;
      if (
        transaction.previousLocalTransactionId &&
        this.pending.has(transaction.previousLocalTransactionId)
      ) {
        continue;
      }
      if (this.pendingIsBlocked(transaction.clientTransactionId)) continue;
      if (this.submittedEpoch.get(transaction.clientTransactionId) === epoch) continue;
      this.submittedEpoch.set(transaction.clientTransactionId, epoch);
      let receipt: EditableArtifactSubmitReceipt;
      try {
        receipt = await connection.submit({
          transaction: clonePending(transaction),
          signal: this.abortController.signal,
        });
      } catch (error) {
        if (
          ticket !== this.activeTicket ||
          connection !== this.activeConnection ||
          epoch !== this.activeEpoch
        ) {
          return;
        }
        const failure = asError(error);
        const code = errorCode(failure);
        if (code === "permission_changed") {
          this.submittedEpoch.delete(transaction.clientTransactionId);
          this.writable = false;
          this.lastError = new EditableArtifactSyncError("permission_changed", failure.message);
          this.emit();
          return;
        }
        if (isRetryableFailure(failure)) throw failure;
        if (code === "closed" || code === "stale_epoch") throw transientError(failure);
        this.submittedEpoch.delete(transaction.clientTransactionId);
        const blockedCode = boundedNonEmpty(
          code ?? "submit_rejected",
          "submit rejection code",
          MAX_IDENTIFIER_BYTES,
        );
        this.submitBlockedPending.set(transaction.clientTransactionId, {
          clientTransactionId: transaction.clientTransactionId,
          code: blockedCode,
        });
        this.emit();
        this.rotateReplicaConnectionIfNeeded();
        continue;
      }
      if (
        ticket !== this.activeTicket ||
        connection !== this.activeConnection ||
        epoch !== this.activeEpoch
      )
        return;
      if (
        !receipt ||
        typeof receipt !== "object" ||
        !receipt.committed ||
        typeof receipt.committed !== "object" ||
        receipt.artifactId !== this.artifactId ||
        receipt.clientTransactionId !== transaction.clientTransactionId ||
        receipt.requestHash !== transaction.requestHash ||
        receipt.committed.artifactId !== this.artifactId ||
        receipt.committed.transactionId !== receipt.transactionId ||
        receipt.committed.requestHash !== transaction.requestHash
      ) {
        throw invalidSequence("submit receipt identity does not match the pending transaction");
      }
      validateCommittedTransaction(
        receipt.committed,
        this.artifactId,
        this.modality,
        COMMITTED_TRANSACTION_PROTOCOL_VERSION,
        this.maxCommittedTransactionBytes,
      );
      this.recordAcceptedMapping(receipt);
      this.enqueueLive(epoch, {
        type: "transaction.committed",
        transaction: receipt.committed,
      });
    }
  }

  private recordAcceptedMapping(receipt: EditableArtifactSubmitReceipt): void {
    this.recordAcceptedMappingIdentity(receipt.transactionId, {
      clientTransactionId: receipt.clientTransactionId,
      requestHash: receipt.requestHash,
    });
  }

  private recordAcceptedMappingIdentity(
    transactionId: string,
    next: Readonly<{ clientTransactionId: string; requestHash: string }>,
  ): void {
    const existing = this.acceptedMappings.get(transactionId);
    if (
      existing &&
      (existing.clientTransactionId !== next.clientTransactionId ||
        existing.requestHash !== next.requestHash)
    ) {
      throw invalidSequence("authority reused a committed transaction id for another request");
    }
    this.acceptedMappings.set(transactionId, Object.freeze({ ...next }));
  }

  private requestSnapshotResync(
    reason: string,
    code: "queue_overflow" | "resync_required" = "queue_overflow",
  ): void {
    this.resyncRevision += 1;
    this.requireSnapshot = true;
    this.lastError = new EditableArtifactSyncError(code, reason, {
      retryable: true,
      requiresSnapshot: true,
    });
    this.clearLiveQueue();
    this.activeConnection?.close("resync_required");
    this.emit();
  }

  private clearLiveQueue(): void {
    this.liveQueue.length = 0;
    this.queuedBytes = 0;
    this.emit();
  }

  private validateTicket(ticket: EditableArtifactSyncTicket, expectedReplicaId: string): void {
    if (ticket.artifactId !== this.artifactId) {
      throw new EditableArtifactSyncError(
        "unsupported_protocol",
        "sync ticket belongs to another artifact",
      );
    }
    if (ticket.modality !== this.modality) {
      throw new EditableArtifactSyncError(
        "unsupported_protocol",
        "sync ticket modality does not match the controller",
      );
    }
    if (ticket.replicaId !== expectedReplicaId) {
      throw new EditableArtifactSyncError(
        "unsupported_protocol",
        "sync ticket is not bound to the requested writer replica",
      );
    }
    this.requireLiveProtocol(ticket.protocolVersion);
    boundedNonEmpty(ticket.token, "ticket.token", MAX_TICKET_BYTES);
    const expiresAt = Date.parse(ticket.expiresAt);
    if (!Number.isFinite(expiresAt)) {
      throw invalidBootstrap("sync ticket has an invalid expiry");
    }
    if (expiresAt <= this.scheduler.now() + this.minTicketTtlMs) {
      throw transientError(new TypeError("sync ticket is expired or too close to expiry"));
    }
  }

  private orderedPending(): EditableArtifactPendingTransaction[] {
    return orderPendingTransactions([...this.pending.values()]);
  }

  private hasSubmittablePending(): boolean {
    const activeReplicaId = this.activeTicket?.replicaId;
    return this.orderedPending().some(
      (transaction) =>
        transaction.replicaId === activeReplicaId &&
        this.submittedEpoch.get(transaction.clientTransactionId) !== this.activeEpoch &&
        !this.pendingIsBlocked(transaction.clientTransactionId) &&
        (!transaction.previousLocalTransactionId ||
          !this.pending.has(transaction.previousLocalTransactionId)),
    );
  }

  private pendingBytes(): number {
    let bytes = 0;
    for (const transaction of this.pending.values()) {
      bytes += transaction.commandBytes.byteLength + transaction.intentBytes.byteLength;
      if (!Number.isSafeInteger(bytes)) return Number.POSITIVE_INFINITY;
    }
    return bytes;
  }

  private currentFrontier(): EditableArtifactCausalFrontier {
    if (this.replica === null) return [];
    if (this.replica.modality !== "spreadsheet") {
      throw new TypeError("serialized artifacts do not have a causal frontier");
    }
    return this.replica.causalFrontier;
  }

  private currentNativeRevision(): number {
    if (this.replica === null || this.replica.modality === "spreadsheet") {
      throw new TypeError("spreadsheet artifacts do not have a native revision");
    }
    return this.replica.nativeRevision;
  }

  private desiredConnectionReplicaId(): string {
    return (
      this.orderedPending().find(
        (transaction) =>
          !this.pendingIsBlocked(transaction.clientTransactionId) &&
          (!transaction.previousLocalTransactionId ||
            !this.pending.has(transaction.previousLocalTransactionId)),
      )?.replicaId ?? this.writerReplicaId
    );
  }

  private rotateReplicaConnectionIfNeeded(): void {
    const ticket = this.activeTicket;
    if (!ticket || ticket.replicaId === this.desiredConnectionReplicaId()) return;
    this.activeConnection?.close("replica_changed");
  }

  private async replacePendingOverlay(): Promise<void> {
    for (;;) {
      const projection = await this.kernel.replacePending(this.orderedPending());
      this.setBlockedPending(projection.blockedPending);
      if (!(await this.discardRejectedPending(projection.blockedPending))) return;
    }
  }

  /**
   * A serialized intent that the kernel rejects over its own authored head can
   * never commit anywhere (the server replays it with the same kernel). Remove
   * it, and local successors authored on top of it, from the WAL so one invalid
   * edit cannot block authoring or reopening the artifact forever. Returns true
   * when something was discarded and the overlay must be rebuilt.
   */
  private async discardRejectedPending(
    blocked: readonly EditableArtifactBlockedPending[],
  ): Promise<boolean> {
    if (this.modality === "spreadsheet") return false;
    const rejected = new Set(
      blocked
        .filter((entry) => entry.code === EDITABLE_ARTIFACT_COMMAND_REJECTED)
        .map((entry) => entry.clientTransactionId),
    );
    if (rejected.size === 0) return false;
    const discarded = new Set<string>();
    let earliestOwn: EditableArtifactPendingTransaction | null = null;
    for (const transaction of this.orderedPending()) {
      const predecessor = transaction.previousLocalTransactionId;
      if (
        !rejected.has(transaction.clientTransactionId) &&
        !(predecessor !== null && discarded.has(predecessor))
      ) {
        continue;
      }
      discarded.add(transaction.clientTransactionId);
      if (
        transaction.replicaId === this.writerReplicaId &&
        (earliestOwn === null || transaction.replicaCounter < earliestOwn.replicaCounter)
      ) {
        earliestOwn = transaction;
      }
    }
    for (const clientTransactionId of discarded) {
      await this.storage.deletePending(this.storageScope, clientTransactionId);
      this.pending.delete(clientTransactionId);
      this.submittedEpoch.delete(clientTransactionId);
      this.submitBlockedPending.delete(clientTransactionId);
    }
    if (earliestOwn !== null) {
      // The server requires contiguous writer counters; the discarded intents
      // were never committed, so the next edit continues from their predecessor.
      this.lastLocalTransactionId = earliestOwn.previousLocalTransactionId;
      this.lastLocalReplicaCounter = earliestOwn.replicaCounter - 1;
    }
    this.blockedPending = this.blockedPending.filter((entry) =>
      this.pending.has(entry.clientTransactionId),
    );
    this.emit();
    return true;
  }

  private pendingIsBlocked(clientTransactionId: string): boolean {
    const blockedIds = new Set([
      ...this.blockedPending.map((blocked) => blocked.clientTransactionId),
      ...this.submitBlockedPending.keys(),
    ]);
    let current = this.pending.get(clientTransactionId);
    const visited = new Set<string>();
    while (current) {
      if (blockedIds.has(current.clientTransactionId)) return true;
      const predecessor = current.previousLocalTransactionId;
      if (!predecessor || visited.has(predecessor)) return false;
      visited.add(predecessor);
      current = this.pending.get(predecessor);
    }
    return false;
  }

  private setBlockedPending(values: readonly EditableArtifactBlockedPending[]): void {
    const seen = new Set<string>();
    this.blockedPending = values.map((value) => {
      requireClientTransactionId(value.clientTransactionId, "blocked clientTransactionId");
      boundedNonEmpty(value.code, "blocked code", MAX_IDENTIFIER_BYTES);
      if (!this.pending.has(value.clientTransactionId) || seen.has(value.clientTransactionId)) {
        throw new TypeError("worker returned an invalid blocked pending identity");
      }
      seen.add(value.clientTransactionId);
      return { ...value };
    });
    this.emit();
  }

  private allBlockedPending(): EditableArtifactBlockedPending[] {
    const byId = new Map<string, EditableArtifactBlockedPending>();
    for (const blocked of this.blockedPending) {
      byId.set(blocked.clientTransactionId, { ...blocked });
    }
    for (const blocked of this.submitBlockedPending.values()) {
      byId.set(blocked.clientTransactionId, { ...blocked });
    }
    return [...byId.values()].sort((left, right) =>
      compareCodeUnits(left.clientTransactionId, right.clientTransactionId),
    );
  }

  private requireLiveProtocol(actual: number): void {
    if (actual !== EDITABLE_ARTIFACT_LIVE_WIRE_VERSION) {
      throw new EditableArtifactSyncError(
        "unsupported_protocol",
        `live protocol ${actual} is incompatible with ${EDITABLE_ARTIFACT_LIVE_WIRE_VERSION}`,
      );
    }
  }

  private setState(state: EditableArtifactSyncState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit();
  }

  private emit(): void {
    const view = this.getView();
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch {
        // Observers cannot own transport or kernel lifecycle.
      }
    }
  }

  private resolveLiveWaiters(): void {
    for (const waiter of this.liveWaiters) waiter.resolve();
    this.liveWaiters.clear();
  }

  private rejectLiveWaiters(error: Error): void {
    for (const waiter of this.liveWaiters) waiter.reject(error);
    this.liveWaiters.clear();
  }

  private reportOpenFailure(error: unknown): void {
    const event = classifyEditableArtifactOpenFailure(error);
    if (event === null || this.onOpenFailure === undefined) return;
    try {
      this.onOpenFailure(event);
    } catch {
      // Observability must never change recovery or availability behavior.
    }
  }

  private fail(error: Error): void {
    this.lastError = error;
    this.setState("failed");
    this.rejectLiveWaiters(error);
    this.activeConnection?.close("client_failed");
  }
}
