import { EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION } from "@opengeni/contracts/editable-artifact-serialized-commit";
import {
  EditableArtifactCausalChainError,
  EditableArtifactCausalFutureError,
  EditableArtifactForbiddenError,
  EditableArtifactIdempotencyConflictError,
  EditableArtifactInvalidRequestError,
  EditableArtifactKernelContractError,
  EditableArtifactNotEditableError,
  EditableArtifactNotFoundError,
  EditableArtifactRetryableConflictError,
  EditableArtifactSnapshotConflictError,
  EditableArtifactStaleBaseError,
  EditableArtifactUndoTargetError,
} from "./errors";
import { hashEditableArtifactCreateRequest, hashEditableArtifactImportRequest } from "./hash";
import type {
  AuthoritativeEditableArtifactKernelPort,
  EditableArtifactAuthorizationPort,
  EditableArtifactClockPort,
  EditableArtifactCommitAuthorizer,
  EditableArtifactCompactionPort,
  EditableArtifactGenesisPort,
  EditableArtifactKernelState,
  EditableArtifactMutationIntentCodecPort,
  EditableArtifactSnapshotVerifierPort,
  EditableArtifactStableIdFactoryPort,
  EditableArtifactStorePort,
} from "./ports";
import {
  serializedBasisNativeRevision,
  validateIntentCommands,
  validateKernelResult,
  validateSerializedKernelResult,
  validateSerializedPredecessor,
} from "./service-kernel-validation";
import {
  normalizeBoundaryContext,
  normalizeMutationIntent,
  normalizeTransactionEnvelope,
} from "./service-requests";
import {
  normalizeCreateRequest,
  normalizeImportRequest,
  sameSnapshotRequest,
  validateSnapshotRequest,
} from "./service-snapshots";
import { EditableArtifactSnapshotVerificationError } from "./snapshot-verifier";
import {
  type ApplyEditableArtifactTransactionRequest,
  type ApplyEditableArtifactTransactionResult,
  type CreateEditableArtifactRequest,
  type CreateEditableArtifactResult,
  type EditableArtifact,
  type EditableArtifactActor,
  type EditableArtifactClientTransactionId,
  type EditableArtifactLiveOutboxRecord,
  type EditableArtifactOperationRecord,
  type EditableArtifactPermission,
  type EditableArtifactReceipt,
  type EditableArtifactScope,
  type EditableArtifactSerializedCommittedTransactionRecord,
  type EditableArtifactSerializedReceipt,
  type EditableArtifactSnapshotMetadata,
  type EditableArtifactSpreadsheetCommittedTransactionRecord,
  type EditableArtifactSpreadsheetReceipt,
  type ImportEditableArtifactRequest,
  type PublishEditableArtifactSnapshotRequest,
  type ValidatedEditableArtifactMutationIntent,
  assertNonnegativeSafeInteger,
  assertPositiveSafeInteger,
  causalCounter,
  causalFrontierDominates,
  causalFrontiersEqual,
  editableArtifactActorKey,
  editableArtifactCausalFrontier,
  editableArtifactClientTransactionId,
  editableArtifactId,
  editableArtifactOutboxId,
  editableArtifactReceiptId,
  editableArtifactScope,
  editableArtifactSnapshotId,
  editableArtifactTransactionId,
  mergeCausalFrontiers,
  validateEditableArtifactActor,
} from "./types";

export {
  EDITABLE_ARTIFACT_MAX_OPERATIONS_PER_TRANSACTION,
  EDITABLE_ARTIFACT_MAX_OPERATION_BYTES_PER_TRANSACTION,
  EDITABLE_ARTIFACT_MAX_COMMITTED_TRANSACTION_BYTES,
  EDITABLE_ARTIFACT_OPERATION_PROTOCOL_VERSION,
} from "./service-kernel-validation";
export {
  EDITABLE_ARTIFACT_MAX_UNDO_TARGETS_PER_TRANSACTION,
  EDITABLE_ARTIFACT_MAX_COMMAND_BYTES_PER_TRANSACTION,
  EDITABLE_ARTIFACT_MAX_INTENT_BYTES_PER_TRANSACTION,
} from "./service-requests";

export const EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS = 4;

export const EDITABLE_ARTIFACT_READ_BATCH_LIMIT = 8;

/** Compact well before hard replay ceilings so one maximum transaction cannot cross them. */
export const EDITABLE_ARTIFACT_COMPACTION_TRANSACTION_THRESHOLD = 1_024;

export const EDITABLE_ARTIFACT_COMPACTION_BYTE_THRESHOLD = 16 * 1024 * 1024;

export type EditableArtifactServiceDependencies = Readonly<{
  authorization: EditableArtifactAuthorizationPort;
  kernel: AuthoritativeEditableArtifactKernelPort;
  store: EditableArtifactStorePort;
  intentCodec: EditableArtifactMutationIntentCodecPort;
  clock: EditableArtifactClockPort;
  ids: EditableArtifactStableIdFactoryPort;
  snapshotVerifier: EditableArtifactSnapshotVerifierPort;
  genesis: EditableArtifactGenesisPort;
  compaction?: EditableArtifactCompactionPort;
}>;

export class EditableArtifactService {
  private readonly inFlightCreations = new Map<
    string,
    Readonly<{
      requestHash: EditableArtifactReceipt["requestHash"];
      promise: Promise<CreateEditableArtifactResult>;
    }>
  >();
  private readonly inFlightTransactions = new Map<
    string,
    Readonly<{
      requestHash: EditableArtifactReceipt["requestHash"];
      promise: Promise<ApplyEditableArtifactTransactionResult>;
    }>
  >();
  private readonly inFlightImports = new Map<
    string,
    Readonly<{
      requestHash: EditableArtifactReceipt["requestHash"];
      promise: Promise<CreateEditableArtifactResult>;
    }>
  >();
  private readonly inFlightCompactions = new Map<
    string,
    Promise<EditableArtifactSnapshotMetadata>
  >();

  constructor(private readonly dependencies: EditableArtifactServiceDependencies) {}

