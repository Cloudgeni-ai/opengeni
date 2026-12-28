import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

// --- A2 Git request/response (read-only; feeds Pierre diff/tree) -------------
export const GitFileStatusCode = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "untracked",
    "ignored",
    "conflicted",
    "typechange",
  ]),
);

export type GitFileStatusCode = z.infer<typeof GitFileStatusCode>;

export const GitFileStatus = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    oldPath: primitives.nullableString, // for renamed/copied
    index: GitFileStatusCode.nullable(), // staged change (X in porcelain XY)
    worktree: GitFileStatusCode.nullable(), // unstaged change (Y in porcelain XY)
    isConflicted: primitives.boolean.default(false),
  }),
);

export type GitFileStatus = z.infer<typeof GitFileStatus>;

export const GitStatusRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string.default(""), // repo root within workspace (multi-repo support)
  }),
);

export type GitStatusRequest = z.infer<typeof GitStatusRequest>;

export const GitStatusResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    isRepo: primitives.boolean,
    head: primitives.nullableString, // branch name
    // Exact commit object identity. null for unborn/non-repositories; optional
    // only so older adapters and serialized captures remain readable.
    headOid: z.string().nullable().optional(),
    detached: primitives.boolean.default(false),
    upstream: primitives.nullableString,
    ahead: primitives.nonnegativeInteger.default(0),
    behind: primitives.nonnegativeInteger.default(0),
    files: z.array(GitFileStatus),
    revision: primitives.nonnegativeInteger,
  }),
);

export type GitStatusResponse = z.infer<typeof GitStatusResponse>;

// The structured hunk shape that feeds Pierre diff — the whole point of Git.
export const GitDiffLineType = /* @__PURE__ */ defineSchema(() =>
  z.enum(["context", "add", "del", "meta"]),
);

export type GitDiffLineType = z.infer<typeof GitDiffLineType>;

export const GitDiffLine = /* @__PURE__ */ defineSchema(() =>
  z.object({
    type: GitDiffLineType,
    // null on the side that doesn't have the line (add => oldNo null; del => newNo null)
    oldNo: z.number().int().positive().nullable(),
    newNo: z.number().int().positive().nullable(),
    text: primitives.string, // line WITHOUT leading +/-/space marker
  }),
);

export type GitDiffLine = z.infer<typeof GitDiffLine>;

export const GitDiffHunk = /* @__PURE__ */ defineSchema(() =>
  z.object({
    oldStart: primitives.nonnegativeInteger,
    oldLines: primitives.nonnegativeInteger,
    newStart: primitives.nonnegativeInteger,
    newLines: primitives.nonnegativeInteger,
    header: primitives.string, // the @@ ... @@ section heading
    lines: z.array(GitDiffLine),
  }),
);

export type GitDiffHunk = z.infer<typeof GitDiffHunk>;

export const GitFileDiff = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    oldPath: primitives.nullableString,
    status: GitFileStatusCode,
    isBinary: primitives.boolean.default(false),
    isImage: primitives.boolean.default(false),
    additions: primitives.nonnegativeInteger,
    deletions: primitives.nonnegativeInteger,
    hunks: z.array(GitDiffHunk), // empty if binary or truncated
    truncated: primitives.boolean.default(false), // diff exceeded maxBytes; hunks omitted
  }),
);

export type GitFileDiff = z.infer<typeof GitFileDiff>;

export const GitDiffRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string.default(""), // repo root
    // diff selectors, mutually exclusive precedence: refs > staged > worktree
    staged: primitives.boolean.default(false), // --cached (index vs HEAD)
    // Workspace review includes after-images that ordinary `git diff` omits.
    // Explicit so commit/staged consumers keep native Git semantics by default.
    includeUntracked: primitives.boolean.default(false),
    fromRef: z.string().optional(),
    toRef: z.string().optional(),
    // With fromRef: compare against the merge base of fromRef and toRef (HEAD
    // when toRef is omitted, then including the working tree), i.e. only the
    // changes made on this branch, like a pull request. Without it a branch that
    // is behind fromRef also shows every later change on fromRef, reversed.
    mergeBase: primitives.boolean.default(false),
    pathspec: z.array(primitives.string).default([]),
    contextLines: z.number().int().min(0).max(10).default(3),
    maxBytesPerFile: primitives.positiveInteger.max(2 * 1024 * 1024).default(512 * 1024),
  }),
);

export type GitDiffRequest = z.infer<typeof GitDiffRequest>;

export const GitDiffResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    files: z.array(GitFileDiff),
    revision: primitives.nonnegativeInteger,
  }),
);

export type GitDiffResponse = z.infer<typeof GitDiffResponse>;

/** One repository read unit: status metadata plus an optional comparison.
 * Multiple units execute behind one Channel-A lease and preserve input order. */
export const GitReadBatchItemRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: GitStatusRequest,
    diff: GitDiffRequest.optional(),
  }),
);

export type GitReadBatchItemRequest = z.infer<typeof GitReadBatchItemRequest>;

export const GitReadBatchRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    requests: z.array(GitReadBatchItemRequest).min(1).max(32),
  }),
);

export type GitReadBatchRequest = z.infer<typeof GitReadBatchRequest>;

export const GitReadBatchItemResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: GitStatusResponse,
    diff: GitDiffResponse.optional(),
  }),
);

export type GitReadBatchItemResponse = z.infer<typeof GitReadBatchItemResponse>;

export const GitReadBatchResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    results: z.array(GitReadBatchItemResponse),
  }),
);

export type GitReadBatchResponse = z.infer<typeof GitReadBatchResponse>;
