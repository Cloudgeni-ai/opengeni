import type { FsEncoding, FsTreeNode } from "./sandbox-files";
import type { GitFileDiff, GitFileStatus, GitFileStatusCode } from "./sandbox-git";

// Workbench v2 turn-end capture (mirror of `@opengeni/contracts` WorkspaceCapture*
// + the M2 read-API response shapes). Reuses FsTreeNode /
// GitFileStatus / GitFileDiff / GitFileStatusCode / FsEncoding above.
export type WorkspaceCaptureFile = {
  path: string;
  status: GitFileStatusCode;
  hash: string | null;
  baseHash: string | null;
  contentRef: string | null;
  sizeBytes: number;
  isBinary: boolean;
  tooLarge: boolean;
  deleted: boolean;
};

export type WorkspaceCaptureRepo = {
  root: string;
  head: string | null;
  /** Exact HEAD commit object identity. null for unborn repositories; absent
   *  on legacy captures. */
  headOid?: string | null | undefined;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  status: GitFileStatus[];
  diff: GitFileDiff[];
  /** Current branch vs the remote default branch. Absent on legacy captures or
   *  repositories whose remote default ref could not be resolved. */
  branchDiff?: GitFileDiff[] | undefined;
};

export type WorkspaceCaptureDegradedReason =
  | "repository_discovery_command_failed"
  | "repository_discovery_timed_out"
  | "repository_discovery_result_limit_exceeded"
  | "repository_read_unavailable";

export type WorkspaceCaptureStats = {
  repoCount: number;
  fileCount: number;
  additions: number;
  deletions: number;
  totalBytes: number;
  tooLargeCount: number;
  binaryCount: number;
  treeEntryCount: number;
  treeTruncated: boolean;
  durationMs: number;
  fingerprint?: string;
};

export type WorkspaceCaptureManifest = {
  version: 1;
  revision: number;
  capturedAt: string;
  turnId: string | null;
  leaseEpoch: number;
  treeIndex: FsTreeNode;
  treeTruncated: boolean;
  repos: WorkspaceCaptureRepo[];
  files: WorkspaceCaptureFile[];
  stats: WorkspaceCaptureStats;
};

export type WorkspaceRevisionCapturedPayload = {
  revision: number;
  turnId: string | null;
  capturedAt: string;
  leaseEpoch: number;
  stats: WorkspaceCaptureStats;
};

export type WorkspaceRevisionDegradedPayload = {
  revision: number;
  turnId: string | null;
  capturedAt: string;
  leaseEpoch: number;
  reason: WorkspaceCaptureDegradedReason;
};

export type WorkspaceCaptureSignedUrl = { url: string; expiresAt: string };

// GET …/workspace/capture. Exactly one of manifest/manifestUrl is non-null.
export type GetWorkspaceCaptureResponse =
  | {
      available: false;
      degradedReason?: WorkspaceCaptureDegradedReason | null;
      revision?: number | null;
      capturedAt?: string | null;
      turnId?: string | null;
      leaseEpoch?: number | null;
    }
  | {
      available: true;
      revision: number;
      capturedAt: string;
      turnId: string | null;
      leaseEpoch: number;
      sizeBytes: number;
      stats: WorkspaceCaptureStats;
      manifest: WorkspaceCaptureManifest | null;
      manifestUrl: WorkspaceCaptureSignedUrl | null;
    };

// GET …/workspace/capture/file. content inline (≤256KB) OR contentUrl OR marker
// only (tooLarge / missing blob).
export type GetWorkspaceCaptureFileResponse = {
  path: string;
  revision: number;
  status: GitFileStatusCode;
  hash: string | null;
  baseHash: string | null;
  sizeBytes: number;
  isBinary: boolean;
  tooLarge: boolean;
  encoding: FsEncoding | null;
  content: string | null;
  contentUrl: WorkspaceCaptureSignedUrl | null;
};