  async createArtifact(input: {
    scope: EditableArtifactScope;
    actor: EditableArtifactActor;
    request: CreateEditableArtifactRequest;
    signal?: AbortSignal;
  }): Promise<CreateEditableArtifactResult> {
    const scope = editableArtifactScope(input.scope);
    validateEditableArtifactActor(input.actor);
    const actor: EditableArtifactActor = Object.freeze({ ...input.actor });
    const request = normalizeCreateRequest(input.request);
    const requestHash = hashEditableArtifactCreateRequest(request);
    const authorityKey = editableArtifactActorKey(actor);
    const inFlightKey = creationInFlightKey(scope, "create", authorityKey, request.idempotencyKey);
    for (;;) {
      const inFlight = this.inFlightCreations.get(inFlightKey);
      if (inFlight) {
        if (inFlight.requestHash === requestHash) {
          const result = await inFlight.promise;
          return copyCreateResult(result, true);
        }
        try {
          await inFlight.promise;
        } catch {
          continue;
        }
        throw new EditableArtifactIdempotencyConflictError();
      }
      const promise = this.createArtifactOptimistically({
        scope,
        actor,
        authorityKey,
        request,
        requestHash,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      this.inFlightCreations.set(inFlightKey, { requestHash, promise });
      try {
        return await promise;
      } finally {
        if (this.inFlightCreations.get(inFlightKey)?.promise === promise) {
          this.inFlightCreations.delete(inFlightKey);
        }
      }
    }
  }

  private async createArtifactOptimistically(input: {
    scope: EditableArtifactScope;
    actor: EditableArtifactActor;
    authorityKey: string;
    request: CreateEditableArtifactRequest;
    requestHash: EditableArtifactReceipt["requestHash"];
    signal?: AbortSignal;
  }): Promise<CreateEditableArtifactResult> {
    const { scope, actor, authorityKey, request, requestHash } = input;
    const artifactId = editableArtifactId(this.dependencies.ids.next("artifact"));
    let authorizationRevision = await this.requirePermission({
      scope,
      artifactId,
      actor,
      permission: "create",
    });
    const existing = await this.dependencies.store.findArtifactCreation(
      scope,
      "create",
      authorityKey,
      request.idempotencyKey,
    );
    if (existing) {
      if (existing.creationReceipt.requestHash !== requestHash) {
        throw new EditableArtifactIdempotencyConflictError();
      }
      return copyCreateResult(existing, true);
    }
    const snapshotId = editableArtifactSnapshotId(this.dependencies.ids.next("snapshot"));
    const candidate = validateSnapshotRequest(
      await this.dependencies.genesis.prepare({
        scope,
        artifactId,
        snapshotId,
        modality: request.modality,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    );
    if (
      candidate.snapshotId !== snapshotId ||
      candidate.modality !== request.modality ||
      candidate.coveredHeadSequence !== 0 ||
      (candidate.modality === "spreadsheet" && candidate.coveredCausalFrontier.length !== 0)
    ) {
      throw new EditableArtifactKernelContractError(
        "Genesis snapshot must use its assigned identity and empty modality boundary",
      );
    }
    await this.dependencies.snapshotVerifier.verify({
      scope,
      artifactId,
      actor,
      snapshot: candidate,
    });
    const publishedAt = canonicalNow(this.dependencies.clock);
    if (Date.parse(candidate.verifiedAt) > Date.parse(publishedAt)) {
      throw new EditableArtifactSnapshotConflictError(
        "Snapshot verification time cannot be after publication",
      );
    }
    const genesisSnapshot: EditableArtifactSnapshotMetadata = Object.freeze({
      ...candidate,
      scope,
      artifactId,
      publishedAt,
    });
    const receiptId = editableArtifactReceiptId(this.dependencies.ids.next("receipt"));
    const outbox = snapshotOutboxRecord(
      editableArtifactOutboxId(this.dependencies.ids.next("outbox")),
      genesisSnapshot,
    );
    for (let attempt = 1; attempt <= EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const outcome = await this.dependencies.store.createArtifact({
        scope,
        artifactId,
        authorizationActor: actor,
        receiptId,
        authorityKey,
        idempotencyKey: request.idempotencyKey,
        requestHash,
        operationKind: "create",
        expectedScopeAuthorizationRevision: authorizationRevision,
        initialArtifactAuthorizationRevision: authorizationRevision,
        modality: request.modality,
        title: request.title,
        createdBySubjectId: actor.subjectId,
        ...(request.audience ? { audience: request.audience } : {}),
        genesisSnapshot,
        outbox,
      });
      if (outcome.kind === "result") return outcome.value;
      authorizationRevision = await this.requirePermission({
        scope,
        artifactId,
        actor,
        permission: "create",
      });
    }
    throw new EditableArtifactRetryableConflictError();
  }

  /**
   * Publishes one verified Office import as the sequence-zero durable state.
   * The caller may name immutable source/snapshot objects, but neither becomes
   * authority until the native snapshot verifier and atomic store commit pass.
   */
  async importArtifact(input: {
    scope: EditableArtifactScope;
    actor: EditableArtifactActor;
    request: ImportEditableArtifactRequest;
    signal?: AbortSignal;
  }): Promise<CreateEditableArtifactResult> {
    const scope = editableArtifactScope(input.scope);
    validateEditableArtifactActor(input.actor);
    const actor: EditableArtifactActor = Object.freeze({ ...input.actor });
    const request = normalizeImportRequest(input.request);
    const requestHash = hashEditableArtifactImportRequest(request);
    const authorityKey = editableArtifactActorKey(actor);
    const inFlightKey = creationInFlightKey(scope, "import", authorityKey, request.idempotencyKey);
    for (;;) {
      const inFlight = this.inFlightImports.get(inFlightKey);
      if (inFlight) {
        if (inFlight.requestHash === requestHash) {
          return copyCreateResult(await inFlight.promise, true);
        }
        try {
          await inFlight.promise;
        } catch {
          continue;
        }
        throw new EditableArtifactIdempotencyConflictError();
      }
      const promise = this.importArtifactOptimistically({
        scope,
        actor,
        authorityKey,
        request,
        requestHash,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      this.inFlightImports.set(inFlightKey, { requestHash, promise });
      try {
        return await promise;
      } finally {
        if (this.inFlightImports.get(inFlightKey)?.promise === promise) {
          this.inFlightImports.delete(inFlightKey);
        }
      }
    }
  }

  private async importArtifactOptimistically(input: {
    scope: EditableArtifactScope;
    actor: EditableArtifactActor;
    authorityKey: string;
    request: ImportEditableArtifactRequest;
    requestHash: EditableArtifactReceipt["requestHash"];
    signal?: AbortSignal;
  }): Promise<CreateEditableArtifactResult> {
    const { scope, actor, authorityKey, request, requestHash } = input;
    const artifactId = editableArtifactId(this.dependencies.ids.next("artifact"));
    let authorizationRevision = await this.requirePermission({
      scope,
      artifactId,
      actor,
      permission: "import",
    });
    const existing = await this.dependencies.store.findArtifactCreation(
      scope,
      "import",
      authorityKey,
      request.idempotencyKey,
    );
    if (existing) {
      if (existing.creationReceipt.requestHash !== requestHash) {
        throw new EditableArtifactIdempotencyConflictError();
      }
      return copyCreateResult(existing, true);
    }
    const snapshotId = editableArtifactSnapshotId(this.dependencies.ids.next("snapshot"));
    const verifiedAt = canonicalNow(this.dependencies.clock);
    const candidate = validateSnapshotRequest({
      ...request.snapshot,
      snapshotId,
      verifiedAt,
    } as PublishEditableArtifactSnapshotRequest);
    if (candidate.modality !== request.modality || candidate.coveredHeadSequence !== 0) {
      throw new EditableArtifactKernelContractError(
        "Imported snapshot must use its assigned modality and sequence-zero boundary",
      );
    }
    await this.dependencies.snapshotVerifier.verify({
      scope,
      artifactId,
      actor,
      snapshot: candidate,
    });
    const publishedAt = canonicalNow(this.dependencies.clock);
    if (Date.parse(candidate.verifiedAt) > Date.parse(publishedAt)) {
      throw new EditableArtifactSnapshotConflictError(
        "Snapshot verification time cannot be after publication",
      );
    }
    const genesisSnapshot: EditableArtifactSnapshotMetadata = Object.freeze({
      ...candidate,
      scope,
      artifactId,
      publishedAt,
    });
    const receiptId = editableArtifactReceiptId(this.dependencies.ids.next("receipt"));
    const originalImport = Object.freeze({
      ...request.originalImport,
      blobRefId: this.dependencies.ids.next("blob"),
    });
    const outbox = snapshotOutboxRecord(
      editableArtifactOutboxId(this.dependencies.ids.next("outbox")),
      genesisSnapshot,
    );
    for (let attempt = 1; attempt <= EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const outcome = await this.dependencies.store.createArtifact({
        scope,
        artifactId,
        authorizationActor: actor,
        receiptId,
        authorityKey,
        idempotencyKey: request.idempotencyKey,
        requestHash,
        operationKind: "import",
        expectedScopeAuthorizationRevision: authorizationRevision,
        initialArtifactAuthorizationRevision: authorizationRevision,
        modality: request.modality,
        title: request.title,
        createdBySubjectId: actor.subjectId,
        ...(request.audience ? { audience: request.audience } : {}),
        genesisSnapshot,
        originalImport,
        outbox,
      });
      if (outcome.kind === "result") return outcome.value;
      authorizationRevision = await this.requirePermission({
        scope,
        artifactId,
        actor,
        permission: "import",
      });
    }
    throw new EditableArtifactRetryableConflictError();
  }

  async getArtifact(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
  }): Promise<EditableArtifact> {
    const context = normalizeBoundaryContext(input);
    const authorizationRevision = await this.requirePermission({
      ...context,
      permission: "read",
    });
    return this.readAuthorizedArtifact(
      context,
      authorizationRevision,
      EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS,
    );
  }

  /** Authorize every item normally; only the subsequent metadata reads are batched. */
  async getArtifacts(input: {
    scope: EditableArtifactScope;
    artifactIds: readonly EditableArtifact["id"][];
    actor: EditableArtifactActor;
  }): Promise<readonly PromiseSettledResult<EditableArtifact>[]> {
    if (input.artifactIds.length > EDITABLE_ARTIFACT_READ_BATCH_LIMIT) {
      throw new EditableArtifactInvalidRequestError("Artifact read batch is too large");
    }
    const contexts = input.artifactIds.map((artifactId) =>
      normalizeBoundaryContext({ ...input, artifactId }),
    );
    const readBatch = this.dependencies.store.readArtifactsAtAuthorizationRevisions;
    if (!readBatch) return Promise.allSettled(contexts.map((context) => this.getArtifact(context)));
    const revisions = await Promise.allSettled(
      contexts.map((context) => this.requirePermission({ ...context, permission: "read" })),
    );
    const authorized = contexts.flatMap((context, index) => {
      const revision = revisions[index]!;
      return revision.status === "fulfilled"
        ? [{ artifactId: context.artifactId, expectedAuthorizationRevision: revision.value }]
        : [];
    });
    // A denied item never reaches storage. Retain per-item errors for ordered callers.
    const outcomes = authorized.length
      ? await readBatch.call(this.dependencies.store, contexts[0]!.scope, authorized)
      : [];
    if (outcomes.length !== authorized.length)
      throw new Error("Artifact batch read returned mismatched results");
    let nextOutcome = 0;
    return Promise.allSettled(
      contexts.map(async (context, index) => {
        const revision = revisions[index]!;
        if (revision.status === "rejected") throw revision.reason;
        const outcome = outcomes[nextOutcome++]!;
        if (outcome.status === "rejected") throw outcome.reason;
        if (outcome.value.kind === "result") {
          if (!outcome.value.artifact) throw new EditableArtifactNotFoundError();
          return outcome.value.artifact;
        }
        // Reauthorize stale items individually, with the same total retry budget
        // as a single read. A peer's successful read is never retried or reused.
        const currentRevision = await this.requirePermission({ ...context, permission: "read" });
        return this.readAuthorizedArtifact(
          context,
          currentRevision,
          EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS - 1,
        );
      }),
    );
  }

  private async readAuthorizedArtifact(
    context: ReturnType<typeof normalizeBoundaryContext>,
    authorizationRevision: number,
    attempts: number,
  ): Promise<EditableArtifact> {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const outcome = await this.dependencies.store.readArtifactAtAuthorizationRevision(
        context.scope,
        context.artifactId,
        authorizationRevision,
      );
      if (outcome.kind === "result") {
        if (!outcome.artifact) throw new EditableArtifactNotFoundError();
        return outcome.artifact;
      }
      authorizationRevision = await this.requirePermission({
        ...context,
        permission: "read",
      });
    }
    throw new EditableArtifactRetryableConflictError();
  }

  /**
   * Resolve one actor-scoped durable mutation identity after an idempotency
   * collision. Normal edits do not pay this read; agent transports use it to
   * recover a committed receipt after a lost response without process state.
   */
  async findTransactionReceipt(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
    clientTransactionId: EditableArtifactClientTransactionId;
  }): Promise<EditableArtifactReceipt | null> {
    const context = normalizeBoundaryContext(input);
    await this.requirePermission({ ...context, permission: "edit" });
    const result = await this.dependencies.store.readTransactionBasis(
      context.scope,
      context.artifactId,
      {
        actorKey: editableArtifactActorKey(context.actor),
        clientTransactionId: editableArtifactClientTransactionId(input.clientTransactionId),
        previousLocalTransactionId: null,
        selectiveUndoOperationIds: Object.freeze([]),
      },
    );
    return result.kind === "existing" ? copyReceipt(result.receipt) : null;
  }

  /**
   * Returns one detached, internally consistent reconstruction basis for an
   * authorized current-head read. Inspection and compaction deliberately share
   * this store primitive so neither can observe a metadata/snapshot/tail mix.
   */
  async readCurrentKernelState(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
  }): Promise<EditableArtifactKernelState> {
    const context = normalizeBoundaryContext(input);
    let authorizationRevision = await this.requirePermission({
      ...context,
      permission: "read",
    });
    for (let attempt = 1; attempt <= EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const outcome = await this.dependencies.store.readCurrentKernelState(
        context.scope,
        context.artifactId,
        authorizationRevision,
      );
      if (outcome.kind === "basis") return outcome.state;
      authorizationRevision = await this.requirePermission({
        ...context,
        permission: "read",
      });
    }
    throw new EditableArtifactRetryableConflictError();
  }

  async applyTransaction(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
    request: ApplyEditableArtifactTransactionRequest;
    /** Authenticated backend authority, not part of the client mutation envelope. */
    authorizeCommit?: EditableArtifactCommitAuthorizer;
  }): Promise<ApplyEditableArtifactTransactionResult> {
    const context = normalizeBoundaryContext(input);
    const request = normalizeTransactionEnvelope(input.request);
    const authorizationRevision = await this.requirePermission({
      ...context,
      permission: "edit",
    });
    const intent = normalizeMutationIntent(
      await this.dependencies.intentCodec.decodeAndVerify({
        intentBytes: request.intentBytes.slice(),
        requestHash: request.requestHash,
      }),
    );
    if (intent.artifactId !== context.artifactId) {
      throw new EditableArtifactInvalidRequestError("Mutation intent is bound to another artifact");
    }
    if (intent.replicaId !== context.actor.replicaId) {
      throw new EditableArtifactInvalidRequestError(
        "Mutation intent is bound to another actor replica",
      );
    }
    const intentBytes = request.intentBytes.slice();
    const actorKey = editableArtifactActorKey(context.actor);
    // A source-bound caller must prove its own authority on commit/replay.
    // Sharing another caller's in-flight result would skip that proof.
    if (input.authorizeCommit) {
      return await this.applyTransactionOptimistically({
        context,
        actorKey,
        request,
        intent,
        intentBytes,
        authorizationRevision,
        authorizeCommit: input.authorizeCommit,
      });
    }
    const inFlightKey = transactionInFlightKey(
      context.scope,
      context.artifactId,
      actorKey,
      intent.clientTransactionId,
    );
    for (;;) {
      const inFlight = this.inFlightTransactions.get(inFlightKey);
      if (inFlight) {
        if (inFlight.requestHash === request.requestHash) {
          const result = await inFlight.promise;
          return Object.freeze({
            receipt: copyReceipt(result.receipt),
            replayed: true,
          });
        }
        // Serialize a conflicting reuse behind the current candidate. If the
        // first commits, the normal durable idempotency check rejects this hash;
        // if it fails, the second remains free to become authoritative. Looping
        // lets simultaneous conflicts coalesce behind their next exact hash.
        try {
          await inFlight.promise;
        } catch {
          // Deliberately continue; the conflicting request has its own outcome.
        }
        continue;
      }

      const promise = this.applyTransactionOptimistically({
        context,
        actorKey,
        request,
        intent,
        intentBytes,
        authorizationRevision,
      });
      this.inFlightTransactions.set(inFlightKey, {
        requestHash: request.requestHash,
        promise,
      });
      try {
        return await promise;
      } finally {
        if (this.inFlightTransactions.get(inFlightKey)?.promise === promise) {
          this.inFlightTransactions.delete(inFlightKey);
        }
      }
    }
  }

  private async applyTransactionOptimistically(input: {
    context: Readonly<{
      scope: EditableArtifactScope;
      artifactId: EditableArtifact["id"];
      actor: EditableArtifactActor;
    }>;
    actorKey: string;
    request: ApplyEditableArtifactTransactionRequest;
    intent: ValidatedEditableArtifactMutationIntent;
    intentBytes: Uint8Array;
    authorizationRevision: number;
    authorizeCommit?: EditableArtifactCommitAuthorizer;
  }): Promise<ApplyEditableArtifactTransactionResult> {
    const { context, actorKey, request, intent, intentBytes } = input;
    let authorizationRevision = input.authorizationRevision;
    for (let attempt = 1; attempt <= EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const basisRead = await this.dependencies.store.readTransactionBasis(
        context.scope,
        context.artifactId,
        {
          actorKey,
          clientTransactionId: intent.clientTransactionId,
          previousLocalTransactionId: intent.previousLocalTransactionId,
          selectiveUndoOperationIds: intent.selectiveUndoOperationIds,
          ...(input.authorizeCommit ? { authorizeCommit: input.authorizeCommit } : {}),
        },
      );
      if (basisRead.kind === "existing") {
        if (basisRead.receipt.requestHash !== request.requestHash) {
          throw new EditableArtifactIdempotencyConflictError();
        }
        return Object.freeze({
          receipt: copyReceipt(basisRead.receipt),
          replayed: true,
        });
      }
      const basis = basisRead;

      const artifact = basis.artifact;
      if (artifact.authorizationRevision !== authorizationRevision) {
        authorizationRevision = await this.requirePermission({
          ...context,
          permission: "edit",
        });
        continue;
      }
      if (
        request.expectedHead &&
        (artifact.headSequence !== request.expectedHead.sequence ||
          artifact.stateHash !== request.expectedHead.stateHash)
      ) {
        throw new EditableArtifactStaleBaseError();
      }
      if (artifact.lifecycle !== "active") {
        throw new EditableArtifactNotEditableError(artifact.lifecycle);
      }
      if (this.dependencies.compaction && shouldCompactKernelState(basis.kernelState)) {
        await this.compactCurrentHeadWithPermission(context, "edit");
        // Snapshot publication changes replay coverage but not the head. Read a
        // fresh detached basis so the kernel never replays the old long tail.
        continue;
      }
      validateIntentCommands(artifact, intent);

      if (artifact.modality !== "spreadsheet") {
        if (intent.observedHeadSequence !== artifact.headSequence) {
          throw new EditableArtifactStaleBaseError();
        }
        if (intent.causalBase.length !== 0 || intent.selectiveUndoOperationIds.length !== 0) {
          throw new EditableArtifactInvalidRequestError(
            "Serialized artifacts do not accept CRDT causality or selective undo",
          );
        }
        validateSerializedPredecessor(
          basis.predecessor,
          context.actor.replicaId,
          intent,
          artifact.modality,
        );
        if (
          basis.undoTargets.length !== 0 ||
          basis.kernelState.modality !== artifact.modality ||
          basis.kernelState.artifact.modality !== artifact.modality
        ) {
          throw new Error("Editable artifact store returned a cross-modality serialized basis");
        }
        const priorNativeRevision = serializedBasisNativeRevision(basis.kernelState, artifact);
        const kernelResult = await this.dependencies.kernel.applyTransaction({
          modality: artifact.modality,
          state: basis.kernelState,
          actor: context.actor,
          intent,
          requestHash: request.requestHash,
          intentBytes: intentBytes.slice(),
        });
        const serverTransactionId = editableArtifactTransactionId(
          this.dependencies.ids.next("transaction"),
        );
        let normalizedKernel: ReturnType<typeof validateSerializedKernelResult>;
        try {
          normalizedKernel = validateSerializedKernelResult({
            artifact,
            intent,
            intentBytes,
            requestHash: request.requestHash,
            serverTransactionId,
            priorNativeRevision,
            result: kernelResult,
          });
        } catch (error) {
          if (error instanceof EditableArtifactKernelContractError) throw error;
          throw new EditableArtifactKernelContractError(
            `Authoritative kernel returned malformed serialized data: ${
              error instanceof Error ? error.message : "unknown contract error"
            }`,
          );
        }
        const committedAt = canonicalNow(this.dependencies.clock);
        const sequence = artifact.headSequence + 1;
        assertPositiveSafeInteger(sequence, "serialized resulting head sequence");
        const committedTransaction: EditableArtifactSerializedCommittedTransactionRecord =
          Object.freeze({
            scope: artifact.scope,
            artifactId: artifact.id,
            modality: artifact.modality,
            serverTransactionId,
            requestHash: request.requestHash,
            sequenceStart: sequence,
            sequenceEnd: sequence,
            priorStateHash: artifact.stateHash,
            stateHash: normalizedKernel.stateHash,
            commitProtocolVersion: EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
            priorNativeRevision,
            nativeRevision: normalizedKernel.nativeRevision,
            commandCount: normalizedKernel.commandCount,
            nativeReceiptBytes: normalizedKernel.nativeReceiptBytes.slice(),
            modelSchemaVersion: normalizedKernel.modelSchemaVersion,
            kernelVersion: normalizedKernel.kernelVersion,
            committedTransactionBytes: normalizedKernel.committedTransactionBytes.slice(),
            committedAt,
          });
        const receipt: EditableArtifactSerializedReceipt = Object.freeze({
          receiptId: editableArtifactReceiptId(this.dependencies.ids.next("receipt")),
          scope: artifact.scope,
          artifactId: artifact.id,
          modality: artifact.modality,
          serverTransactionId,
          clientTransactionId: intent.clientTransactionId,
          replicaId: context.actor.replicaId,
          replicaCounter: intent.replicaCounter,
          previousLocalTransactionId: intent.previousLocalTransactionId,
          requestHash: request.requestHash,
          intentBytes: intentBytes.slice(),
          actorKey,
          sequenceStart: sequence,
          sequenceEnd: sequence,
          priorStateHash: artifact.stateHash,
          stateHash: normalizedKernel.stateHash,
          intentEnvelopeVersion: intent.envelopeVersion,
          intentProtocolVersion: intent.protocolVersion,
          commandProtocolVersion: intent.commandProtocolVersion,
          kernelVersion: normalizedKernel.kernelVersion,
          modelSchemaVersion: normalizedKernel.modelSchemaVersion,
          commitProtocolVersion: EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
          priorNativeRevision,
          nativeRevision: normalizedKernel.nativeRevision,
          commandCount: normalizedKernel.commandCount,
          committedAt,
        });
        const outbox = transactionOutboxRecord(
          editableArtifactOutboxId(this.dependencies.ids.next("outbox")),
          receipt,
        );
        const commit = await this.dependencies.store.tryCommitAppliedTransaction({
          scope: context.scope,
          artifactId: context.artifactId,
          expectedLifecycle: "active",
          expectedAuthorizationRevision: authorizationRevision,
          authorizationActor: context.actor,
          ...(input.authorizeCommit ? { authorizeCommit: input.authorizeCommit } : {}),
          expectedHeadSequence: artifact.headSequence,
          actorKey,
          clientTransactionId: intent.clientTransactionId,
          requestHash: request.requestHash,
          expectedPredecessor: basis.predecessor
            ? {
                receiptId: basis.predecessor.receiptId,
                serverTransactionId: basis.predecessor.serverTransactionId,
                actorKey: basis.predecessor.actorKey,
                clientTransactionId: basis.predecessor.clientTransactionId,
                replicaId: basis.predecessor.replicaId,
                replicaCounter: basis.predecessor.replicaCounter,
              }
            : null,
          expectedUnclaimedUndoTargets: Object.freeze([]),
          serverTransactionId,
          receipt,
          committedTransaction,
          operations: Object.freeze([]),
          outbox,
        });
        if (commit.kind === "committed") {
          return Object.freeze({
            receipt: copyReceipt(commit.receipt),
            replayed: false,
          });
        }
        if (commit.kind === "replayed") {
          if (commit.receipt.requestHash !== request.requestHash) {
            throw new EditableArtifactIdempotencyConflictError();
          }
          return Object.freeze({
            receipt: copyReceipt(commit.receipt),
            replayed: true,
          });
        }
        // Re-read before any new kernel call. A changed serialized head fails
        // exact-base validation above instead of being merged or rebased.
        continue;
      }

      if (
        basis.kernelState.modality !== "spreadsheet" ||
        basis.kernelState.artifact.modality !== "spreadsheet"
      ) {
        throw new Error("Editable artifact store returned a cross-modality spreadsheet basis");
      }
      if (intent.observedHeadSequence > artifact.headSequence) {
        throw new EditableArtifactCausalFutureError();
      }
      if (!causalFrontierDominates(artifact.causalFrontier, intent.causalBase)) {
        throw new EditableArtifactCausalFutureError();
      }

      let resolvedCausalBase = intent.causalBase;
      if (intent.previousLocalTransactionId === null) {
        if (intent.replicaCounter !== 1) {
          throw new EditableArtifactCausalChainError(
            "Only a replica's first transaction may omit its local predecessor",
          );
        }
      } else {
        const predecessor = basis.predecessor;
        if (!predecessor) {
          throw new EditableArtifactCausalChainError(
            "Previous local transaction is not committed yet",
          );
        }
        if (
          predecessor.modality !== "spreadsheet" ||
          predecessor.replicaId !== context.actor.replicaId ||
          predecessor.replicaCounter + 1 !== intent.replicaCounter
        ) {
          throw new EditableArtifactCausalChainError(
            "Previous local transaction does not match this replica counter chain",
          );
        }
        resolvedCausalBase = mergeCausalFrontiers(
          intent.causalBase,
          predecessor.resolvedCausalBase,
          editableArtifactCausalFrontier([
            {
              replicaId: predecessor.replicaId,
              counter: predecessor.replicaCounter,
            },
          ]),
        );
      }
      if (
        intent.replicaCounter !==
        causalCounter(artifact.causalFrontier, context.actor.replicaId) + 1
      ) {
        throw new EditableArtifactCausalChainError(
          "Replica counter does not immediately advance the authoritative frontier",
        );
      }
      if (!causalFrontierDominates(artifact.causalFrontier, resolvedCausalBase)) {
        throw new EditableArtifactCausalFutureError();
      }

      if (basis.undoTargets.length !== intent.selectiveUndoOperationIds.length) {
        throw new Error("Editable artifact store returned a malformed transaction undo basis");
      }
      const resolvedUndoTargets: EditableArtifactOperationRecord[] = [];
      for (const [index, operationId] of intent.selectiveUndoOperationIds.entries()) {
        const undoBasis = basis.undoTargets[index];
        if (!undoBasis || undoBasis.operationId !== operationId) {
          throw new Error("Editable artifact store returned a malformed transaction undo basis");
        }
        const operation = undoBasis.operation;
        if (!operation) {
          throw new EditableArtifactUndoTargetError(`Unknown undo target: ${operationId}`);
        }
        if (operation.actorKey !== actorKey) {
          throw new EditableArtifactUndoTargetError(
            `Selective undo may target only operations authored by the same authority: ${operationId}`,
          );
        }
        if (undoBasis.claimedBy) {
          throw new EditableArtifactUndoTargetError(
            `Operation was already selectively undone: ${operationId}`,
          );
        }
        if (causalCounter(resolvedCausalBase, operation.dot.replicaId) < operation.dot.counter) {
          throw new EditableArtifactUndoTargetError(
            `Selective undo target is not present in the transaction's causal base: ${operationId}`,
          );
        }
        resolvedUndoTargets.push(operation);
      }
      Object.freeze(resolvedUndoTargets);

      // This is intentionally outside the store's read and write transactions.
      const kernelResult = await this.dependencies.kernel.applyTransaction({
        modality: "spreadsheet",
        state: basis.kernelState,
        actor: context.actor,
        intent,
        requestHash: request.requestHash,
        intentBytes: intentBytes.slice(),
        resolvedCausalBase,
        resolvedUndoTargets,
      });
      let normalizedKernel: ReturnType<typeof validateKernelResult>;
      try {
        normalizedKernel = validateKernelResult(
          artifact,
          context.actor,
          intent,
          resolvedCausalBase,
          kernelResult,
        );
      } catch (error) {
        if (error instanceof EditableArtifactKernelContractError) throw error;
        throw new EditableArtifactKernelContractError(
          `Authoritative kernel returned malformed data: ${
            error instanceof Error ? error.message : "unknown contract error"
          }`,
        );
      }

      const committedAt = canonicalNow(this.dependencies.clock);
      const serverTransactionId = normalizedKernel.serverTransactionId;
      const sequenceStart = artifact.headSequence + 1;
      const sequenceEnd = artifact.headSequence + normalizedKernel.operationIds.length;
      assertNonnegativeSafeInteger(sequenceEnd, "resulting head sequence");
      const operations: EditableArtifactOperationRecord[] = normalizedKernel.operationIds.map(
        (operationId, index) =>
          Object.freeze({
            scope: artifact.scope,
            artifactId: artifact.id,
            serverTransactionId,
            sequence: sequenceStart + index,
            actorKey,
            createdAt: committedAt,
            operationId,
            dot: normalizedKernel.dot,
          }),
      );
      const committedTransaction: EditableArtifactSpreadsheetCommittedTransactionRecord =
        Object.freeze({
          scope: artifact.scope,
          artifactId: artifact.id,
          modality: "spreadsheet",
          serverTransactionId,
          requestHash: request.requestHash,
          sequenceStart,
          sequenceEnd,
          priorStateHash: normalizedKernel.priorStateHash,
          stateHash: normalizedKernel.stateHash,
          dot: normalizedKernel.dot,
          resolvedCausalBase,
          resultingCausalFrontier: normalizedKernel.resultingCausalFrontier,
          operationIds: normalizedKernel.operationIds,
          operationProtocolVersion: normalizedKernel.operationProtocolVersion,
          modelSchemaVersion: normalizedKernel.modelSchemaVersion,
          kernelVersion: normalizedKernel.kernelVersion,
          committedTransactionBytes: normalizedKernel.committedTransactionBytes.slice(),
          committedAt,
        });
      const receipt = Object.freeze({
        receiptId: editableArtifactReceiptId(this.dependencies.ids.next("receipt")),
        scope: artifact.scope,
        artifactId: artifact.id,
        modality: "spreadsheet",
        serverTransactionId,
        clientTransactionId: intent.clientTransactionId,
        replicaId: context.actor.replicaId,
        replicaCounter: intent.replicaCounter,
        previousLocalTransactionId: intent.previousLocalTransactionId,
        requestHash: request.requestHash,
        intentBytes: intentBytes.slice(),
        actorKey,
        sequenceStart,
        sequenceEnd,
        priorStateHash: normalizedKernel.priorStateHash,
        causalBase: intent.causalBase,
        resolvedCausalBase,
        resultingCausalFrontier: normalizedKernel.resultingCausalFrontier,
        stateHash: normalizedKernel.stateHash,
        operationCount: operations.length,
        selectiveUndoOperationIds: intent.selectiveUndoOperationIds,
        intentEnvelopeVersion: intent.envelopeVersion,
        intentProtocolVersion: intent.protocolVersion,
        commandProtocolVersion: intent.commandProtocolVersion,
        kernelVersion: normalizedKernel.kernelVersion,
        modelSchemaVersion: normalizedKernel.modelSchemaVersion,
        operationProtocolVersion: normalizedKernel.operationProtocolVersion,
        committedAt,
      } as const satisfies EditableArtifactSpreadsheetReceipt);
      const outbox = transactionOutboxRecord(
        editableArtifactOutboxId(this.dependencies.ids.next("outbox")),
        receipt,
      );
      const commit = await this.dependencies.store.tryCommitAppliedTransaction({
        scope: context.scope,
        artifactId: context.artifactId,
        expectedLifecycle: "active",
        expectedAuthorizationRevision: authorizationRevision,
        authorizationActor: context.actor,
        ...(input.authorizeCommit ? { authorizeCommit: input.authorizeCommit } : {}),
        expectedHeadSequence: artifact.headSequence,
        actorKey,
        clientTransactionId: intent.clientTransactionId,
        requestHash: request.requestHash,
        expectedPredecessor: basis.predecessor
          ? {
              receiptId: basis.predecessor.receiptId,
              serverTransactionId: basis.predecessor.serverTransactionId,
              actorKey: basis.predecessor.actorKey,
              clientTransactionId: basis.predecessor.clientTransactionId,
              replicaId: basis.predecessor.replicaId,
              replicaCounter: basis.predecessor.replicaCounter,
            }
          : null,
        expectedUnclaimedUndoTargets: intent.selectiveUndoOperationIds,
        serverTransactionId,
        receipt,
        committedTransaction,
        operations,
        outbox,
      });
      if (commit.kind === "committed") {
        return Object.freeze({
          receipt: copyReceipt(commit.receipt),
          replayed: false,
        });
      }
      if (commit.kind === "replayed") {
        if (commit.receipt.requestHash !== request.requestHash) {
          throw new EditableArtifactIdempotencyConflictError();
        }
        return Object.freeze({
          receipt: copyReceipt(commit.receipt),
          replayed: true,
        });
      }
      // A newer head invalidates every derived value above. Re-read and rerun
      // from scratch; never patch or partially reuse speculative kernel output.
    }
    throw new EditableArtifactRetryableConflictError();
  }

  async compactCurrentHead(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
    signal?: AbortSignal;
  }): Promise<EditableArtifactSnapshotMetadata> {
    return await this.compactCurrentHeadWithPermission(input, "read");
  }

