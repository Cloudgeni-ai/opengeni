export const WORKSPACE_ARCHIVE_DESCRIPTOR_VERSION = 2 as const;

export type WorkspaceTreeFingerprint = {
  algorithm: "sha256";
  sha256: string;
  entryCount: number;
  fileCount: number;
  totalFileBytes: number;
  /**
   * Absent means the original deterministic GNU-tar projection used by remote
   * sandboxes. Host-backed Local/Docker sessions use the Agents SDK's portable
   * archive projection, which intentionally contains directories and regular
   * files only. Keeping the discriminator in the descriptor makes restores
   * stable when a Docker image changes and preserves old descriptor behavior.
   */
  projection?: "sdk_local_archive_v1";
};

export type TarWorkspaceArchiveDescriptor = {
  version: 1;
  revision: string;
  archiveSha256: string;
  archiveBytes: number;
  capturedAt: string;
  workspace: WorkspaceTreeFingerprint;
  /**
   * Workspace-relative folders this archive deliberately left out: a drain's
   * reduced save after full snapshots kept failing (rebuildable dependency
   * and cache folders). Absent on a complete save.
   */
  omittedPaths?: string[];
};

export type NativeSnapshotProvider =
  | "e2b"
  | "modal_snapshot_directory"
  | "modal_snapshot_filesystem"
  | "runloop"
  | "vercel";

export type NativeSnapshotRef = {
  provider: NativeSnapshotProvider;
  snapshotId: string;
  workspacePersistence?: string;
};

export type NativeSnapshotDescriptor = {
  version: typeof WORKSPACE_ARCHIVE_DESCRIPTOR_VERSION;
  kind: "provider_snapshot";
  revision: string;
  archiveSha256: string;
  archiveBytes: number;
  capturedAt: string;
  provider: NativeSnapshotProvider;
  snapshotId: string;
  workspacePersistence?: string;
};

export type WorkspaceArchiveDescriptor = TarWorkspaceArchiveDescriptor | NativeSnapshotDescriptor;

export const WORKSPACE_ARCHIVE_OBJECT_REF_SCHEMA = "sandbox_archive_object_v1" as const;

/** Compact object-storage locator for portable tar bytes. The SHA-256/size in
 * `workspaceArchiveMeta` remain the verification authority. */
export type WorkspaceArchiveObjectRef = {
  schema: typeof WORKSPACE_ARCHIVE_OBJECT_REF_SCHEMA;
  key: string;
  sha256: string;
  bytes: number;
  backend: string;
  /**
   * SHA-256 of the provider version token (ETag, generation) of the object
   * version whose every byte was read back and matched `sha256`. Keys are
   * written once, so an unchanged token proves the stored bytes unchanged:
   * re-proving an existing object for an unchanged workspace is one HEAD, not
   * a full download. Absent on refs written before it was recorded.
   */
  versionTokenSha256?: string;
};

// Keep legacy scope/key spelling readable. New physical upload identities must
// be a complete RFC UUID (including version and variant), never arbitrary text.
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBJECT_KEY =
  /^sandbox-archives\/v1\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/(wa1:[0-9]{13}:[0-9a-f]{64})(?:\.([0-9a-f-]+))?\.tar$/i;

export type WorkspaceArchiveObjectKey = {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  revision: string;
  uploadId: string | null;
};

export function parseWorkspaceArchiveObjectKey(value: unknown): WorkspaceArchiveObjectKey | null {
  if (typeof value !== "string") return null;
  const match = OBJECT_KEY.exec(value);
  // JS $ may match before a final newline; a locator must match in full.
  if (!match || match[0] !== value || (match[5] !== undefined && !UPLOAD_ID.test(match[5]))) {
    return null;
  }
  return {
    accountId: match[1]!,
    workspaceId: match[2]!,
    sandboxGroupId: match[3]!,
    revision: match[4]!,
    uploadId: match[5] ?? null,
  };
}

