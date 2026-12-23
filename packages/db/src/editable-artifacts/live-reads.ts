import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { type Database, rawRows, withRlsContext } from "../database";
import { parseFrontier, validateActorKey, validateScope } from "./actors";
import { EditableArtifactPersistenceError, conflict, corrupt } from "./errors";
import {
  EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_BYTES,
  artifactModality,
  json,
  safeInteger,
  validateBoundedText,
  validateHash,
  validateInteger,
  validateReplicaId,
  validateStableId,
} from "./field-validation";
import { sameFrontier } from "./frontiers";
import {
  liveTransactionFromCommitted,
  loadArtifactRow,
  loadCommittedTransactionRows,
  loadCommittedTransactionRowsById,
  loadSnapshotMetadata,
} from "./loading";
import { artifactFromRow, committedTransactionFromRow } from "./records";
import type {
  PersistedEditableArtifact,
  PersistedEditableArtifactCausalFrontier,
  PersistedEditableArtifactLiveBootstrap,
  PersistedEditableArtifactLiveCommittedTransaction,
  PersistedEditableArtifactLiveHead,
  PersistedEditableArtifactLiveResume,
  PersistedEditableArtifactLiveSnapshot,
  PersistedEditableArtifactScope,
  PersistedEditableArtifactSequenceCheckpoint,
  PersistedEditableArtifactSnapshotBytesPort,
  PersistedEditableArtifactSnapshotMetadata,
} from "./types";
import { isPlainRecord } from "@opengeni/contracts/values";

export type PostgresEditableArtifactLiveReadStoreOptions = Readonly<{
  snapshotBytes: PersistedEditableArtifactSnapshotBytesPort;
  replicaLeaseTtlMs?: number;
}>;

/**
 * Durable OGALV read/ACK adapter. PostgreSQL selects the immutable modality
 * before any canonical transaction bytes are decoded; object storage supplies
 * only bytes for already-authoritative snapshot metadata.
 */
export class PostgresEditableArtifactLiveReadStore {
  private readonly replicaLeaseTtlMs: number;

  constructor(
    private readonly db: Database,
    private readonly options: PostgresEditableArtifactLiveReadStoreOptions,
  ) {
    this.replicaLeaseTtlMs = validateInteger(
      options.replicaLeaseTtlMs ?? 5 * 60_000,
      "replica lease ttl",
      1_000,
      86_400_000,
    );
  }

  async readBootstrap(input: {
    scope: PersistedEditableArtifactScope;
    artifactId: string;
    resume: PersistedEditableArtifactLiveResume;
  }): Promise<PersistedEditableArtifactLiveBootstrap> {
    const scope = validateScope(input.scope);
    const artifactId = validateStableId(input.artifactId, "artifact id");
    const resume = validateLiveResume(input.resume);
    const authority = await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        const current = await loadLiveAuthority(tx, scope, artifactId);
        if (resume.modality !== current.artifact.modality) {
          throw new TypeError("Live resume modality differs from its durable artifact");
        }
        let resumeCheckpoint: PersistedEditableArtifactSequenceCheckpoint | null = null;
        if (
          !resume.requireSnapshot &&
          resume.localCursor !== null &&
          resume.localStateHash !== null &&
          resume.localCursor + 1 >= current.minimumReplaySequence &&
          resume.localCursor <= current.artifact.headSequence
        ) {
          resumeCheckpoint = await loadCheckpoint(tx, scope, artifactId, resume.localCursor);
        }
        const resumeAccepted =
          resumeCheckpoint !== null &&
          resumeCheckpoint.modality === resume.modality &&
          resumeCheckpoint.stateHash === resume.localStateHash &&
          (resume.modality === "spreadsheet"
            ? resumeCheckpoint.modality === "spreadsheet" &&
              sameFrontier(resumeCheckpoint.causalFrontier, resume.localCausalFrontier)
            : resumeCheckpoint.modality !== "spreadsheet" &&
              resumeCheckpoint.nativeRevision === resume.localNativeRevision);
        return Object.freeze({ current, resumeAccepted });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );

