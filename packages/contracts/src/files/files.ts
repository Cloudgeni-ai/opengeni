import { z } from "zod";
import * as primitives from "../primitives";
import { AppShotCapture } from "../app-shot";
import { defineSchema } from "../define-schema";
import { FileAccess } from "../file-access";

export const FileStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending_upload", "ready", "failed", "expired", "deleted"]),
);

export type FileStatus = z.infer<typeof FileStatus>;

export const FileUploadStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending", "cleanup_pending", "completed", "expired", "failed"]),
);

export type FileUploadStatus = z.infer<typeof FileUploadStatus>;

/** A long text pasted into the composer and sent as a file: its line count. */
export const PastedTextInfo = /* @__PURE__ */ defineSchema(() =>
  z.object({ lines: primitives.positiveInteger.max(2_147_483_647) }),
);

export type PastedTextInfo = z.infer<typeof PastedTextInfo>;

export const FileAsset = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** "personal" is Only me: only its owner can open it. */
    scope: z.enum(["workspace", "personal"]).optional(),
    /**
     * The person the file belongs to, who alone can share it or limit it to
     * themselves. Null for older shared files and output made without a person.
     */
    ownerSubjectId: z.string().min(1).max(1024).nullable().optional(),
    /**
     * An Only me file's other workspaces of the organization where it also
     * works, besides the one that stores it and its owner's Personal
     * workspace; null for every workspace (files from before this list
     * existed). Absent for workspace files, which work only in their
     * workspace.
     */
    reachWorkspaceIds: z.array(primitives.uuid).nullable().optional(),
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    status: FileStatus,
    filename: primitives.string,
    safeFilename: primitives.string,
    contentType: primitives.string,
    sizeBytes: primitives.nonnegativeInteger,
    sha256: primitives.nullableString,
    bucket: primitives.string,
    objectKey: primitives.string,
    createdAt: primitives.string,
    updatedAt: primitives.string,
    /** Present on upload, publish and sharing results: who can open the file. */
    access: FileAccess.optional(),
    /** A screenshot sent as an app-shot: the window it shows and what it said. */
    appShot: AppShotCapture.optional(),
    /** A long text the person pasted, sent as a file: how many lines it had. */
    pastedText: PastedTextInfo.optional(),
  }),
);

export type FileAsset = z.infer<typeof FileAsset>;

export const FileListRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      scope: z.enum(["all", "workspace", "personal"]).default("all"),
      limit: z.number().int().min(1).max(50).default(30),
      cursor: z.string().max(2048).optional(),
    })
    .strict(),
);

export type FileListRequest = z.input<typeof FileListRequest>;

export const FileListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    files: z.array(FileAsset),
    nextCursor: primitives.nullableString,
  }),
);

export type FileListResponse = z.infer<typeof FileListResponse>;

/**
 * Largest file (raw bytes) the model may receive inline. Inline delivery needs
 * a sha256 that pins the bytes, so an upload completed without a client digest
 * gets a server-computed one up to this size.
 */
export const MAX_INLINE_MODEL_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const CreateFileUploadRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /**
     * Who can open the file: "personal" (Only me) or "workspace". Omitted, a
     * person's upload is shared with the workspace and an agent's upload
     * follows its chat (Only me in an Only me chat).
     */
    scope: z.enum(["workspace", "personal"]).optional(),
    filename: primitives.nonEmptyString,
    contentType: primitives.nonEmptyString,
    sizeBytes: primitives.positiveInteger,
    sha256: z.string().min(1).optional(),
    /**
     * The upload is an app-shot: an image of another app's window plus what
     * the window said. Stored with the file once and never changed. Only for
     * images.
     */
    appShot: AppShotCapture.optional(),
    /**
     * The upload is a long text the person pasted, with its line count, so the
     * message can read "Pasted text · 31 lines". Stored with the file once.
     * Ignored for anything that isn't text.
     */
    pastedText: PastedTextInfo.optional(),
    /**
     * The uploader can send the file in signed parts. A large file then gets
     * `parts` in the response instead of one PUT, so it can exceed what one
     * PUT to the storage backend accepts (5 GB on S3) and a failed part can be
     * sent again on its own.
     */
    multipart: primitives.boolean.optional(),
  }),
);

export type CreateFileUploadRequest = z.infer<typeof CreateFileUploadRequest>;

/** One signed part PUT of a file upload: the file's bytes from `offset` for
 * `sizeBytes`, sent with `requiredHeaders`. */
export const FileUploadPart = /* @__PURE__ */ defineSchema(() =>
  z.object({
    partNumber: primitives.positiveInteger,
    offset: primitives.nonnegativeInteger,
    sizeBytes: primitives.positiveInteger,
    url: z.string().url(),
    requiredHeaders: z.record(primitives.string, primitives.string),
  }),
);

export type FileUploadPart = z.infer<typeof FileUploadPart>;

export const CreateFileUploadResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    fileId: primitives.uuid,
    uploadId: primitives.uuid,
    /** The one PUT that uploads the file. With `parts`, the first part's URL:
     * upload every part instead. */
    putUrl: z.string().url(),
    requiredHeaders: z.record(primitives.string, primitives.string),
    expiresAt: primitives.string,
    /** The largest file this upload accepts: what the storage backend stores
     * per object for an uploader that sends parts, else one PUT's limit. */
    maxSizeBytes: primitives.positiveInteger,
    /**
     * Present only when the request set `multipart` and the file is large
     * enough to upload in parts: PUT each part's byte range to its URL (in
     * any order, any part again after a failure), then complete the upload.
     */
    parts: z.array(FileUploadPart).optional(),
    /** Who will be able to open the file once it is uploaded. */
    access: FileAccess.optional(),
  }),
);

export type CreateFileUploadResponse = z.infer<typeof CreateFileUploadResponse>;

export const CompleteFileUploadResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    file: FileAsset,
  }),
);

export type CompleteFileUploadResponse = z.infer<typeof CompleteFileUploadResponse>;

export const UpdateFileVisibilityResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    file: FileAsset,
  }),
);

export type UpdateFileVisibilityResponse = z.infer<typeof UpdateFileVisibilityResponse>;

export const UpdateFileReachResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    file: FileAsset,
  }),
);

export type UpdateFileReachResponse = z.infer<typeof UpdateFileReachResponse>;

/** The file, its place in Artifacts and its stored copy are deleted for good. */
export const DeleteFileResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ deleted: z.literal(true) }),
);

export type DeleteFileResponse = z.infer<typeof DeleteFileResponse>;

export const FileDownloadUrlResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    url: z.string().url(),
    expiresAt: primitives.string,
  }),
);

export type FileDownloadUrlResponse = z.infer<typeof FileDownloadUrlResponse>;
