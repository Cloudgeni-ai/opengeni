import type { TarWorkspaceArchiveDescriptor, WorkspaceArchiveObjectRef } from "@opengeni/contracts";

/** Process-owned, reopenable archive bytes. Never persisted as a local path. */
export type WorkspaceArchiveSpool = {
  path: string;
  byteSize: number;
  sha256: string;
  open: () => AsyncIterable<Uint8Array>;
  dispose: () => Promise<void>;
};

export type VerifiedHostWorkspaceArchive = {
  kind: "host_spool";
  spool: WorkspaceArchiveSpool;
  descriptor: TarWorkspaceArchiveDescriptor;
};

/**
 * The box still holds exactly the bytes of its published archive, and the
 * stored object was proved to still hold them. No local copy exists: nothing
 * is uploaded, and publication only advances the recovery clock. The ref may
 * record the verified object version for the first time; it is never a fresh
 * GC candidate.
 */
export type StoredWorkspaceArchive = {
  kind: "stored_object";
  descriptor: TarWorkspaceArchiveDescriptor;
  revalidated: { ref: WorkspaceArchiveObjectRef; at: string };
};