    const snapshot = authority.resumeAccepted
      ? null
      : await this.readVerifiedSnapshotBytes(authority.current.snapshot);
    const resumeSequence = authority.resumeAccepted
      ? resume.localCursor!
      : authority.current.snapshot.coveredHeadSequence;
    const resumeStateHash = authority.resumeAccepted
      ? resume.localStateHash!
      : authority.current.snapshot.stateHash;
    return Object.freeze({
      ...liveHeadFromAuthority(authority.current),
      resumeAccepted: authority.resumeAccepted,
      resumeSequence,
      resumeStateHash,
      snapshot,
    });
  }

  async readHead(
    scopeInput: PersistedEditableArtifactScope,
    artifactIdInput: string,
  ): Promise<PersistedEditableArtifactLiveHead> {
    const scope = validateScope(scopeInput);
    const artifactId = validateStableId(artifactIdInput, "artifact id");
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => liveHeadFromAuthority(await loadLiveAuthority(tx, scope, artifactId)),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async readTransactions(input: {
    scope: PersistedEditableArtifactScope;
    artifactId: string;
    after: number;
    through: number;
    maxCount: number;
    maxBytes: number;
  }): Promise<
    Readonly<{
      transactions: readonly PersistedEditableArtifactLiveCommittedTransaction[];
      headSequence: number;
      minimumReplaySequence: number;
    }>
  > {
    const scope = validateScope(input.scope);
    const artifactId = validateStableId(input.artifactId, "artifact id");
    const after = validateInteger(input.after, "live replay cursor", 0);
    const through = validateInteger(input.through, "live replay target", after);
    const maxCount = validateInteger(input.maxCount, "live replay count", 1, 10_000);
    const maxBytes = validateInteger(
      input.maxBytes,
      "live replay bytes",
      1,
      EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_BYTES,
    );
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        const authority = await loadLiveAuthority(tx, scope, artifactId);
        if (through > authority.artifact.headSequence) {
          throw corrupt("Live replay target is beyond the durable head");
        }
        const rows = await loadCommittedTransactionRows(
          tx,
          scope,
          artifactId,
          after,
          through,
          maxCount,
        );
        const transactions: PersistedEditableArtifactLiveCommittedTransaction[] = [];
        let byteSize = 0;
        for (const row of rows) {
          const committed = committedTransactionFromRow(row, authority.artifact.modality);
          const nextSize = byteSize + committed.committedTransactionBytes.byteLength;
          if (nextSize > maxBytes) break;
          transactions.push(liveTransactionFromCommitted(committed));
          byteSize = nextSize;
        }
        return Object.freeze({
          transactions: Object.freeze(transactions),
          headSequence: authority.artifact.headSequence,
          minimumReplaySequence: authority.minimumReplaySequence,
        });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async readCommittedTransaction(input: {
    scope: PersistedEditableArtifactScope;
    artifactId: string;
    transactionId: string;
  }): Promise<PersistedEditableArtifactLiveCommittedTransaction | null> {
    const scope = validateScope(input.scope);
    const artifactId = validateStableId(input.artifactId, "artifact id");
    const transactionId = validateStableId(input.transactionId, "transaction id");
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        const artifactRow = await loadArtifactRow(tx, scope, artifactId, false);
        if (!artifactRow) return null;
        const artifact = artifactFromRow(artifactRow);
        const rows = await loadCommittedTransactionRowsById(tx, scope, artifactId, transactionId);
        return rows[0]
          ? liveTransactionFromCommitted(committedTransactionFromRow(rows[0], artifact.modality))
          : null;
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async acknowledgeReplica(input: {
    scope: PersistedEditableArtifactScope;
    artifactId: string;
    replicaId: string;
    actorKey: string;
    streamEpoch: string;
    sequence: number;
    stateHash: string;
  }): Promise<void> {
    const scope = validateScope(input.scope);
    const artifactId = validateStableId(input.artifactId, "artifact id");
    const replicaId = validateReplicaId(input.replicaId);
    const actorKey = validateActorKey(input.actorKey).key;
    validateBoundedText(input.streamEpoch, "stream epoch", 512);
    const sequence = validateInteger(input.sequence, "applied sequence", 0);
    const stateHash = validateHash(input.stateHash, "applied state hash");
    await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        const artifactRow = await loadArtifactRow(tx, scope, artifactId, false);
        if (!artifactRow) {
          throw new EditableArtifactPersistenceError(
            "not_found",
            "Editable artifact was not found in the requested tenant scope",
          );
        }
        const artifact = artifactFromRow(artifactRow);
        const checkpoint = await loadCheckpoint(tx, scope, artifactId, sequence);
        if (
          !checkpoint ||
          checkpoint.modality !== artifact.modality ||
          checkpoint.stateHash !== stateHash
        ) {
          throw corrupt("Replica ACK differs from its durable checkpoint");
        }
        const frontierSql =
          checkpoint.modality === "spreadsheet"
            ? sql`${json(checkpoint.causalFrontier)}::jsonb`
            : sql`null`;
        const nativeRevision =
          checkpoint.modality === "spreadsheet" ? null : checkpoint.nativeRevision;
        const applied = await rawRows<{ applied_head_sequence: string | number | bigint }>(
          tx,
          sql`
          insert into editable_artifact_replica_leases (
            account_id, workspace_id, artifact_id, modality, replica_id, actor_key,
            applied_head_sequence, causal_frontier, native_revision,
            lease_expires_at, last_seen_at, revoked_at
          ) values (
            ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${artifactId},
            ${artifact.modality}, ${replicaId}, ${actorKey}, ${sequence},
            ${frontierSql}, ${nativeRevision},
            clock_timestamp() + (${this.replicaLeaseTtlMs} * interval '1 millisecond'),
            clock_timestamp(), null
          )
          on conflict (account_id, workspace_id, artifact_id, replica_id)
          do update set
            applied_head_sequence = excluded.applied_head_sequence,
            causal_frontier = excluded.causal_frontier,
            native_revision = excluded.native_revision,
            lease_expires_at = excluded.lease_expires_at,
            last_seen_at = excluded.last_seen_at
          where editable_artifact_replica_leases.revoked_at is null
            and editable_artifact_replica_leases.actor_key = excluded.actor_key
            and editable_artifact_replica_leases.applied_head_sequence <=
              excluded.applied_head_sequence
          returning applied_head_sequence
        `,
        );
        if (applied.length !== 1) {
          throw conflict("Replica ACK did not advance its durable lease");
        }
      },
      { isolationLevel: "read committed", accessMode: "read write" },
    );
  }

  private async readVerifiedSnapshotBytes(
    snapshot: PersistedEditableArtifactSnapshotMetadata,
  ): Promise<PersistedEditableArtifactLiveSnapshot> {
    const bytes = await this.options.snapshotBytes.readSnapshotBytes(snapshot);
    if (!(bytes instanceof Uint8Array)) {
      throw corrupt("Snapshot byte reader returned a non-binary value");
    }
    if (bytes.byteLength !== snapshot.byteSize) {
      throw corrupt("Snapshot bytes differ from durable byte size");
    }
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== snapshot.contentHash) {
      throw corrupt("Snapshot bytes differ from durable content hash");
    }
    const owned = bytes.slice();
    const common = {
      artifactId: snapshot.artifactId,
      sequence: snapshot.coveredHeadSequence,
      stateHash: snapshot.stateHash,
      digest: snapshot.contentHash,
      kernelVersion: snapshot.kernelVersion,
      modelSchemaVersion: snapshot.modelSchemaVersion,
      bytes: owned,
    } as const;
    return snapshot.modality === "spreadsheet"
      ? Object.freeze({
          ...common,
          modality: snapshot.modality,
          causalFrontier: snapshot.coveredCausalFrontier,
          operationProtocolVersion: snapshot.operationProtocolVersion,
          snapshotVersion: snapshot.crdtStateVersion,
        })
      : Object.freeze({
          ...common,
          modality: snapshot.modality,
          nativeRevision: snapshot.nativeRevision,
        });
  }
}

