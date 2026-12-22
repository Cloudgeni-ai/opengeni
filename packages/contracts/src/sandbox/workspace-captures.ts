import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { FsEncoding, FsTreeNode } from "./file-system";
import { GitFileDiff, GitFileStatus, GitFileStatusCode } from "./git";

// ─── Workbench v2 turn-end workspace capture ────────────
// A capture is a point-in-time snapshot of the session workspace's CHANGES,
// probed live off the box at turn end (detectRepos → gitStatus/gitDiff → fsRead
// after-images → fsList tree index). It is the cold/offline read source that
// lets the workbench paint instantly with zero machine round-trips. Live always
// wins when the box is warm; a capture is a labelled cache, never a replacement.
// This is the shape the M1 worker writes and the M2 API serves inline.

// One touched file in the capture. `contentRef` is the content-addressed storage
// key of its after-image blob (shared across revisions → the GC set-difference
// key). Deleted / binary / >5MB (tooLarge) files carry no contentRef; the UI
// renders "too large — open live" for tooLarge, and the diff hunks for the rest.
export const WorkspaceCaptureFile = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    status: GitFileStatusCode,
    // sha256 of the captured after-image bytes; null when deleted / tooLarge.
    hash: primitives.nullableString,
    // git blob sha of the HEAD version — the wake-on-edit flush guard (design
    // §10.1). null when the path is new/untracked (no HEAD blob).
    baseHash: primitives.nullableString,
    // Content-addressed storage key of the after-image; null when deleted /
    // tooLarge / binary (no inline content captured).
    contentRef: primitives.nullableString,
    sizeBytes: primitives.nonnegativeInteger,
    isBinary: primitives.boolean.default(false),
    // >5MB per-file content guard tripped: content NOT captured, render "open live".
    tooLarge: primitives.boolean.default(false),
    deleted: primitives.boolean.default(false),
  }),
);

export type WorkspaceCaptureFile = z.infer<typeof WorkspaceCaptureFile>;

// One repo discovered in the workspace. `diff` is the working/index surface vs
// HEAD; `branchDiff`, when available, is the complete current branch vs the
// remote default branch and therefore retains committed agent work. `status`
// is the full porcelain file list. root "" = the workspace root repo.
export const WorkspaceCaptureRepo = /* @__PURE__ */ defineSchema(() =>
  z.object({
    root: primitives.string,
    head: primitives.nullableString,
    // Exact HEAD commit object identity. null for unborn repositories; optional
    // for workspace captures written before commit identity was retained.
    headOid: z.string().nullable().optional(),
    detached: primitives.boolean.default(false),
    upstream: primitives.nullableString,
    ahead: primitives.nonnegativeInteger.default(0),
    behind: primitives.nonnegativeInteger.default(0),
    status: z.array(GitFileStatus),
    diff: z.array(GitFileDiff),
    branchDiff: z.array(GitFileDiff).optional(),
  }),
);

export type WorkspaceCaptureRepo = z.infer<typeof WorkspaceCaptureRepo>;

export const WorkspaceCaptureDegradedReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "repository_discovery_command_failed",
    "repository_discovery_timed_out",
    "repository_discovery_result_limit_exceeded",
    "repository_read_unavailable",
  ]),
);

export type WorkspaceCaptureDegradedReason = z.infer<typeof WorkspaceCaptureDegradedReason>;

// Rollup counters — carried on the row (jsonb) and the announce event so the UI
// can reserve layout (no layout shift) before fetching the manifest.
export const WorkspaceCaptureStats = /* @__PURE__ */ defineSchema(() =>
  z.object({
    repoCount: primitives.nonnegativeInteger,
    fileCount: primitives.nonnegativeInteger,
    additions: primitives.nonnegativeInteger,
    deletions: primitives.nonnegativeInteger,
    totalBytes: primitives.nonnegativeInteger,
    tooLargeCount: primitives.nonnegativeInteger,
    binaryCount: primitives.nonnegativeInteger,
    treeEntryCount: primitives.nonnegativeInteger,
    treeTruncated: primitives.boolean.default(false),
    durationMs: primitives.nonnegativeInteger,
    // sha256 over the change surface (per-file path/hash/status + per-repo diff
    // summary, tree/mtime excluded). The empty-turn gate skips a capture whose
    // fingerprint equals the previous revision's — "no new revision when nothing
    // changed" holds even when the tree stays dirty across read-only turns.
    fingerprint: z.string().optional(),
  }),
);

export type WorkspaceCaptureStats = z.infer<typeof WorkspaceCaptureStats>;

// The single manifest blob (one per revision). Holds everything the workbench
// needs for a cold paint: the tree index, per-repo status+diff, and the file
// index (after-image refs). The M2 API serves this inline when small (≤2MB).
// A capture never publishes a manifest larger than
// WORKSPACE_CAPTURE_MANIFEST_MAX_BYTES: diff hunks are shed (the entry is kept
// with `truncated: true`) until it fits, so every reader can afford to parse
// one. The API never parses a larger (legacy) manifest.
export const WORKSPACE_CAPTURE_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

