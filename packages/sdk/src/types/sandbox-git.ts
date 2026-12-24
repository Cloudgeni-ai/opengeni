import type { FsEncoding } from "./sandbox-files";

// A2 Git request/response (the Pierre-diff feed).
export type GitFileStatusCode =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "ignored"
  | "conflicted"
  | "typechange";

export type GitFileStatus = {
  path: string;
  oldPath: string | null;
  index: GitFileStatusCode | null;
  worktree: GitFileStatusCode | null;
  isConflicted: boolean;
};

export type GitStatusRequest = { path?: string };

export type GitStatusResponse = {
  isRepo: boolean;
  head: string | null;
  /** Exact commit object identity. null for unborn/non-repositories; absent on
   *  legacy adapters. */
  headOid?: string | null | undefined;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  revision: number;
};

export type GitDiffLineType = "context" | "add" | "del" | "meta";

export type GitDiffLine = {
  type: GitDiffLineType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
};

export type GitDiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: GitDiffLine[];
};

export type GitFileDiff = {
  path: string;
  oldPath: string | null;
  status: GitFileStatusCode;
  isBinary: boolean;
  isImage: boolean;
  additions: number;
  deletions: number;
  hunks: GitDiffHunk[];
  truncated: boolean;
};

export type GitDiffRequest = {
  path?: string;
  staged?: boolean;
  includeUntracked?: boolean;
  fromRef?: string;
  toRef?: string;
  /** Compare against the merge base of fromRef and toRef (or HEAD and the working tree). */
  mergeBase?: boolean;
  pathspec?: string[];
  contextLines?: number;
  maxBytesPerFile?: number;
};

export type GitDiffResponse = { files: GitFileDiff[]; revision: number };

export type GitReadBatchItemRequest = {
  status: GitStatusRequest;
  diff?: GitDiffRequest;
};

export type GitReadBatchRequest = { requests: GitReadBatchItemRequest[] };

export type GitReadBatchItemResponse = {
  status: GitStatusResponse;
  diff?: GitDiffResponse;
};

export type GitReadBatchResponse = { results: GitReadBatchItemResponse[] };

export type GitLogRequest = {
  path?: string;
  ref?: string;
  maxCount?: number;
  skip?: number;
  pathspec?: string[];
};

export type GitCommit = {
  sha: string;
  shortSha: string;
  parents: string[];
  author: { name: string; email: string; timestamp: number };
  committer: { name: string; email: string; timestamp: number };
  subject: string;
  body: string;
  refs: string[];
};

export type GitLogResponse = { commits: GitCommit[]; hasMore: boolean };

export type GitShowRequest = {
  path?: string;
  ref: string;
  filePath?: string;
  encoding?: FsEncoding;
  maxBytesPerFile?: number;
};

export type GitShowResponse = {
  commit: GitCommit | null;
  files: GitFileDiff[];
  /** True when the commit changed more files than `files` lists. */
  filesTruncated?: boolean | undefined;
  blob: {
    content: string;
    encoding: FsEncoding;
    sizeBytes: number;
    truncated: boolean;
  } | null;
  revision: number;
};
