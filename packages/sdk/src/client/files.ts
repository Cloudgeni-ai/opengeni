import { sha256Hex } from "@opengeni/contracts/values";
import type { ArtifactLinkResolution } from "../artifact-catalog";
import { OpenGeniApiError } from "../errors";
import { invalidApiResponseError } from "../read-retry";
import {
  COMPUTER_SCREENSHOT_MAX_BYTES,
  type CompleteFileUploadResponse,
  type CreateFileUploadRequest,
  type CreateFileUploadResponse,
  type FileAsset,
  type FileDownloadUrlResponse,
  type FileUploadPart,
  RETAINED_OUTPUT_MAX_PAGE_BYTES,
  type RetainedArtifactContent,
  type RetainedArtifactContentOptions,
  type RetainedArtifactDownload,
  type RetainedArtifactDownloadOptions,
  type RetainedArtifactMetadata,
  type RetainedArtifactReference,
  type RetainedScreenshotDownload,
  type RetainedScreenshotDownloadOptions,
  type UpdateFileReachRequest,
  type UpdateFileReachResponse,
  type DeleteFileResponse,
  type UpdateFileVisibilityRequest,
  type UpdateFileVisibilityResponse,
  type UploadFileInput,
} from "../types";
import {
  assertRetainedWorkspaceArtifactReceipt,
  assertSafeArtifactDownloadUrl,
  parseBoundedContentLength,
  readBoundedResponseBytes,
} from "./downloads";
import { EventSourcesApi } from "./event-sources";
import {
  FILE_UPLOAD_DIGEST_MAX_BYTES,
  FILE_UPLOAD_PARTS_IN_FLIGHT,
  FILE_UPLOAD_PART_ATTEMPTS,
  assertBrowserFileUploadSecureContext,
  fileUploadPayload,
  partRetryPause,
  retryablePartFailure,
  sha256ForUpload,
} from "./file-upload";
import type { OpenGeniRequestOptions } from "./options";
import { sessionPath } from "./requests";
import { apiErrorFromResponse, assertApiContractResponse, cancelResponseBody } from "./responses";

/** File upload and download, retained artifacts and their safe delivery. @internal */
export class FilesApi extends EventSourcesApi {
  /** Step 1 of the upload flow: returns the pre-signed PUT target. */
  async beginFileUpload(
    workspaceId: string,
    request: CreateFileUploadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<CreateFileUploadResponse> {
    return await this.requestJson<CreateFileUploadResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/files/uploads`,
      request,
      {},
      options,
    );
  }

  /** Step 3 of the upload flow: server verifies the object and marks it ready. */
  async completeFileUpload(
    workspaceId: string,
    uploadId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<FileAsset> {
    const response = await this.requestJson<CompleteFileUploadResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/files/uploads/${uploadId}/complete`,
      undefined,
      {},
      options,
    );
    return response.file;
  }

