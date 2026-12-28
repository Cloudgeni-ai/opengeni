import { createHash } from "node:crypto";

/**
 * A projection-independent description of a workspace tree: every directory by
 * path and every regular file by path and content SHA-256. It verifies an
 * archive restored by a provider whose native fingerprint is not the archive's
 * own (for example a host-backed archive hydrated into a remote sandbox).
 */
export type WorkspaceContentManifest = {
  sha256: string;
  directoryCount: number;
  fileCount: number;
  totalFileBytes: number;
};

export type WorkspaceContentEntry =
  | { kind: "directory"; path: string }
  | { kind: "file"; path: string; sha256: string; byteSize: number };

/** Records are `d  <path>` or `<sha256>  <path>` (the `sha256sum` line shape),
 * NUL-terminated and ordered by their bytes, so a remote shell computes the
 * identical digest with find, sha256sum -z and `LC_ALL=C sort -z`. */
export function workspaceContentManifest(
  entries: Iterable<WorkspaceContentEntry>,
): WorkspaceContentManifest {
  const records: Buffer[] = [];
  let directoryCount = 0;
  let fileCount = 0;
  let totalFileBytes = 0;
  for (const entry of entries) {
    if (entry.kind === "directory") {
      directoryCount += 1;
      records.push(Buffer.from(`d  ${entry.path}`));
    } else {
      fileCount += 1;
      totalFileBytes += entry.byteSize;
      records.push(Buffer.from(`${entry.sha256}  ${entry.path}`));
    }
  }
  records.sort(Buffer.compare);
  const hash = createHash("sha256");
  for (const record of records) hash.update(record).update("\0");
  return { sha256: hash.digest("hex"), directoryCount, fileCount, totalFileBytes };
}
