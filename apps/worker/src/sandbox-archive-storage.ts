import {
  downloadWorkspaceArchiveSpool,
  uploadWorkspaceArchiveSpool,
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
  workspaceArchiveDownloadTemporaryDirectory,
  type VerifiedHostWorkspaceArchive,
} from "@opengeni/runtime/sandbox";
import {
  parseWorkspaceArchiveObjectRef,
  parseWorkspaceArchiveDescriptor,
  validateWorkspaceArchiveObjectRef,
  workspaceArchiveObjectKey,
  type WorkspaceArchiveDescriptor,
  type WorkspaceArchiveObjectRef,
} from "@opengeni/contracts";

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
      async reopen(): Promise<VerifiedHostWorkspaceArchive | null> {
        if (!previous || !ref || ref.backend !== storage.backend) return null;
        try {
          const spool = await downloadWorkspaceArchiveSpool(storage, ref.key, ref, {
            temporaryDirectory: workspaceArchiveDownloadTemporaryDirectory,
          });
          return { kind: "host_spool", spool, descriptor: previous, revalidated: { ref, at } };
        } catch {
          return null;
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
  try {
    await uploadWorkspaceArchiveSpool(input.objectStorage, key, {
      ...source,
      byteSize: descriptor.archiveBytes,
      sha256: descriptor.archiveSha256,
      open: source.open.bind(source),
    });
  } catch (error) {
    // This fresh locator has never been offered to database publication. An
    // ambiguous provider upload can leave an orphan, never overwrite a retained
    // archive or justify deleting another attempt's object.
    await input.objectStorage.deleteObject(key).catch(() => undefined);
    throw error;
  }
  return {
    schema: "sandbox_archive_object_v1",
    key,
    sha256: descriptor.archiveSha256,
    bytes: descriptor.archiveBytes,
    backend: input.objectStorage.backend,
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
  };
}): Promise<{
  workspaceArchive?: string;
  workspaceArchiveRef?: WorkspaceArchiveObjectRef;
}> {
  if (input.archive.descriptor.version !== 1) {
    if ("spool" in input.archive) throw new Error("Native snapshots cannot use a portable spool");
    return { workspaceArchive: input.archive.base64 };
  }
  if (input.backend === "opensandbox" && !input.objectStorage) {
    throw new WorkspaceArchiveObjectStorageRequiredError("opensandbox");
  }
  if (!input.objectStorage) {
    if ("spool" in input.archive)
      throw new WorkspaceArchiveObjectStorageRequiredError(input.backend);
    return { workspaceArchive: input.archive.base64 };
  }
  if ("spool" in input.archive && input.archive.revalidated) {
    return { workspaceArchiveRef: input.archive.revalidated.ref };
  }
  try {
    const workspaceArchiveRef = await putTarWorkspaceArchiveObject({
      objectStorage: input.objectStorage,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId: input.sandboxGroupId,
      archive: input.archive,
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
