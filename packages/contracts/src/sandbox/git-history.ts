import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { FsEncoding } from "./file-system";
import { GitFileDiff } from "./git";

export const GitLogRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string.default(""),
    ref: primitives.string.default("HEAD"),
    maxCount: z.number().int().positive().max(1_000).default(100),
    skip: primitives.nonnegativeInteger.default(0),
    pathspec: z.array(primitives.string).default([]),
  }),
);

export type GitLogRequest = z.infer<typeof GitLogRequest>;

export const GitCommit = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sha: primitives.string,
    shortSha: primitives.string,
    parents: z.array(primitives.string),
    author: z.object({
      name: primitives.string,
      email: primitives.string,
      timestamp: z.number().int(),
    }),
    committer: z.object({
      name: primitives.string,
      email: primitives.string,
      timestamp: z.number().int(),
    }),
    subject: primitives.string,
    body: primitives.string,
    refs: z.array(primitives.string).default([]), // decorations: branch/tag pointers
  }),
);

export type GitCommit = z.infer<typeof GitCommit>;

export const GitLogResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    commits: z.array(GitCommit),
    hasMore: primitives.boolean,
  }),
);

export type GitLogResponse = z.infer<typeof GitLogResponse>;

export const GitShowRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    path: primitives.string.default(""),
    ref: primitives.string, // a commit/tag/tree-ish
    filePath: z.string().optional(), // ref + filePath => raw blob ("open file at commit")
    encoding: FsEncoding.default("utf8"),
    maxBytesPerFile: primitives.positiveInteger.max(2 * 1024 * 1024).default(512 * 1024),
  }),
);

export type GitShowRequest = z.infer<typeof GitShowRequest>;

export const GitShowResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    commit: GitCommit.nullable(), // null when fetching a raw blob
    files: z.array(GitFileDiff), // commit diff vs first parent
    // True when the commit changed more files than `files` lists.
    filesTruncated: primitives.boolean.optional(),
    blob: z
      .object({
        content: primitives.string,
        encoding: FsEncoding,
        sizeBytes: z.number().int(),
        truncated: primitives.boolean,
      })
      .nullable(),
    revision: primitives.nonnegativeInteger,
  }),
);

export type GitShowResponse = z.infer<typeof GitShowResponse>;
