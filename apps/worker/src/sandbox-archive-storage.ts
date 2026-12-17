import {
  uploadWorkspaceArchiveSpool,
  verifyStoredWorkspaceArchiveObject,
  type ObjectStorage,
} from "@opengeni/storage";
import {
  leaseUsesModalTar,
  readLease,
  updateModalTarReader,
  type Database,
  type LeaseSnapshot,
} from "@opengeni/db";
import { SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS } from "@opengeni/config";
import { randomUUID } from "node:crypto";
import {
  workspaceTarStreamSession,
  type StoredWorkspaceArchive,
  type VerifiedHostWorkspaceArchive,
} from "@opengeni/runtime/sandbox";
import type { RuntimeMetricsHooks, WorkspaceArchiveTransferPurpose } from "@opengeni/runtime";
import {
  parseWorkspaceArchiveObjectRef,
  parseWorkspaceArchiveDescriptor,
  validateWorkspaceArchiveObjectRef,
  workspaceArchiveObjectKey,
  type WorkspaceArchiveDescriptor,
  type WorkspaceArchiveObjectRef,
} from "@opengeni/contracts";

type ArchiveTransferMetrics = Pick<RuntimeMetricsHooks, "onWorkspaceArchiveTransfer">;

/** Bytes one capture moved, reported once as `onWorkspaceCaptureTransfer`. */
export type WorkspaceArchiveTransferTally = {
  sourceReadBytes: number;
  storageWriteBytes: number;
  storageReadBytes: number;
};

export function createWorkspaceArchiveTransferTally(): WorkspaceArchiveTransferTally {
  return { sourceReadBytes: 0, storageWriteBytes: 0, storageReadBytes: 0 };
}

/**
 * Counts one storage operation's bytes per purpose into a capture's tally as
 * they move, and reports each purpose's total to metrics once when the
 * operation ends (also when it fails part-way). Never throws.
 */
export function workspaceArchiveTransferAccount(input: {
  storageBackend: string;
  metrics?: ArchiveTransferMetrics | undefined;
  tally?: WorkspaceArchiveTransferTally | undefined;
}) {
  const totals = new Map<WorkspaceArchiveTransferPurpose, number>();
  return {
    add(purpose: WorkspaceArchiveTransferPurpose, bytes: number) {
      totals.set(purpose, (totals.get(purpose) ?? 0) + bytes);
      if (input.tally) {
        if (purpose === "upload") input.tally.storageWriteBytes += bytes;
        else input.tally.storageReadBytes += bytes;
      }
    },
    flush() {
      for (const [purpose, bytes] of totals) {
        try {
          input.metrics?.onWorkspaceArchiveTransfer?.({
            backend: input.storageBackend,
            purpose,
            bytes,
          });
        } catch {
          /* metrics must not affect storage */
        }
      }
      totals.clear();
    },
  };
}

/** Report one capture's bytes. Never throws. */
export function reportWorkspaceCaptureTransfer(
  metrics: Pick<RuntimeMetricsHooks, "onWorkspaceCaptureTransfer"> | null | undefined,
  input: { backend: string; operation: "drain" | "checkpoint" },
  tally: WorkspaceArchiveTransferTally,
): void {
  try {
    metrics?.onWorkspaceCaptureTransfer?.({ ...input, ...tally });
  } catch {
    /* metrics must not affect capture */
  }
}

/** Bytes a capture read out of the box into a local copy (zero when the
 * published object was proved instead, or for a provider-native receipt). */
export function workspaceArchiveSourceReadBytes(
  archive: string | VerifiedHostWorkspaceArchive | StoredWorkspaceArchive | null | undefined,
  descriptor: WorkspaceArchiveDescriptor | undefined,
): number {
  if (!archive || descriptor?.version !== 1) return 0;
  if (typeof archive === "string") return descriptor.archiveBytes;
  return archive.kind === "host_spool" ? archive.spool.byteSize : 0;
}

/** A physical tar read may outlive its activity's wait or be superseded by a
 * command. Keep it visible to other workers through upload and publication.
 * Crash recovery still uses the existing repeatable-read takeover contract. */