  private async compactCurrentHeadWithPermission(
    input: {
      scope: EditableArtifactScope;
      artifactId: EditableArtifact["id"];
      actor: EditableArtifactActor;
      signal?: AbortSignal;
    },
    authorizationPermission: "read" | "edit",
  ): Promise<EditableArtifactSnapshotMetadata> {
    if (!this.dependencies.compaction) {
      throw new Error("Editable artifact snapshot compaction is not configured");
    }
    const context = normalizeBoundaryContext(input);
    // Coalescing is only a compute optimization. Every caller must cross its
    // own authorization boundary before it may observe another caller's result.
    const authorizationRevision = await this.requirePermission({
      ...context,
      permission: authorizationPermission,
    });
    const key = compactionInFlightKey(
      context.scope,
      context.artifactId,
      context.actor,
      authorizationPermission,
    );
    const existing = this.inFlightCompactions.get(key);
    if (existing) return await existing;
    const promise = this.compactCurrentHeadOnce({
      ...context,
      authorizationRevision,
      authorizationPermission,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    this.inFlightCompactions.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightCompactions.get(key) === promise) this.inFlightCompactions.delete(key);
    }
  }

  private async compactCurrentHeadOnce(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
    authorizationRevision: number;
    authorizationPermission: "read" | "edit";
    signal?: AbortSignal;
  }): Promise<EditableArtifactSnapshotMetadata> {
    const compaction = this.dependencies.compaction;
    if (!compaction) throw new Error("Editable artifact snapshot compaction is not configured");
    let authorizationRevision = input.authorizationRevision;
    for (let attempt = 1; attempt <= EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      if (input.signal?.aborted) {
        throw new EditableArtifactSnapshotVerificationError("cancelled");
      }
      const basis = await this.dependencies.store.readCurrentKernelState(
        input.scope,
        input.artifactId,
        authorizationRevision,
      );
      if (basis.kind === "authorization_stale") {
        authorizationRevision = await this.requirePermission({
          ...input,
          permission: input.authorizationPermission,
        });
        continue;
      }
      const current = basis.state.snapshot;
      if (current && current.coveredHeadSequence === basis.state.artifact.headSequence) {
        return current;
      }
      const candidate = await compaction.prepare({
        scope: input.scope,
        artifactId: input.artifactId,
        snapshotId: editableArtifactSnapshotId(this.dependencies.ids.next("snapshot")),
        state: basis.state,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      await this.dependencies.snapshotVerifier.verify({ ...input, snapshot: candidate });
      try {
        const published = await this.commitVerifiedSnapshotCandidate({
          context: input,
          candidate,
          authorizationRevision,
          authorizationPermission: input.authorizationPermission,
          requireCurrentHead: true,
        });
        return published.snapshot;
      } catch (error) {
        // The durable head advanced while this exact candidate was outside the
        // lock. Reread authority; deterministic candidate failures are not retried.
        if (error instanceof EditableArtifactCompactionRaceError) continue;
        throw error;
      }
    }
    throw new EditableArtifactRetryableConflictError();
  }

  async publishVerifiedSnapshot(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
    snapshot: PublishEditableArtifactSnapshotRequest;
  }): Promise<{
    snapshot: EditableArtifactSnapshotMetadata;
    replayed: boolean;
  }> {
    const context = normalizeBoundaryContext(input);
    const candidate = validateSnapshotRequest(input.snapshot);
    const authorizationRevision = await this.requirePermission({
      ...context,
      permission: "manage",
    });
    await this.dependencies.snapshotVerifier.verify({
      ...context,
      snapshot: candidate,
    });
    return await this.commitVerifiedSnapshotCandidate({
      context,
      candidate,
      authorizationRevision,
      authorizationPermission: "manage",
      requireCurrentHead: false,
    });
  }

  private async commitVerifiedSnapshotCandidate(input: {
    context: Readonly<{
      scope: EditableArtifactScope;
      artifactId: EditableArtifact["id"];
      actor: EditableArtifactActor;
    }>;
    candidate: PublishEditableArtifactSnapshotRequest;
    authorizationRevision: number;
    authorizationPermission: "manage" | "read" | "edit";
    requireCurrentHead: boolean;
  }): Promise<{
    snapshot: EditableArtifactSnapshotMetadata;
    replayed: boolean;
  }> {
    const { context, candidate, authorizationPermission } = input;
    let authorizationRevision = input.authorizationRevision;
    for (let attempt = 1; attempt <= EDITABLE_ARTIFACT_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const outcome = await this.dependencies.store.withSnapshotPublicationLock(
        context.scope,
        context.artifactId,
        async (unitOfWork) => {
          const artifact = unitOfWork.artifact();
          if (artifact.modality !== candidate.modality) {
            throw new EditableArtifactSnapshotConflictError(
              "Snapshot modality does not match the durable artifact",
            );
          }
          if (input.requireCurrentHead && candidate.coveredHeadSequence !== artifact.headSequence) {
            throw new EditableArtifactCompactionRaceError(
              "Compaction candidate no longer covers the current durable head",
            );
          }
          if (artifact.authorizationRevision !== authorizationRevision) {
            return Object.freeze({ kind: "authorization_stale" as const });
          }
          const existing = await unitOfWork.findSnapshot(candidate.snapshotId);
          if (existing) {
            if (!sameSnapshotRequest(existing, candidate)) {
              throw new EditableArtifactSnapshotConflictError(
                "Snapshot id was already published with different immutable metadata",
              );
            }
            return Object.freeze({
              kind: "result" as const,
              value: Object.freeze({ snapshot: existing, replayed: true }),
            });
          }
          const checkpoint = await unitOfWork.checkpoint(candidate.coveredHeadSequence);
          if (
            !checkpoint ||
            checkpoint.modality !== candidate.modality ||
            checkpoint.stateHash !== candidate.stateHash ||
            (candidate.modality === "spreadsheet" &&
              (checkpoint.modality !== "spreadsheet" ||
                !causalFrontiersEqual(
                  checkpoint.causalFrontier,
                  candidate.coveredCausalFrontier,
                ))) ||
            (candidate.modality !== "spreadsheet" &&
              (checkpoint.modality === "spreadsheet" ||
                checkpoint.nativeRevision !== candidate.nativeRevision))
          ) {
            throw new EditableArtifactSnapshotConflictError(
              "Snapshot coverage does not match an authoritative transaction boundary",
            );
          }
          if (artifact.currentSnapshotId) {
            const current = await unitOfWork.findSnapshot(artifact.currentSnapshotId);
            if (!current) {
              throw new EditableArtifactSnapshotConflictError(
                "Current snapshot metadata is missing",
              );
            }
            if (candidate.coveredHeadSequence <= current.coveredHeadSequence) {
              if (
                input.requireCurrentHead &&
                current.coveredHeadSequence === artifact.headSequence
              ) {
                return Object.freeze({
                  kind: "result" as const,
                  value: Object.freeze({ snapshot: current, replayed: true }),
                });
              }
              throw new EditableArtifactSnapshotConflictError(
                "Snapshot publication must advance coverage",
              );
            }
          }
          const publishedAt = canonicalNow(this.dependencies.clock);
          const snapshot: EditableArtifactSnapshotMetadata = Object.freeze({
            ...candidate,
            scope: artifact.scope,
            artifactId: artifact.id,
            publishedAt,
          });
          const outbox = snapshotOutboxRecord(
            editableArtifactOutboxId(this.dependencies.ids.next("outbox")),
            snapshot,
          );
          const publication = await unitOfWork.commitSnapshot({
            expectedCurrentSnapshotId: artifact.currentSnapshotId,
            expectedAuthorizationRevision: authorizationRevision,
            authorizationActor: context.actor,
            authorizationPermission,
            snapshot,
            outbox,
          });
          if (publication.kind === "authorization_stale") {
            return Object.freeze({ kind: "authorization_stale" as const });
          }
          return Object.freeze({
            kind: "result" as const,
            value: Object.freeze({ snapshot, replayed: false }),
          });
        },
      );
      if (outcome.kind === "result") return outcome.value;
      authorizationRevision = await this.requirePermission({
        ...context,
        permission: authorizationPermission,
      });
    }
    throw new EditableArtifactRetryableConflictError();
  }

  private async requirePermission(input: {
    scope: EditableArtifactScope;
    artifactId: EditableArtifact["id"];
    actor: EditableArtifactActor;
    permission: EditableArtifactPermission;
  }): Promise<number> {
    const decision = await this.dependencies.authorization.authorize({
      scope: input.scope,
      artifactId: input.artifactId,
      actor: input.actor,
      permission: input.permission,
    });
    if (typeof decision.allowed !== "boolean") {
      throw new TypeError("Artifact authorization decision is malformed");
    }
    assertPositiveSafeInteger(decision.revision, "artifact authorization revision");
    if (!decision.allowed) {
      throw new EditableArtifactForbiddenError(input.permission);
    }
    return decision.revision;
  }
}