type NormalizedPersistedEditableArtifactLiveResume =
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

type PersistedEditableArtifactLiveAuthority = Readonly<{
  artifact: PersistedEditableArtifact;
  checkpoint: PersistedEditableArtifactSequenceCheckpoint;
  snapshot: PersistedEditableArtifactSnapshotMetadata;
  minimumReplaySequence: number;
}>;

function validateLiveResume(
  input: PersistedEditableArtifactLiveResume,
): NormalizedPersistedEditableArtifactLiveResume {
  if (!isPlainRecord(input)) throw new TypeError("Editable artifact live resume is invalid");
  const modality = input.modality;
  if (modality !== "spreadsheet" && modality !== "document" && modality !== "presentation") {
    throw new TypeError("Editable artifact live resume modality is invalid");
  }
  const localCursor =
    input.localCursor === null ? null : validateInteger(input.localCursor, "live resume cursor", 0);
  const localStateHash =
    input.localStateHash === null
      ? null
      : validateHash(input.localStateHash, "live resume state hash");
  if ((localCursor === null) !== (localStateHash === null)) {
    throw new TypeError("Live resume cursor and state hash must both be null or present");
  }
  if (typeof input.requireSnapshot !== "boolean") {
    throw new TypeError("Live resume snapshot requirement must be boolean");
  }
  if (modality === "spreadsheet") {
    if (!("localCausalFrontier" in input)) {
      throw new TypeError("Spreadsheet live resume requires a causal frontier");
    }
    return Object.freeze({
      modality,
      localCursor,
      localStateHash,
      localCausalFrontier: parseFrontier(input.localCausalFrontier),
      requireSnapshot: input.requireSnapshot,
    });
  }
  if (!("localNativeRevision" in input)) {
    throw new TypeError("Serialized live resume requires a native revision");
  }
  const localNativeRevision =
    input.localNativeRevision === null
      ? null
      : validateInteger(input.localNativeRevision, "live resume native revision", 0);
  if ((localCursor === null) !== (localNativeRevision === null)) {
    throw new TypeError("Live resume cursor and native revision must both be null or present");
  }
  return Object.freeze({
    modality,
    localCursor,
    localStateHash,
    localNativeRevision,
    requireSnapshot: input.requireSnapshot,
  });
}