export async function startModalTarReader(
  db: Database,
  accountId: string,
  workspaceId: string,
  lease: LeaseSnapshot,
  captureId: string,
  session: unknown,
  storage?: ObjectStorage | null,
  transfer?: { metrics?: ArchiveTransferMetrics; tally?: WorkspaceArchiveTransferTally },
) {
  if (
    !storage ||
    !leaseUsesModalTar(lease.backend, lease.resumeState) ||
    (session as { state?: { workspacePersistence?: unknown } })?.state?.workspacePersistence !==
      "tar" ||
    !workspaceTarStreamSession(session)
  )
    return null;
  const scope = { accountId, workspaceId, sandboxGroupId: lease.sandboxGroupId };
  const update = (action: "start" | "renew" | "finish") =>
    updateModalTarReader(db, {
      ...scope,
      leaseId: lease.id,
      epoch: lease.leaseEpoch,
      captureId,
      action,
    });
  if (!(await update("start"))) throw new Error("Modal tar reader no longer owns the capture");
  const started = performance.now();
  let pending = false;
  const timer = setInterval(() => {
    if (performance.now() - started >= SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS) {
      clearInterval(timer);
      return;
    }
    if (pending) return;
    pending = true;
    void update("renew")
      .catch(() => console.warn("workspace tar reader renewal failed"))
      .finally(() => {
        pending = false;
      });
  }, 15_000);
  timer.unref?.();
  const state = lease.resumeState?.sessionState as Record<string, unknown> | undefined;
  const meta = parseWorkspaceArchiveDescriptor(state?.workspaceArchiveMeta);
  const previous = meta?.version === 1 && !meta.omittedPaths?.length ? meta : null;
  const ref = previous
    ? validateWorkspaceArchiveObjectRef(state?.workspaceArchiveRef, {
        ...scope,
        descriptor: previous,
      })
    : null;
  const at = new Date().toISOString();
  return {
    options: {
      ...(previous && ref?.backend === storage.backend ? { previous } : {}),
      // The box hashed its tar in place and it equals `previous`. Prove the
      // stored object without downloading it: one HEAD when the ref records
      // the version a full readback proved; otherwise one streamed
      // verification (no local copy) whose version the ref then records.
      async reopen(): Promise<StoredWorkspaceArchive | null> {
        if (!previous || !ref || ref.backend !== storage.backend) return null;
        const account = workspaceArchiveTransferAccount({
          storageBackend: storage.backend,
          metrics: transfer?.metrics,
          tally: transfer?.tally,
        });
        try {
          const verified = await verifyStoredWorkspaceArchiveObject(storage, ref.key, ref, {
            ...(ref.versionTokenSha256 ? { versionTokenSha256: ref.versionTokenSha256 } : {}),
            onTransfer: ({ bytes }) => account.add("reuse_verify", bytes),
          });
          return {
            kind: "stored_object",
            descriptor: previous,
            revalidated: {
              ref: { ...ref, versionTokenSha256: verified.versionTokenSha256 },
              at,
            },
          };
        } catch {
          return null;
        } finally {
          account.flush();
        }
      },
    },
    current: () => update("renew"),
    // Skip the upload after a real arrival. A successor in the same drain
    // lineage or the exact provider-loss receipt can still accept a late
    // result. The publication transaction checks both under the row lock.
    async mayPublishDrain(providerRequestId: string | undefined) {
      if (await update("renew")) return true;
      if (!providerRequestId) return false;
      const current = await readLease(db, workspaceId, lease.sandboxGroupId);
      if (!current || current.id !== lease.id) return false;
      if (current.liveness === "cold") {
        return current.recovery.lateArchiveCapture?.providerRequestId === providerRequestId;
      }
      return (
        current.liveness === "draining" &&
        current.leaseEpoch === lease.leaseEpoch &&
        current.archiveCapture?.providerRequestId === providerRequestId &&
        !current.archiveCapture.publishedAt
      );
    },
    finish: async () => {
      clearInterval(timer);
      await update("finish").catch(() => console.warn("workspace tar reader cleanup failed"));
    },
  };
}