function creationInFlightKey(
  scope: EditableArtifactScope,
  operationKind: "create" | "import",
  actorKey: string,
  idempotencyKey: string,
): string {
  return JSON.stringify([
    scope.accountId,
    scope.workspaceId,
    operationKind,
    actorKey,
    idempotencyKey,
  ]);
}

function transactionInFlightKey(
  scope: EditableArtifactScope,
  artifactId: EditableArtifact["id"],
  actorKey: string,
  clientTransactionId: EditableArtifactReceipt["clientTransactionId"],
): string {
  return JSON.stringify([
    scope.accountId,
    scope.workspaceId,
    artifactId,
    actorKey,
    clientTransactionId,
  ]);
}

function compactionInFlightKey(
  scope: EditableArtifactScope,
  artifactId: EditableArtifact["id"],
  actor: EditableArtifactActor,
  permission: "read" | "edit",
): string {
  return JSON.stringify([
    scope.accountId,
    scope.workspaceId,
    artifactId,
    editableArtifactActorKey(actor),
    permission,
  ]);
}

function shouldCompactKernelState(state: EditableArtifactKernelState): boolean {
  return (
    state.tailTransactionCount >= EDITABLE_ARTIFACT_COMPACTION_TRANSACTION_THRESHOLD ||
    state.tailByteSize >= EDITABLE_ARTIFACT_COMPACTION_BYTE_THRESHOLD
  );
}