export function parseWorkspaceArchiveObjectRef(value: unknown): WorkspaceArchiveObjectRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<WorkspaceArchiveObjectRef>;
  if (
    candidate.schema !== WORKSPACE_ARCHIVE_OBJECT_REF_SCHEMA ||
    typeof candidate.key !== "string" ||
    !parseWorkspaceArchiveObjectKey(candidate.key) ||
    typeof candidate.sha256 !== "string" ||
    !SHA256.test(candidate.sha256) ||
    !nonnegativeInteger(candidate.bytes) ||
    candidate.bytes <= 0 ||
    typeof candidate.backend !== "string" ||
    candidate.backend.length === 0 ||
    candidate.backend.length > 64
  ) {
    return null;
  }
  return {
    schema: WORKSPACE_ARCHIVE_OBJECT_REF_SCHEMA,
    key: candidate.key,
    sha256: candidate.sha256,
    bytes: candidate.bytes,
    backend: candidate.backend,
    ...(typeof candidate.versionTokenSha256 === "string" &&
    SHA256.test(candidate.versionTokenSha256)
      ? { versionTokenSha256: candidate.versionTokenSha256 }
      : {}),
  };
}

/** The same stored object and expected bytes, whatever version (if any) each
 * locator records: a newer proof may record a version for the first time, or
 * a new one after a full readback. */
export function sameWorkspaceArchiveObject(
  a: WorkspaceArchiveObjectRef,
  b: WorkspaceArchiveObjectRef,
): boolean {
  return a.key === b.key && a.backend === b.backend && a.sha256 === b.sha256 && a.bytes === b.bytes;
}

export function workspaceArchiveObjectKey(input: {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  revision: string;
  /** New upload invocations supply a fresh randomUUID; omission is legacy-only. */
  uploadId?: string;
}): string {
  if (
    input.uploadId !== undefined &&
    (!UPLOAD_ID.test(input.uploadId) || input.uploadId.length !== 36)
  ) {
    throw new Error("Invalid workspace archive upload UUID");
  }
  return `sandbox-archives/v1/${input.accountId}/${input.workspaceId}/${input.sandboxGroupId}/${input.revision}${input.uploadId === undefined ? "" : `.${input.uploadId}`}.tar`;
}

/** Bind a stored locator to its publication/restore scope and verified tar
 * descriptor. A logical revision never substitutes for the exact physical key. */
export function validateWorkspaceArchiveObjectRef(
  value: unknown,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    descriptor: WorkspaceArchiveDescriptor;
  },
): WorkspaceArchiveObjectRef | null {
  const ref = parseWorkspaceArchiveObjectRef(value);
  const key = ref && parseWorkspaceArchiveObjectKey(ref.key);
  const descriptor = parseWorkspaceArchiveDescriptor(input.descriptor);
  if (
    !ref ||
    !key ||
    descriptor?.version !== 1 ||
    key.accountId.toLowerCase() !== input.accountId.toLowerCase() ||
    key.workspaceId.toLowerCase() !== input.workspaceId.toLowerCase() ||
    key.sandboxGroupId.toLowerCase() !== input.sandboxGroupId.toLowerCase() ||
    key.revision !== descriptor.revision ||
    ref.sha256 !== descriptor.archiveSha256 ||
    ref.bytes !== descriptor.archiveBytes
  )
    return null;
  return ref;
}

export function workspaceArchivePayloadPresent(
  sessionState: Record<string, unknown> | null | undefined,
): boolean {
  if (!sessionState) return false;
  if (
    typeof sessionState.workspaceArchive === "string" &&
    sessionState.workspaceArchive.length > 0
  ) {
    return true;
  }
  return parseWorkspaceArchiveObjectRef(sessionState.workspaceArchiveRef) !== null;
}

/** Restore may inline object bytes in memory for hydrate. That copy must never
 *  be published onto a lease when a durable object-storage ref exists. */