async function loadCheckpoint(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  headSequence: number,
): Promise<PersistedEditableArtifactSequenceCheckpoint | null> {
  const rows = await rawRows<{
    head_sequence: string | number | bigint;
    modality: string;
    causal_frontier: unknown | null;
    native_revision: string | number | bigint | null;
    state_hash: string;
  }>(
    db,
    sql`
    select head_sequence, modality, causal_frontier, native_revision, state_hash
    from editable_artifact_sequence_checkpoints
    where account_id = ${scope.accountId}::uuid
      and workspace_id = ${scope.workspaceId}::uuid
      and artifact_id = ${artifactId}
      and head_sequence = ${headSequence}
    limit 1`,
  );
  const row = rows[0];
  if (!row) return null;
  const modality = artifactModality(row.modality, "checkpoint modality");
  const common = {
    headSequence: safeInteger(row.head_sequence, "checkpoint sequence"),
    stateHash: validateHash(row.state_hash, "checkpoint state hash"),
  } as const;
  if (modality === "spreadsheet") {
    if (row.native_revision !== null) {
      throw corrupt("Spreadsheet checkpoint contains a native revision");
    }
    return Object.freeze({
      ...common,
      modality,
      causalFrontier: parseFrontier(row.causal_frontier),
    });
  }
  if (row.causal_frontier !== null) {
    throw corrupt("Serialized checkpoint contains a causal frontier");
  }
  return Object.freeze({
    ...common,
    modality,
    nativeRevision: safeInteger(row.native_revision, "checkpoint native revision"),
  });
}