class EditableArtifactCompactionRaceError extends EditableArtifactSnapshotConflictError {}

function copyReceipt(receipt: EditableArtifactReceipt): EditableArtifactReceipt {
  if (receipt.modality !== "spreadsheet") {
    return Object.freeze({
      ...receipt,
      scope: Object.freeze({ ...receipt.scope }),
      intentBytes: receipt.intentBytes.slice(),
    });
  }
  return Object.freeze({
    ...receipt,
    scope: Object.freeze({ ...receipt.scope }),
    intentBytes: receipt.intentBytes.slice(),
    causalBase: editableArtifactCausalFrontier(receipt.causalBase),
    resolvedCausalBase: editableArtifactCausalFrontier(receipt.resolvedCausalBase),
    resultingCausalFrontier: editableArtifactCausalFrontier(receipt.resultingCausalFrontier),
    selectiveUndoOperationIds: Object.freeze([...receipt.selectiveUndoOperationIds]),
  });
}

function copyCreateResult(
  result: CreateEditableArtifactResult,
  replayed = result.replayed,
): CreateEditableArtifactResult {
  const artifact =
    result.artifact.modality === "spreadsheet"
      ? Object.freeze({
          ...result.artifact,
          scope: Object.freeze({ ...result.artifact.scope }),
          causalFrontier: editableArtifactCausalFrontier(result.artifact.causalFrontier),
        })
      : Object.freeze({
          ...result.artifact,
          scope: Object.freeze({ ...result.artifact.scope }),
        });
  const genesisSnapshot =
    result.genesisSnapshot.modality === "spreadsheet"
      ? Object.freeze({
          ...result.genesisSnapshot,
          scope: Object.freeze({ ...result.genesisSnapshot.scope }),
          coveredCausalFrontier: editableArtifactCausalFrontier(
            result.genesisSnapshot.coveredCausalFrontier,
          ),
        })
      : Object.freeze({
          ...result.genesisSnapshot,
          scope: Object.freeze({ ...result.genesisSnapshot.scope }),
        });
  return Object.freeze({
    artifact,
    genesisSnapshot,
    creationReceipt: Object.freeze({
      ...result.creationReceipt,
      scope: Object.freeze({ ...result.creationReceipt.scope }),
    }),
    replayed,
  });
}