  /**
   * The whole upload flow as one call: begin -> PUT the bytes to the signed
   * URL (with its required headers; no API auth is sent to object storage)
   * -> complete. Returns the ready `FileAsset`.
   */
  async uploadFile(workspaceId: string, input: UploadFileInput): Promise<FileAsset> {
    if (
      input.timeoutMs !== undefined &&
      (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)
    ) {
      throw new Error("File upload timeout must be a positive number");
    }
    assertBrowserFileUploadSecureContext();
    const cancelledError = () => new Error("File upload was cancelled.");
    if (input.signal?.aborted) throw cancelledError();
    const withTimeout = async <T>(
      timeoutMs: number,
      operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let onCancel: (() => void) | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error("File upload timed out. Retry the upload."));
        }, timeoutMs);
        // The caller's signal stops the step in flight the same way.
        onCancel = () => {
          controller.abort();
          reject(cancelledError());
        };
        if (input.signal?.aborted) onCancel();
        else input.signal?.addEventListener("abort", onCancel, { once: true });
      });
      try {
        return await Promise.race([operation(controller.signal), timedOut]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (onCancel) input.signal?.removeEventListener("abort", onCancel);
      }
    };
    const payload = fileUploadPayload(input.data);
    const sizeBytes = payload.sizeBytes;
    // Web Crypto hashes only whole buffers, so a very large file is uploaded
    // without a digest (its size is still verified) rather than read into memory.
    const sha256 =
      input.sha256 ??
      (payload.kind === "bytes" && sizeBytes <= FILE_UPLOAD_DIGEST_MAX_BYTES
        ? await sha256ForUpload(payload.body)
        : undefined);
    const upload = await withTimeout(
      30_000,
      async (signal) =>
        await this.beginFileUpload(
          workspaceId,
          {
            filename: input.filename,
            contentType: input.contentType,
            ...(input.scope ? { scope: input.scope } : {}),
            sizeBytes,
            ...(sha256 ? { sha256 } : {}),
            ...(input.appShot ? { appShot: input.appShot } : {}),
            ...(input.pastedText ? { pastedText: input.pastedText } : {}),
            // Bytes the SDK holds can go in parts; a caller's source sends one PUT.
            ...(payload.kind === "bytes" ? { multipart: true } : {}),
          },
          { signal },
        ),
    );
    // Give large valid uploads enough time at a conservative 256 KiB/s while
    // still bounding an object-storage request that never settles.
    const transferTimeoutMs =
      input.timeoutMs ?? Math.max(120_000, Math.ceil(sizeBytes / (256 * 1024)) * 1_000);
    if (payload.kind === "source") {
      const sent = await withTimeout(
        transferTimeoutMs,
        async (signal) =>
          await payload.source.send({
            url: upload.putUrl,
            headers: { ...upload.requiredHeaders },
            sizeBytes,
            signal,
          }),
      );
      if (sent.status < 200 || sent.status > 299) {
        // Object-storage error bodies are not API errors; report the status alone.
        throw new OpenGeniApiError(sent.status, "", { mutation: true });
      }
      return await withTimeout(
        30_000,
        async (signal) => await this.completeFileUpload(workspaceId, upload.uploadId, { signal }),
      );
    }
    if (upload.parts && upload.parts.length > 0) {
      // Parts go a few at a time; a failed part is sent again on its own after
      // a randomized, growing pause. Once a part has failed for good, no
      // further parts start.
      const body = typeof payload.body === "string" ? new Blob([payload.body]) : payload.body;
      const queue = [...upload.parts];
      let failed = false;
      const sendPart = async (part: FileUploadPart) => {
        const partTimeoutMs =
          input.timeoutMs ?? Math.max(120_000, Math.ceil(part.sizeBytes / (256 * 1024)) * 1_000);
        for (let attempt = 1; ; attempt += 1) {
          try {
            const response = await withTimeout(
              partTimeoutMs,
              async (signal) =>
                await this.fetchImpl(part.url, {
                  method: "PUT",
                  credentials: "omit",
                  headers: { ...part.requiredHeaders },
                  body: body.slice(part.offset, part.offset + part.sizeBytes),
                  signal,
                }),
            );
            if (!response.ok) throw await apiErrorFromResponse(response, { method: "PUT" });
            return;
          } catch (error) {
            if (
              failed ||
              input.signal?.aborted ||
              attempt >= FILE_UPLOAD_PART_ATTEMPTS ||
              !retryablePartFailure(error)
            ) {
              failed = true;
              throw error;
            }
            await partRetryPause(attempt, input.signal);
            if (input.signal?.aborted || failed) throw error;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(FILE_UPLOAD_PARTS_IN_FLIGHT, queue.length) }, async () => {
          for (;;) {
            // Another worker's part may have failed for good while this one sent.
            if (failed) return;
            const part = queue.shift();
            if (!part) return;
            await sendPart(part);
          }
        }),
      );
      return await withTimeout(
        30_000,
        async (signal) => await this.completeFileUpload(workspaceId, upload.uploadId, { signal }),
      );
    }
    const putResponse = await withTimeout(
      transferTimeoutMs,
      async (signal) =>
        await this.fetchImpl(upload.putUrl, {
          method: "PUT",
          // Signed object-storage URLs carry their own short-lived authority.
          // Browser cookies and HTTP auth must never accompany this cross-origin
          // request: credentialed fetches are incompatible with wildcard CORS and
          // can leak ambient credentials to a caller-selected storage endpoint.
          credentials: "omit",
          // The backend's requiredHeaders already carry the canonical lowercase
          // `content-type` for every storage backend (Azure/S3/GCS). Do NOT also set
          // a `Content-Type` key here: WHATWG Headers treats the two casings as the
          // same header and comma-joins their values (e.g. "text/plain, text/plain"),
          // which the object store persists verbatim and COMPLETE then rejects (422),
          // and which breaks S3's presigned-URL signature.
          headers: { ...upload.requiredHeaders },
          body: payload.body,
          signal,
        }),
    );
    if (!putResponse.ok) {
      throw await apiErrorFromResponse(putResponse, { method: "PUT" });
    }
    return await withTimeout(
      30_000,
      async (signal) => await this.completeFileUpload(workspaceId, upload.uploadId, { signal }),
    );
  }

  async listFiles(
    workspaceId: string,
    options: import("../types").FileListRequest = {},
  ): Promise<import("../types").FileListResponse> {
    const query = new URLSearchParams();
    if (options.scope) query.set("scope", options.scope);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/files${query.size ? `?${query}` : ""}`,
    );
  }

  /**
   * Change who can open a file: everyone in the workspace, or only you (Only
   * me). Only the file's owner can.
   */
  async updateFileVisibility(
    workspaceId: string,
    fileId: string,
    request: UpdateFileVisibilityRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpdateFileVisibilityResponse> {
    return await this.requestJson<UpdateFileVisibilityResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(fileId)}/visibility`,
      request,
      undefined,
      options,
    );
  }

  /**
   * Change where your Only me file works besides the workspace that stores it
   * and your Personal workspace: your other workspaces of this organization,
   * or all of them (null). It stays Only me in each. Only the file's owner
   * can, from the workspace that stores it.
   */
  async updateFileReach(
    workspaceId: string,
    fileId: string,
    request: UpdateFileReachRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpdateFileReachResponse> {
    return await this.requestJson<UpdateFileReachResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(fileId)}/reach`,
      request,
      undefined,
      options,
    );
  }

  /**
   * Delete a file that was published to Artifacts, with its stored copy. It
   * can't be restored, and links to it say it was deleted. Only the owner of an
   * Only me file can; a shared one needs `artifacts:publish`. A 409 with
   * `details.code` `file_in_use` means something still uses it (a chat it's
   * attached to, a document or Knowledge); `file_not_deletable` means it
   * belongs to the chat that made it, such as a generated image, and
   * `file_deletion_not_available` that this installation can't delete files yet.
   */
  async deleteFile(
    workspaceId: string,
    fileId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<DeleteFileResponse> {
    return await this.requestJson<DeleteFileResponse>(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(fileId)}`,
      undefined,
      undefined,
      options,
    );
  }

  async getFile(
    workspaceId: string,
    fileId: string,
    options: OpenGeniRequestOptions & { sessionId?: string | undefined } = {},
  ): Promise<FileAsset> {
    return await this.requestJson<FileAsset>(
      "GET",
      `/v1/workspaces/${workspaceId}/files/${fileId}${options.sessionId ? `?sessionId=${encodeURIComponent(options.sessionId)}` : ""}`,
      undefined,
      {},
      options,
    );
  }

  /** Resolve a UUID artifact link through one authenticated workspace lookup. */
  async resolveArtifactLink(
    workspaceId: string,
    artifactId: string,
    options: OpenGeniRequestOptions & { sessionId?: string | undefined } = {},
  ): Promise<ArtifactLinkResolution> {
    const client = options.sessionId
      ? this.withHeaders({ "x-opengeni-session-id": options.sessionId })
      : this;
    return client.requestJson<ArtifactLinkResolution>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifact-catalog/${encodeURIComponent(artifactId)}/resolve${options.sessionId ? `?sessionId=${encodeURIComponent(options.sessionId)}` : ""}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Read provider-neutral retained evidence metadata; never returns a storage location. */
  async getRetainedArtifact(
    workspaceId: string,
    artifactId: string,
  ): Promise<RetainedArtifactMetadata> {
    return await this.requestJson<RetainedArtifactMetadata>(
      "GET",
      `/v1/workspaces/${workspaceId}/artifacts/${artifactId}`,
    );
  }

  /**
   * Read at most one authenticated retained-evidence range from the API. This
   * deliberately does not use the ordinary signed file-download URL.
   */
  async getRetainedArtifactContent(
    workspaceId: string,
    artifactId: string,
    options: RetainedArtifactContentOptions = {},
  ): Promise<RetainedArtifactContent> {
    return await this.getRetainedArtifactContentAtPath(
      `/v1/workspaces/${workspaceId}/artifacts/${artifactId}/content`,
      options,
    );
  }

  async getSessionRetainedArtifact(
    workspaceId: string,
    sessionId: string,
    artifactId: string,
  ): Promise<RetainedArtifactMetadata> {
    return await this.requestJson<RetainedArtifactMetadata>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/artifacts/${artifactId}`,
    );
  }

  async getSessionRetainedArtifactContent(
    workspaceId: string,
    sessionId: string,
    artifactId: string,
    options: RetainedArtifactContentOptions = {},
  ): Promise<RetainedArtifactContent> {
    return await this.getRetainedArtifactContentAtPath(
      `${sessionPath(workspaceId, sessionId)}/artifacts/${artifactId}/content`,
      options,
    );
  }

  /** Assemble one permanent image or file artifact from bounded authenticated ranges. */
  async downloadRetainedArtifact(
    workspaceId: string,
    artifact: RetainedArtifactReference,
    options: RetainedArtifactDownloadOptions = {},
  ): Promise<RetainedArtifactDownload> {
    assertRetainedWorkspaceArtifactReceipt(workspaceId, artifact);
    const bytes = await this.downloadRetainedArtifactBytes(artifact, options);
    return { artifact, bytes };
  }

  /** Mint a short-lived, zero-copy browser source for a validated workspace artifact. */
  async createRetainedArtifactDownloadUrl(
    workspaceId: string,
    artifact: RetainedArtifactReference,
    options: OpenGeniRequestOptions = {},
  ): Promise<FileDownloadUrlResponse> {
    assertRetainedWorkspaceArtifactReceipt(workspaceId, artifact);
    const download = await this.createFileDownloadUrl(workspaceId, artifact.artifactId, options);
    assertSafeArtifactDownloadUrl(download);
    return download;
  }

  /** Assemble one retained screenshot from bounded authenticated API ranges. */
  async downloadRetainedScreenshot(
    workspaceId: string,
    sessionId: string,
    artifactId: string,
    options: RetainedScreenshotDownloadOptions = {},
  ): Promise<RetainedScreenshotDownload> {
    const metadata = await this.getSessionRetainedArtifact(workspaceId, sessionId, artifactId);
    if (!metadata.available) return { metadata, bytes: null };
    const supportedScreenshot =
      (metadata.kind === "computer_screenshot" || metadata.kind === "browser_screenshot") &&
      ["image/png", "image/jpeg", "image/webp"].includes(metadata.contentType);
    if (
      !supportedScreenshot ||
      !metadata.dimensions ||
      metadata.originalBytes <= 0 ||
      metadata.originalBytes > COMPUTER_SCREENSHOT_MAX_BYTES
    ) {
      throw invalidApiResponseError("retained screenshot metadata is invalid");
    }
    const bytes = await this.downloadRetainedArtifactBytes(metadata, options);
    return { metadata, bytes };
  }

  private async downloadRetainedArtifactBytes(
    artifact: RetainedArtifactReference,
    options: RetainedArtifactDownloadOptions,
  ): Promise<Uint8Array> {
    const maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
      throw new RangeError("retained artifact maxRetries must be an integer from 0 to 3");
    }
    const bytes = new Uint8Array(artifact.originalBytes);
    const pageBytes = Math.min(artifact.retrieval.maxRangeBytes, RETAINED_OUTPUT_MAX_PAGE_BYTES);
    if (!Number.isSafeInteger(pageBytes) || pageBytes <= 0) {
      throw invalidApiResponseError("retained artifact range metadata is invalid");
    }
    for (let start = 0; start < bytes.byteLength; start += pageBytes) {
      options.signal?.throwIfAborted();
      const end = Math.min(start + pageBytes, bytes.byteLength) - 1;
      let page: RetainedArtifactContent | null = null;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          page = await this.getRetainedArtifactContentAtPath(artifact.retrieval.path, {
            range: `bytes=${start}-${end}`,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          break;
        } catch (error) {
          options.signal?.throwIfAborted();
          if (
            attempt >= maxRetries ||
            (error instanceof OpenGeniApiError && error.status >= 400 && error.status < 500)
          ) {
            throw error;
          }
        }
      }
      if (!page) throw invalidApiResponseError("retained artifact range retry exhausted");
      const expectedLength = end - start + 1;
      if (
        page.status !== 206 ||
        page.contentType !== artifact.contentType ||
        page.contentLength !== expectedLength ||
        page.contentRange !== `bytes ${start}-${end}/${artifact.originalBytes}`
      ) {
        throw invalidApiResponseError("retained artifact range response is invalid");
      }
      bytes.set(page.bytes, start);
    }
    if ((await sha256Hex(bytes)) !== artifact.sha256) {
      throw invalidApiResponseError("retained artifact checksum mismatch");
    }
    return bytes;
  }

  private async getRetainedArtifactContentAtPath(
    path: string,
    options: RetainedArtifactContentOptions,
  ): Promise<RetainedArtifactContent> {
    if (options.range && (options.range.length > 128 || /[^\x20-\x7e]/.test(options.range))) {
      throw new RangeError("retained artifact range must be at most 128 printable ASCII bytes");
    }
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(this.url(path), {
      method: "GET",
      headers: {
        ...this.headers(correlationId),
        Accept: "application/octet-stream",
        ...(options.range ? { Range: options.range } : {}),
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    try {
      assertApiContractResponse(response, this.apiContractStrict);
    } catch (error) {
      await cancelResponseBody(response, "retained artifact API contract mismatch");
      throw error;
    }
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (response.status !== 200 && response.status !== 206) {
      await cancelResponseBody(response, "unexpected retained artifact response status");
      throw new OpenGeniApiError(response.status, "unexpected retained artifact response status");
    }
    if (response.headers.get("accept-ranges") !== "bytes") {
      await cancelResponseBody(response, "retained artifact response omitted byte-range support");
      throw invalidApiResponseError("retained artifact response omitted byte-range support");
    }
    let declaredLength: number | null;
    try {
      declaredLength = parseBoundedContentLength(response.headers.get("content-length"));
    } catch (error) {
      await cancelResponseBody(response, "invalid retained artifact content-length");
      throw error;
    }
    const bytes = await readBoundedResponseBytes(
      response,
      RETAINED_OUTPUT_MAX_PAGE_BYTES,
      declaredLength,
    );
    return {
      bytes,
      status: response.status,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      contentLength: bytes.byteLength,
      contentRange: response.headers.get("content-range"),
      acceptRanges: "bytes",
    };
  }

  /** Mint a short-lived signed download URL for a ready file. */
  async createFileDownloadUrl(
    workspaceId: string,
    fileId: string,
    options: OpenGeniRequestOptions & { sessionId?: string | undefined } = {},
  ): Promise<FileDownloadUrlResponse> {
    return await this.requestJson<FileDownloadUrlResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/files/${fileId}/download-url${options.sessionId ? `?sessionId=${encodeURIComponent(options.sessionId)}` : ""}`,
      undefined,
      {},
      options,
    );
  }
}