export const WorkspaceCaptureManifest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    version: z.literal(1),
    revision: primitives.nonnegativeInteger,
    capturedAt: primitives.string,
    turnId: primitives.nullableString,
    leaseEpoch: primitives.nonnegativeInteger,
    treeIndex: FsTreeNode,
    treeTruncated: primitives.boolean.default(false),
    repos: z.array(WorkspaceCaptureRepo),
    files: z.array(WorkspaceCaptureFile),
    stats: WorkspaceCaptureStats,
  }),
);

export type WorkspaceCaptureManifest = z.infer<typeof WorkspaceCaptureManifest>;

// Announce-only event payload. Metadata only — never content.
export const WorkspaceRevisionCapturedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revision: primitives.nonnegativeInteger,
    turnId: primitives.nullableString,
    capturedAt: primitives.string,
    leaseEpoch: primitives.nonnegativeInteger,
    stats: WorkspaceCaptureStats,
  }),
);

export type WorkspaceRevisionCapturedPayload = z.infer<typeof WorkspaceRevisionCapturedPayload>;

export const WorkspaceRevisionDegradedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revision: primitives.nonnegativeInteger,
    turnId: primitives.nullableString,
    capturedAt: primitives.string,
    leaseEpoch: primitives.nonnegativeInteger,
    reason: WorkspaceCaptureDegradedReason,
  }),
);

export type WorkspaceRevisionDegradedPayload = z.infer<typeof WorkspaceRevisionDegradedPayload>;

// --- M2 capture READ API -------------------------------------
// A short-TTL signed GET URL minted PER REQUEST (never stored). The manifest is
// served inline for the ≤2MB common case (the <200ms one-round-trip paint); a
// >2MB manifest and a >256KB single-file after-image fall back to one of these.
export const WorkspaceCaptureSignedUrl = /* @__PURE__ */ defineSchema(() =>
  z.object({
    url: z.string().url(),
    expiresAt: primitives.string,
  }),
);

export type WorkspaceCaptureSignedUrl = z.infer<typeof WorkspaceCaptureSignedUrl>;

// GET …/sessions/:sid/workspace/capture. `{available:false}` when no capture row
// exists yet (or its manifest blob was GC'd) — the client falls back to the
// live/wake path (status-quo behavior, NEVER an error → served 200). When
// available: the row metadata (revision/turn/epoch/stats/size) is always inline;
// the manifest is inline (`manifest`) for the ≤2MB common case and a signed GET
// URL (`manifestUrl`) above that. Exactly one of manifest/manifestUrl is non-null.
export const GetWorkspaceCaptureResponse = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("available", [
    z.object({
      available: z.literal(false),
      // Optional for additive compatibility with older servers. New servers set
      // these fields when the newest durable revision is an explicit degraded
      // marker rather than "no capture exists yet".
      degradedReason: WorkspaceCaptureDegradedReason.nullable().optional(),
      revision: z.number().int().nonnegative().nullable().optional(),
      capturedAt: z.string().nullable().optional(),
      turnId: z.string().nullable().optional(),
      leaseEpoch: z.number().int().nonnegative().nullable().optional(),
    }),
    z.object({
      available: z.literal(true),
      revision: primitives.nonnegativeInteger,
      capturedAt: primitives.string,
      turnId: primitives.nullableString,
      leaseEpoch: primitives.nonnegativeInteger,
      sizeBytes: primitives.nonnegativeInteger,
      stats: WorkspaceCaptureStats,
      manifest: WorkspaceCaptureManifest.nullable().default(null),
      manifestUrl: WorkspaceCaptureSignedUrl.nullable().default(null),
    }),
  ]),
);

export type GetWorkspaceCaptureResponse = z.infer<typeof GetWorkspaceCaptureResponse>;

// GET …/sessions/:sid/workspace/capture/file?path=…&revision=…. A single
// after-image resolved from the (revision|latest) manifest. The file metadata
// (from the manifest entry) is always present; `content` is inline for ≤256KB
// (base64 for binary, utf8 otherwise), else a signed GET URL (`contentUrl`) to
// the raw content-addressed blob. A tooLarge marker (or a captured file with no
// content blob — e.g. the after-image was GC'd) returns metadata only, no
// content and no URL. Path-not-in-manifest / deleted → 404 at the route (not
// represented here).
export const GetWorkspaceCaptureFileResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    revision: primitives.nonnegativeInteger,
    status: GitFileStatusCode,
    hash: primitives.nullableString,
    baseHash: primitives.nullableString,
    sizeBytes: primitives.nonnegativeInteger,
    isBinary: primitives.boolean,
    tooLarge: primitives.boolean,
    encoding: FsEncoding.nullable().default(null), // set iff content is inline
    content: primitives.nullableString.default(null), // inline ≤256KB (per encoding)
    contentUrl: WorkspaceCaptureSignedUrl.nullable().default(null), // signed >256KB
  }),
);

export type GetWorkspaceCaptureFileResponse = z.infer<typeof GetWorkspaceCaptureFileResponse>;