function transactionOutboxRecord(
  outboxId: ReturnType<typeof editableArtifactOutboxId>,
  receipt: ApplyEditableArtifactTransactionResult["receipt"],
): EditableArtifactLiveOutboxRecord {
  const event =
    receipt.modality === "spreadsheet"
      ? Object.freeze({
          kind: "transaction_committed" as const,
          schemaVersion: 1 as const,
          scope: receipt.scope,
          artifactId: receipt.artifactId,
          modality: receipt.modality,
          serverTransactionId: receipt.serverTransactionId,
          sequenceStart: receipt.sequenceStart,
          sequenceEnd: receipt.sequenceEnd,
          stateHash: receipt.stateHash,
          operationProtocolVersion: receipt.operationProtocolVersion,
          committedAt: receipt.committedAt,
        })
      : Object.freeze({
          kind: "transaction_committed" as const,
          schemaVersion: 1 as const,
          scope: receipt.scope,
          artifactId: receipt.artifactId,
          modality: receipt.modality,
          serverTransactionId: receipt.serverTransactionId,
          sequenceStart: receipt.sequenceStart,
          sequenceEnd: receipt.sequenceEnd,
          stateHash: receipt.stateHash,
          commitProtocolVersion: receipt.commitProtocolVersion,
          committedAt: receipt.committedAt,
        });
  return Object.freeze({
    outboxId,
    event,
    state: "pending",
    attemptCount: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: receipt.committedAt,
    lastErrorCode: null,
    publishedAt: null,
    deadLetteredAt: null,
    createdAt: receipt.committedAt,
  });
}