export class WorkspaceArchiveObjectStorageRequiredError extends Error {
  readonly code = "workspace_archive_object_storage_required" as const;

  constructor(backend: string) {
    super(`${backend} workspace archives require object storage`);
    this.name = "WorkspaceArchiveObjectStorageRequiredError";
  }
}

export function collectWorkspaceArchiveObjectKeys(
  resumeState: Record<string, unknown> | null | undefined,
): Set<string> {
  const sessionState =
    resumeState?.sessionState && typeof resumeState.sessionState === "object"
      ? (resumeState.sessionState as Record<string, unknown>)
      : null;
  const keys = new Set<string>();
  for (const value of [sessionState?.workspaceArchiveRef, sessionState?.workspaceArchivePrevRef]) {
    const ref = parseWorkspaceArchiveObjectRef(value);
    if (ref) keys.add(ref.key);
  }
  return keys;
}

export async function putTarWorkspaceArchiveObject(input: {
  objectStorage: ObjectStorage;
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  archive:
    | { bytes: Uint8Array; descriptor: WorkspaceArchiveDescriptor }
    | VerifiedHostWorkspaceArchive;
  metrics?: ArchiveTransferMetrics | undefined;
  tally?: WorkspaceArchiveTransferTally | undefined;
}): Promise<WorkspaceArchiveObjectRef> {
  // Snapshot caller-owned metadata before any provider callback can mutate it.
  const descriptor = structuredClone(input.archive.descriptor);
  if (descriptor.version !== 1) {
    throw new Error("Object-storage workspace archives are portable tar only");
  }
  const key = workspaceArchiveObjectKey({
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: input.sandboxGroupId,
    revision: descriptor.revision,
    uploadId: randomUUID(),
  });
  const archive = input.archive;
  if ("spool" in archive) {
    if (
      archive.spool.byteSize !== descriptor.archiveBytes ||
      archive.spool.sha256 !== descriptor.archiveSha256
    ) {
      throw new Error("Workspace archive spool does not match its verified descriptor");
    }
  }
  const source =
    "spool" in archive
      ? archive.spool
      : {
          path: "",
          byteSize: archive.bytes.byteLength,
          sha256: descriptor.archiveSha256,
          async *open() {
            for (let offset = 0; offset < archive.bytes.length; offset += 1024 * 1024)
              yield archive.bytes.subarray(offset, offset + 1024 * 1024);
          },
          async dispose() {},
        };
  const account = workspaceArchiveTransferAccount({
    storageBackend: input.objectStorage.backend,
    metrics: input.metrics,
    tally: input.tally,
  });
  let verified: { versionTokenSha256: string };
  try {
    verified = await uploadWorkspaceArchiveSpool(
      input.objectStorage,
      key,
      {
        ...source,
        byteSize: descriptor.archiveBytes,
        sha256: descriptor.archiveSha256,
        open: source.open.bind(source),
      },
      {
        onTransfer: ({ kind, bytes }) =>
          account.add(kind === "write" ? "upload" : "upload_readback", bytes),
      },
    );
  } catch (error) {
    // This fresh locator has never been offered to database publication. An
    // ambiguous provider upload can leave an orphan, never overwrite a retained
    // archive or justify deleting another attempt's object.
    await input.objectStorage.deleteObject(key).catch(() => undefined);
    throw error;
  } finally {
    account.flush();
  }
  return {
    schema: "sandbox_archive_object_v1",
    key,
    sha256: descriptor.archiveSha256,
    bytes: descriptor.archiveBytes,
    backend: input.objectStorage.backend,
    versionTokenSha256: verified.versionTokenSha256,
  };
}

/** The caller owns a fresh candidate returned by this module. A thrown or lost
 * database response is UNKNOWN: it may have committed, so never delete on catch.
 * Only the transaction's exact candidate disposition can authorize cleanup. */
export async function persistWorkspaceArchiveCandidate<
  T extends {
    wrote: boolean;
    candidateDisposition?: "adopted" | "already_referenced" | "unused";
  },