export function omitInlineWorkspaceArchiveWhenObjectRefPresent(
  sessionState: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...sessionState };
  if (parseWorkspaceArchiveObjectRef(next.workspaceArchiveRef)) {
    delete next.workspaceArchive;
  }
  if (parseWorkspaceArchiveObjectRef(next.workspaceArchivePrevRef)) {
    delete next.workspaceArchivePrev;
  }
  return next;
}

export const NATIVE_SNAPSHOT_PREFIXES: ReadonlyArray<{
  provider: NativeSnapshotProvider;
  prefix: string;
}> = [
  { provider: "e2b", prefix: "E2B_SANDBOX_SNAPSHOT_V1\n" },
  { provider: "modal_snapshot_directory", prefix: "MODAL_SANDBOX_DIR_SNAPSHOT_V1\n" },
  { provider: "modal_snapshot_filesystem", prefix: "MODAL_SANDBOX_FS_SNAPSHOT_V1\n" },
  { provider: "runloop", prefix: "RUNLOOP_SANDBOX_SNAPSHOT_V1\n" },
  { provider: "vercel", prefix: "UC_VERCEL_SNAPSHOT_V1\n" },
];

const SHA256 = /^[a-f0-9]{64}$/;
const TAR_REVISION = /^wa1:([0-9]{13}):([a-f0-9]{64})$/;
const NATIVE_REVISION = /^wa2:([0-9]{13}):([a-f0-9]{64})$/;

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function commonDescriptorFieldsValid(
  candidate: Partial<WorkspaceArchiveDescriptor>,
): candidate is Partial<WorkspaceArchiveDescriptor> & {
  revision: string;
  archiveSha256: string;
  archiveBytes: number;
  capturedAt: string;
} {
  return (
    typeof candidate.revision === "string" &&
    typeof candidate.archiveSha256 === "string" &&
    SHA256.test(candidate.archiveSha256) &&
    nonnegativeInteger(candidate.archiveBytes) &&
    candidate.archiveBytes > 0 &&
    typeof candidate.capturedAt === "string" &&
    Number.isFinite(Date.parse(candidate.capturedAt))
  );
}

function revisionMatchesDescriptor(
  revision: string,
  archiveSha256: string,
  capturedAt: string,
  pattern: RegExp,
): boolean {
  const match = revision.match(pattern);
  return Boolean(
    match && match[2] === archiveSha256 && Number(match[1]) === Date.parse(capturedAt),
  );
}

