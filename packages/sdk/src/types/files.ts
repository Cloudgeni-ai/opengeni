// --- Files ---------------------------------------------------------------------

export type FileStatus = "pending_upload" | "ready" | "failed" | "expired" | "deleted";

export type FileListRequest = {
  scope?: "all" | "workspace" | "personal";
  limit?: number;
  cursor?: string;
};

export type FileListResponse = {
  files: FileAsset[];
  nextCursor: string | null;
};

/**
 * Who can open a file: only its owner ("private", Only me) or everyone in the
 * workspace, with one plain sentence saying so.
 */
export type FileAccess = {
  visibility: "private" | "workspace";
  whoCanOpen: string;
};

/** A long text pasted into the composer and sent as a file: its line count. */
export type PastedTextInfo = {
  lines: number;
};

/**
 * An app-shot: a screenshot of another app's window, sent from a desktop app,
 * with the window it shows and the text the window exposed. Stored with the
 * file once and never changed.
 */
export type AppShotCapture = {
  /** The app's name as the system shows it. */
  app: string;
  /** The app's stable identifier, where the system has one (macOS bundle id). */
  bundleId?: string | undefined;
  /** The window title; empty when the window has none. */
  title: string;
  /** ISO timestamp. */
  capturedAt: string;
  platform: "macos" | "windows" | "linux";
  /** Text read through accessibility, at most 32,000 characters. */
  text?: string | undefined;
  /** The window had more text than was kept. */
  textTruncated?: boolean | undefined;
  /** The window as the system identifies it. */
  window?: { processId: number; windowId: number } | undefined;
  /** The computer the window is on, when connected to this workspace. */
  computer?: { name: string; sandboxId?: string | undefined } | undefined;
  /**
   * A web browser window's page address (http or https) and, when the computer
   * is connected, the browser profiles connected from it (at most 10) by the
   * attached browser device id browser tools use.
   */
  browser?:
    | {
        url: string;
        profiles?: { deviceId: string; name: string }[] | undefined;
      }
    | undefined;
};

export type FileAsset = {
  /** "personal" is Only me: only its owner can open it. */
  scope?: "workspace" | "personal" | undefined;
  /** The person who alone can share the file or limit it to themselves. */
  ownerSubjectId?: string | null | undefined;
  /**
   * An Only me file's other workspaces of the organization where it also
   * works, besides the one that stores it and its owner's Personal workspace;
   * null for every workspace. Absent for workspace files.
   */
  reachWorkspaceIds?: string[] | null | undefined;
  id: string;
  workspaceId: string;
  status: FileStatus;
  filename: string;
  safeFilename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
  bucket: string;
  objectKey: string;
  createdAt: string;
  updatedAt: string;
  /** Present on upload, publish and sharing results: who can open the file. */
  access?: FileAccess | undefined;
  /** A screenshot sent as an app-shot: the window it shows and what it said. */
  appShot?: AppShotCapture | undefined;
  /** A long text the person pasted, sent as a file: how many lines it had. */
  pastedText?: PastedTextInfo | undefined;
};

export type UpdateFileVisibilityRequest = {
  visibility: "private" | "workspace";
};

export type UpdateFileVisibilityResponse = { file: FileAsset };

/** Where an Only me file works besides its own workspace and its owner's Personal workspace. */
export type UpdateFileReachRequest = {
  /** The owner's other workspaces of this organization; null for all of them. */
  reachWorkspaceIds: string[] | null;
};

export type UpdateFileReachResponse = { file: FileAsset };

/** The file, its place in Artifacts and its stored copy are deleted for good. */
export type DeleteFileResponse = { deleted: true };

export type CreateFileUploadRequest = {
  scope?: "workspace" | "personal";
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256?: string | undefined;
  /** The upload is an app-shot (images only). */
  appShot?: AppShotCapture | undefined;
  /** The upload is a long pasted text (text files only), with its line count. */
  pastedText?: PastedTextInfo | undefined;
  /** The uploader can send the file in signed parts; a large file then gets
   * `parts` instead of one PUT and may exceed one PUT's storage limit. */
  multipart?: boolean | undefined;
};

/** One signed part PUT: the file's bytes from `offset` for `sizeBytes`. */
export type FileUploadPart = {
  partNumber: number;
  offset: number;
  sizeBytes: number;
  url: string;
  requiredHeaders: Record<string, string>;
};

export type CreateFileUploadResponse = {
  fileId: string;
  uploadId: string;
  /** Pre-signed PUT URL for the file bytes (direct to object storage). */
  putUrl: string;
  /** Headers that MUST be sent with the PUT for the signature to validate. */
  requiredHeaders: Record<string, string>;
  expiresAt: string;
  maxSizeBytes: number;
  /** With `multipart`, a large file's parts: PUT each byte range to its URL
   * (any part again after a failure), then complete the upload. */
  parts?: FileUploadPart[] | undefined;
  /** Who will be able to open the file once uploaded. */
  access?: FileAccess | undefined;
};

export type CompleteFileUploadResponse = {
  file: FileAsset;
};

export type FileDownloadUrlResponse = {
  url: string;
  expiresAt: string;
};

/** Where a {@link FileUploadSource} sends its bytes: the signed object-storage PUT. */
export type FileUploadTarget = {
  /** Pre-signed URL; it carries its own authority, so send no API credentials or cookies. */
  url: string;
  /** Headers the PUT must carry exactly (the signature covers them, content type included). */
  headers: Record<string, string>;
  /** Exact number of bytes the PUT must send. */
  sizeBytes: number;
  /** Aborted when the upload's deadline passes; stop the transfer then. */
  signal: AbortSignal;
};

/**
 * File bytes the caller sends itself, for example a native upload streamed
 * from disk with progress, so a long video never has to be held in memory.
 * The SDK still opens and completes the upload; `send` performs only the
 * signed PUT and reports its HTTP status.
 */
export type FileUploadSource = {
  /** Exact size of the bytes `send` will PUT. */
  sizeBytes: number;
  send(target: FileUploadTarget): Promise<{ status: number }>;
};

/** Bytes accepted by the `uploadFile` helper. */
export type FileUploadData = Blob | ArrayBuffer | Uint8Array | string | FileUploadSource;

export type UploadFileInput = {
  scope?: "workspace" | "personal";
  filename: string;
  contentType: string;
  data: FileUploadData;
  /**
   * Hex SHA-256 of the bytes. Computed from `data` when omitted, except for a
   * {@link FileUploadSource}, whose bytes the SDK never reads: without one the
   * server records the digest itself for files small enough to show the model inline.
   */
  sha256?: string | undefined;
  /** Optional deadline for the signed object-storage PUT. */
  timeoutMs?: number | undefined;
  /** Cancels the upload: the step in flight is aborted and the call rejects. */
  signal?: AbortSignal | undefined;
  /** The upload is an app-shot (images only): the window it shows and what it said. */
  appShot?: AppShotCapture | undefined;
  /** The upload is a long pasted text (text files only), with its line count. */
  pastedText?: PastedTextInfo | undefined;
};