>(input: {
  objectStorage?: ObjectStorage | null;
  ref?: WorkspaceArchiveObjectRef;
  persist: () => Promise<T>;
}): Promise<T> {
  const objectStorage = input.objectStorage;
  const ref = input.ref ? { ...input.ref } : undefined;
  const result = await input.persist();
  if (objectStorage && ref && result.candidateDisposition === "unused") {
    await deleteUnpublishedWorkspaceArchiveObject(objectStorage, ref);
  }
  return result;
}

export async function putVersion1TarArchiveOrInline(input: {
  backend: string;
  objectStorage?: ObjectStorage | null | undefined;
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  archive:
    | VerifiedHostWorkspaceArchive
    | StoredWorkspaceArchive
    | {
        bytes: Uint8Array;
        descriptor: WorkspaceArchiveDescriptor;
        base64: string;
      };
  metrics?: {
    onWorkspaceArchiveObject?: (input: {
      outcome: "put" | "put_failed" | "deleted_unpublished";
      backend: string;
    }) => void;
  } & ArchiveTransferMetrics;
  /** The capture's byte tally, for its `onWorkspaceCaptureTransfer` report. */
  tally?: WorkspaceArchiveTransferTally;
}): Promise<{
  workspaceArchive?: string;
  workspaceArchiveRef?: WorkspaceArchiveObjectRef;
}> {
  if ("revalidated" in input.archive) {
    // Already proved in storage: publication only advances the recovery clock.
    if (!input.objectStorage) throw new WorkspaceArchiveObjectStorageRequiredError(input.backend);
    return { workspaceArchiveRef: input.archive.revalidated.ref };
  }
  if (input.archive.descriptor.version !== 1) {
    if ("spool" in input.archive) throw new Error("Native snapshots cannot use a portable spool");
    return { workspaceArchive: input.archive.base64 };
  }
  if (!input.objectStorage) {
    if ("spool" in input.archive)
      throw new WorkspaceArchiveObjectStorageRequiredError(input.backend);
    return { workspaceArchive: input.archive.base64 };
  }
  try {
    const workspaceArchiveRef = await putTarWorkspaceArchiveObject({
      objectStorage: input.objectStorage,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId: input.sandboxGroupId,
      archive: input.archive,
      metrics: input.metrics,
      tally: input.tally,
    });
    try {
      input.metrics?.onWorkspaceArchiveObject?.({
        outcome: "put",
        backend: input.objectStorage.backend,
      });
    } catch {
      /* metrics must not affect persist */
    }
    console.info("workspace archive object put", {
      key: workspaceArchiveRef.key,
      bytes: workspaceArchiveRef.bytes,
      sha256: workspaceArchiveRef.sha256,
    });
    return { workspaceArchiveRef };
  } catch (error) {
    try {
      input.metrics?.onWorkspaceArchiveObject?.({
        outcome: "put_failed",
        backend: input.objectStorage.backend,
      });
    } catch {
      /* metrics must not affect persist */
    }
    throw error;
  }
}

export async function deleteUnpublishedWorkspaceArchiveObject(
  objectStorage: ObjectStorage | null | undefined,
  ref: WorkspaceArchiveObjectRef | undefined,
  metrics?: {
    onWorkspaceArchiveObject?: (input: { outcome: "deleted_unpublished"; backend: string }) => void;
  },
): Promise<void> {
  if (!objectStorage || !ref) return;
  try {
    await objectStorage.deleteObject(ref.key);
    try {
      metrics?.onWorkspaceArchiveObject?.({
        outcome: "deleted_unpublished",
        backend: objectStorage.backend,
      });
    } catch {
      /* metrics must not affect persist */
    }
  } catch {
    console.error("unpublished workspace archive object delete failed", { key: ref.key });
  }
}

export async function deleteWorkspaceArchiveObjectKeys(
  objectStorage: ObjectStorage,
  keys: Iterable<string>,
): Promise<void> {
  for (const key of keys) {
    await objectStorage.deleteObject(key);
  }
}
