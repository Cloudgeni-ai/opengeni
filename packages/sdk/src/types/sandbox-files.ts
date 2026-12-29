import type { RetainedArtifactReference } from "./artifacts";
import type { FileAccess } from "./files";

// A2 FileSystem request/response.
export type FsNodeType = "file" | "dir" | "symlink" | "other";

export type FsTreeNode = {
  name: string;
  path: string;
  type: FsNodeType;
  sizeBytes: number | null;
  mtimeMs: number | null;
  mode: number | null;
  children?: FsTreeNode[] | undefined;
  truncated: boolean;
};

export type FsEncoding = "utf8" | "base64";

export type FileSystemRouteIdentity = {
  epoch: number;
  root: string;
};

export type FsListRequest = {
  path?: string;
  depth?: number;
  maxEntries?: number;
  includeHidden?: boolean;
  route?: FileSystemRouteIdentity;
};

export type FsListResponse = {
  root: FsTreeNode;
  revision: number;
  truncated: boolean;
};

export type FsListBatchRequest = { requests: FsListRequest[] };

export type FsListBatchResponse = { results: FsListResponse[] };

export type FsReadRequest = {
  path: string;
  /** Confine this read to the session's working directory, refusing symlinks. */
  workspaceOnly?: boolean;
  encoding?: FsEncoding;
  maxBytes?: number;
  route?: FileSystemRouteIdentity;
};

export type FsReadResponse = {
  path: string;
  encoding: FsEncoding;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  isBinary: boolean;
  revision: number;
};

/** The largest object any supported storage backend stores. */
export const SANDBOX_FILE_ARTIFACT_MAX_BYTES = 4000 * 1024 ** 2 * 50_000;

export type PublishSandboxFileArtifactRequest = {
  path: string;
  /** Who can open the file. Omitted: the chat's own audience. */
  visibility?: "private" | "workspace";
};

export type SandboxFileArtifactReceipt = {
  type: "sandbox_file";
  sandboxPath: string;
  filename: string;
  artifact: RetainedArtifactReference;
  /** Who can open the file; absent from receipts made before files had audiences. */
  access?: FileAccess | undefined;
};

/** A large sandbox file still being read where it lives (`reading`: hashed
 * before its upload starts) or uploading from there (`uploading`), as HTTP
 * 202 to a publish with respondAsync=true. Publishing the same path again
 * while it runs joins the same read or upload. */
export type SandboxFileArtifactUploadProgress = {
  type: "sandbox_file_upload";
  state: "reading" | "uploading";
  sandboxPath: string;
  filename: string;
  sizeBytes: number;
  transferredBytes: number;
  retryAfterMs: number;
};

export type FsWriteRequest = {
  path: string;
  encoding?: FsEncoding;
  content: string;
  overwrite?: boolean;
  createParents?: boolean;
  route?: FileSystemRouteIdentity;
};

export type FsWriteResponse = {
  path: string;
  sizeBytes: number;
  revision: number;
};

export type FsDeleteRequest = {
  path: string;
  recursive?: boolean;
  route?: FileSystemRouteIdentity;
};

export type FsDeleteResponse = { revision: number };

export type FsMoveRequest = {
  path: string;
  newPath: string;
  overwrite?: boolean;
  createParents?: boolean;
  route?: FileSystemRouteIdentity;
};

export type FsMoveResponse = {
  path: string;
  newPath: string;
  revision: number;
};

export type FsMkdirRequest = {
  path: string;
  recursive?: boolean;
  route?: FileSystemRouteIdentity;
};

export type FsMkdirResponse = { path: string; revision: number };