export function parseWorkspaceArchiveDescriptor(value: unknown): WorkspaceArchiveDescriptor | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<WorkspaceArchiveDescriptor>;
  if (!commonDescriptorFieldsValid(candidate)) return null;

  if (candidate.version === 1) {
    const tar = candidate as Partial<TarWorkspaceArchiveDescriptor>;
    const workspace = tar.workspace as Partial<WorkspaceTreeFingerprint> | undefined;
    if (
      !revisionMatchesDescriptor(
        candidate.revision,
        candidate.archiveSha256,
        candidate.capturedAt,
        TAR_REVISION,
      ) ||
      workspace?.algorithm !== "sha256" ||
      typeof workspace.sha256 !== "string" ||
      !SHA256.test(workspace.sha256) ||
      !nonnegativeInteger(workspace.entryCount) ||
      !nonnegativeInteger(workspace.fileCount) ||
      !nonnegativeInteger(workspace.totalFileBytes) ||
      (workspace.projection !== undefined && workspace.projection !== "sdk_local_archive_v1")
    ) {
      return null;
    }
    if (tar.omittedPaths === undefined) return tar as TarWorkspaceArchiveDescriptor;
    // Display-only metadata: a malformed list never makes the archive itself
    // unreadable; only well-formed workspace-relative folders are kept.
    const omittedPaths = Array.isArray(tar.omittedPaths)
      ? tar.omittedPaths
          .filter(
            (path): path is string =>
              typeof path === "string" &&
              path.length > 0 &&
              path.length <= 4096 &&
              !path.startsWith("/") &&
              !/[\u0000-\u001f\u007f]/u.test(path) &&
              path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
          )
          .slice(0, 4096)
      : [];
    if (Array.isArray(tar.omittedPaths) && omittedPaths.length === tar.omittedPaths.length) {
      return tar as TarWorkspaceArchiveDescriptor;
    }
    const { omittedPaths: _raw, ...rest } = tar;
    return (
      omittedPaths.length > 0 ? { ...rest, omittedPaths } : rest
    ) as TarWorkspaceArchiveDescriptor;
  }

  if (candidate.version === WORKSPACE_ARCHIVE_DESCRIPTOR_VERSION) {
    const native = candidate as Partial<NativeSnapshotDescriptor>;
    if (
      native.kind !== "provider_snapshot" ||
      !revisionMatchesDescriptor(
        candidate.revision,
        candidate.archiveSha256,
        candidate.capturedAt,
        NATIVE_REVISION,
      ) ||
      !NATIVE_SNAPSHOT_PREFIXES.some((entry) => entry.provider === native.provider) ||
      typeof native.snapshotId !== "string" ||
      native.snapshotId.length === 0 ||
      (native.workspacePersistence !== undefined && typeof native.workspacePersistence !== "string")
    ) {
      return null;
    }
    return native as NativeSnapshotDescriptor;
  }

  return null;
}

export function decodeNativeSnapshotRef(bytes: Uint8Array): NativeSnapshotRef | null {
  // Tar archives reach hundreds of MB; only a receipt that starts with a known
  // (ASCII) prefix is worth decoding as text.
  if (!NATIVE_SNAPSHOT_PREFIXES.some((entry) => startsWithAscii(bytes, entry.prefix))) {
    return null;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  for (const entry of NATIVE_SNAPSHOT_PREFIXES) {
    if (!text.startsWith(entry.prefix)) continue;
    try {
      const payload = JSON.parse(text.slice(entry.prefix.length)) as {
        snapshot_id?: unknown;
        workspace_persistence?: unknown;
      };
      if (typeof payload.snapshot_id !== "string" || payload.snapshot_id.length === 0) {
        return null;
      }
      if (
        payload.workspace_persistence !== undefined &&
        typeof payload.workspace_persistence !== "string"
      ) {
        return null;
      }
      return {
        provider: entry.provider,
        snapshotId: payload.snapshot_id,
        ...(typeof payload.workspace_persistence === "string"
          ? { workspacePersistence: payload.workspace_persistence }
          : {}),
      };
    } catch {
      return null;
    }
  }
  return null;
}

function startsWithAscii(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix.charCodeAt(index)) return false;
  }
  return true;
}

export function encodeNativeSnapshotRef(ref: NativeSnapshotRef): Uint8Array {
  const prefix = NATIVE_SNAPSHOT_PREFIXES.find((entry) => entry.provider === ref.provider)?.prefix;
  if (!prefix || typeof ref.snapshotId !== "string" || ref.snapshotId.length === 0) {
    throw new TypeError("Native snapshot reference requires a supported provider and snapshot id");
  }
  if (ref.workspacePersistence !== undefined && typeof ref.workspacePersistence !== "string") {
    throw new TypeError("Native snapshot workspace persistence must be a string");
  }
  return new TextEncoder().encode(
    `${prefix}${JSON.stringify({
      snapshot_id: ref.snapshotId,
      ...(ref.workspacePersistence === undefined
        ? {}
        : { workspace_persistence: ref.workspacePersistence }),
    })}`,
  );
}

export function backendForNativeSnapshotProvider(provider: NativeSnapshotProvider): string {
  return provider === "modal_snapshot_directory" || provider === "modal_snapshot_filesystem"
    ? "modal"
    : provider;
}