function snapshotOutboxRecord(
  outboxId: ReturnType<typeof editableArtifactOutboxId>,
  snapshot: EditableArtifactSnapshotMetadata,
): EditableArtifactLiveOutboxRecord {
  const event =
    snapshot.modality === "spreadsheet"
      ? Object.freeze({
          kind: "snapshot_published" as const,
          schemaVersion: 1 as const,
          scope: snapshot.scope,
          artifactId: snapshot.artifactId,
          modality: snapshot.modality,
          snapshotId: snapshot.snapshotId,
          coveredHeadSequence: snapshot.coveredHeadSequence,
          stateHash: snapshot.stateHash,
          operationProtocolVersion: snapshot.operationProtocolVersion,
          publishedAt: snapshot.publishedAt,
        })
      : Object.freeze({
          kind: "snapshot_published" as const,
          schemaVersion: 1 as const,
          scope: snapshot.scope,
          artifactId: snapshot.artifactId,
          modality: snapshot.modality,
          snapshotId: snapshot.snapshotId,
          coveredHeadSequence: snapshot.coveredHeadSequence,
          stateHash: snapshot.stateHash,
          publishedAt: snapshot.publishedAt,
        });
  return Object.freeze({
    outboxId,
    event,
    state: "pending",
    attemptCount: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: snapshot.publishedAt,
    lastErrorCode: null,
    publishedAt: null,
    deadLetteredAt: null,
    createdAt: snapshot.publishedAt,
  });
}

function canonicalNow(clock: EditableArtifactClockPort): string {
  const now = clock.now();
  if (Number.isNaN(now.getTime())) throw new TypeError("Artifact clock returned an invalid date");
  return now.toISOString();
}
