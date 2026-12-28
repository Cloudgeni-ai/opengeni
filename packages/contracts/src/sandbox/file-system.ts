import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

// --- A2 FileSystem request/response (NOT events; returned inline) ------------
export const FsNodeType = /* @__PURE__ */ defineSchema(() =>
  z.enum(["file", "dir", "symlink", "other"]),
);

export type FsNodeType = z.infer<typeof FsNodeType>;

/** Optional identity copied from one stream-capabilities response. File callers
 * use it to fail with a retryable route conflict instead of reinterpreting a
 * canonical path after the selected sandbox or effective root changes. */
export const FileSystemRouteIdentity = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      epoch: primitives.nonnegativeInteger,
      root: z.string().min(1).max(4_096),
    })
    .strict(),
);

export type FileSystemRouteIdentity = z.infer<typeof FileSystemRouteIdentity>;

// The Pierre-tree node. `children` is present only when the dir was listed with
// depth>0; the tree lazy-expands via repeated depth-1 lists at deeper paths.
export interface FsTreeNode {
  name: string;
  // Same namespace as the request: workspace-relative for relative requests,
  // canonical target path for requests rooted at FileSystem.root.
  path: string;
  type: z.infer<typeof FsNodeType>;
  sizeBytes: number | null; // null for dirs
  mtimeMs: number | null;
  mode: number | null; // unix mode bits, for Pierre tree icons/perms
  children?: FsTreeNode[] | undefined;
  truncated: boolean; // dir had more entries than the cap
}

export const FsTreeNode: z.ZodType<FsTreeNode> = z.lazy(() =>
  z.object({
    name: primitives.string,
    path: primitives.string,
    type: FsNodeType,
    sizeBytes: z.number().int().nonnegative().nullable(),
    mtimeMs: z.number().int().nonnegative().nullable(),
    mode: z.number().int().nullable(),
    children: z.array(FsTreeNode).optional(),
    truncated: primitives.boolean.default(false),
  }),
) as z.ZodType<FsTreeNode>;

export const FsListRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // "" = workspace root; canonical absolute paths must stay within the
    // selected target's advertised FileSystem.root.
    path: primitives.string.default(""),
    depth: z.number().int().min(0).max(8).default(1),
    maxEntries: z.number().int().positive().max(20_000).default(2_000),
    includeHidden: primitives.boolean.default(true),
    route: FileSystemRouteIdentity.optional(),
  }),
);

export type FsListRequest = z.infer<typeof FsListRequest>;

export const FsListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    root: FsTreeNode,
    revision: primitives.nonnegativeInteger,
    truncated: primitives.boolean, // global cap hit
  }),
);

export type FsListResponse = z.infer<typeof FsListResponse>;

/** Several independent directory listings served behind one Channel-A lease.
 * The response order exactly matches `requests`; callers can paint a root and
 * hydrate a bounded lazy-tree frontier without repeating provider attach work. */
export const FsListBatchRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    requests: z.array(FsListRequest).min(1).max(16),
  }),
);

export type FsListBatchRequest = z.infer<typeof FsListBatchRequest>;

export const FsListBatchResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    results: z.array(FsListResponse),
  }),
);

export type FsListBatchResponse = z.infer<typeof FsListBatchResponse>;

export const FsEncoding = /* @__PURE__ */ defineSchema(() => z.enum(["utf8", "base64"]));

export type FsEncoding = z.infer<typeof FsEncoding>;

export const FsReadRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    /** Narrow this read to the selected working directory without following symlinks. */
    workspaceOnly: primitives.optionalBoolean,
    encoding: FsEncoding.default("utf8"),
    maxBytes: primitives.positiveInteger.max(25 * 1024 * 1024).default(5 * 1024 * 1024),
    route: FileSystemRouteIdentity.optional(),
  }),
);

export type FsReadRequest = z.infer<typeof FsReadRequest>;

export const FsReadResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    encoding: FsEncoding,
    content: primitives.string, // text or base64 per encoding
    sizeBytes: primitives.nonnegativeInteger, // bytes returned (== content size)
    truncated: primitives.boolean, // sizeBytes hit maxBytes; content is the prefix
    isBinary: primitives.boolean, // sniffed NUL byte in first 8KB
    revision: primitives.nonnegativeInteger,
  }),
);

export type FsReadResponse = z.infer<typeof FsReadResponse>;

export const FsWriteRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    encoding: FsEncoding.default("utf8"),
    content: primitives.string,
    overwrite: primitives.boolean.default(true), // false + existing path => 409
    createParents: primitives.boolean.default(true),
    route: FileSystemRouteIdentity.optional(),
  }),
);

export type FsWriteRequest = z.infer<typeof FsWriteRequest>;

export const FsWriteResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    sizeBytes: primitives.nonnegativeInteger,
    revision: primitives.nonnegativeInteger, // == the fs.changed revision
  }),
);

export type FsWriteResponse = z.infer<typeof FsWriteResponse>;

export const FsDeleteRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    recursive: primitives.boolean.default(false), // required true to delete a non-empty dir
    route: FileSystemRouteIdentity.optional(),
  }),
);

export type FsDeleteRequest = z.infer<typeof FsDeleteRequest>;

export const FsDeleteResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revision: primitives.nonnegativeInteger,
  }),
);

export type FsDeleteResponse = z.infer<typeof FsDeleteResponse>;

export const FsMoveRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    newPath: primitives.string,
    overwrite: primitives.boolean.default(false), // false + existing destination => 409
    createParents: primitives.boolean.default(true),
    route: FileSystemRouteIdentity.optional(),
  }),
);

export type FsMoveRequest = z.infer<typeof FsMoveRequest>;

export const FsMoveResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    newPath: primitives.string,
    revision: primitives.nonnegativeInteger, // == the fs.changed revision
  }),
);

export type FsMoveResponse = z.infer<typeof FsMoveResponse>;

export const FsMkdirRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    recursive: primitives.boolean.default(true), // false + existing path => 400
    route: FileSystemRouteIdentity.optional(),
  }),
);

export type FsMkdirRequest = z.infer<typeof FsMkdirRequest>;

export const FsMkdirResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string,
    revision: primitives.nonnegativeInteger, // == the fs.changed revision
  }),
);

export type FsMkdirResponse = z.infer<typeof FsMkdirResponse>;