async function loadLiveAuthority(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
): Promise<PersistedEditableArtifactLiveAuthority> {
  const artifactRow = await loadArtifactRow(db, scope, artifactId, false);
  if (!artifactRow) {
    throw new EditableArtifactPersistenceError(
      "not_found",
      "Editable artifact was not found in the requested tenant scope",
    );
  }
  const artifact = artifactFromRow(artifactRow);
  if (artifact.currentSnapshotId === null) {
    throw corrupt("Live artifact has no authoritative snapshot");
  }
  const [checkpoint, snapshot] = await Promise.all([
    loadCheckpoint(db, scope, artifactId, artifact.headSequence),
    loadSnapshotMetadata(db, scope, artifactId, artifact.currentSnapshotId),
  ]);
  if (!checkpoint) throw corrupt("Artifact head has no durable checkpoint");
  if (!snapshot) throw corrupt("Artifact snapshot pointer has no immutable snapshot");
  if (
    checkpoint.modality !== artifact.modality ||
    checkpoint.headSequence !== artifact.headSequence ||
    checkpoint.stateHash !== artifact.stateHash ||
    snapshot.modality !== artifact.modality
  ) {
    throw corrupt("Live authority projections disagree with the durable artifact");
  }
  if (
    artifact.modality === "spreadsheet" &&
    (checkpoint.modality !== "spreadsheet" ||
      snapshot.modality !== "spreadsheet" ||
      !sameFrontier(checkpoint.causalFrontier, artifact.causalFrontier))
  ) {
    throw corrupt("Spreadsheet live head differs from its durable causal authority");
  }
  const snapshotCheckpoint =
    snapshot.coveredHeadSequence === checkpoint.headSequence
      ? checkpoint
      : await loadCheckpoint(db, scope, artifactId, snapshot.coveredHeadSequence);
  if (
    !snapshotCheckpoint ||
    snapshotCheckpoint.modality !== snapshot.modality ||
    snapshotCheckpoint.headSequence !== snapshot.coveredHeadSequence ||
    snapshotCheckpoint.stateHash !== snapshot.stateHash ||
    (snapshot.modality === "spreadsheet"
      ? snapshotCheckpoint.modality !== "spreadsheet" ||
        !sameFrontier(snapshotCheckpoint.causalFrontier, snapshot.coveredCausalFrontier)
      : snapshotCheckpoint.modality === "spreadsheet" ||
        snapshotCheckpoint.nativeRevision !== snapshot.nativeRevision)
  ) {
    throw corrupt("Current snapshot differs from its durable checkpoint");
  }
  const minimumReplaySequence = snapshot.coveredHeadSequence + 1;
  if (minimumReplaySequence > artifact.headSequence + 1) {
    throw corrupt("Current snapshot coverage is beyond the durable head");
  }
  return Object.freeze({ artifact, checkpoint, snapshot, minimumReplaySequence });
}

function liveHeadFromAuthority(
  authority: PersistedEditableArtifactLiveAuthority,
): PersistedEditableArtifactLiveHead {
  const common = {
    headSequence: authority.artifact.headSequence,
    stateHash: authority.artifact.stateHash,
    minimumReplaySequence: authority.minimumReplaySequence,
  } as const;
  return authority.checkpoint.modality === "spreadsheet"
    ? Object.freeze({
        ...common,
        modality: authority.checkpoint.modality,
        causalFrontier: authority.checkpoint.causalFrontier,
      })
    : Object.freeze({
        ...common,
        modality: authority.checkpoint.modality,
        nativeRevision: authority.checkpoint.nativeRevision,
      });
}
