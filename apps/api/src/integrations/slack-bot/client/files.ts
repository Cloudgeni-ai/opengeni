import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import { hasOpenGeniSlackFileUploadScope } from "@opengeni/contracts";
import { readResponseBodyBounded } from "@opengeni/network";
import {
  SLACK_TIMEOUT_MS,
  SlackBotProviderError,
  type SlackFilesListPage,
  type SlackPayload,
  slackArray,
  slackRetryAfterMs,
} from "../api";
import {
  SLACK_FILE_CONTENT_PAGE_CHARS,
  SLACK_FILE_RESPONSE_MAX_BYTES,
  SLACK_MCP_IMAGE_MAX_BYTES,
  SLACK_REACTION_IMAGE_MAX_BYTES,
  SLACK_REACTION_IMAGE_MIME_TYPES,
  assertPrivateSlackFileUrl,
  authorizeSlackSharedImageRead,
  createSlackFilesListCursor,
  embeddedHuddleTranscription,
  embeddedSlackFileIds,
  fileIsSharedToChannel,
  isSlackOwnedInteractiveFileRedirect,
  isSupportedSlackTextContentType,
  nextSlackFilesListPage,
  normalizedContentType,
  parentReferencesSlackFile,
  privateSlackFileUrl,
  projectFile,
  resolveSlackFilesListPage,
  slackFileSharedToThread,
  slackFileUploadUrl,
  sniffSlackReactionImageMime,
  validateSlackMcpImage,
} from "../files";
import { SlackBotDirectory } from "./directory";
import type { SlackCallAuthority } from "./transport";
import { recordOrNull, stringOrEmpty } from "@opengeni/contracts/values";

export type PreparedSlackReactionImage = Readonly<{
  fileId: string;
  filename: string;
  declaredMimeType: string;
  declaredSizeBytes: number | null;
  downloadUrl: URL | null;
}>;

export type DownloadedSlackReactionImage = Readonly<{
  fileId: string;
  filename: string;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  bytes: Uint8Array;
}>;

/** Files shared in Slack: uploads, listings and private downloads. @internal */
export class SlackBotFiles extends SlackBotDirectory {
  /** Server-only upload preparation; the temporary URL never enters a tool result. */
  async allocateFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    filename: string;
    sizeBytes: number;
  }) {
    this.requireFileUploadScope();
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      const payload = await this.call(authority, "files.getUploadURLExternal", {
        filename: input.filename,
        length: String(input.sizeBytes),
      });
      const fileId = stringOrEmpty(payload.file_id);
      const uploadUrl = stringOrEmpty(payload.upload_url);
      if (!fileId || !/^F[A-Z0-9]{1,63}$/.test(fileId) || !uploadUrl) {
        throw new SlackBotProviderError("invalid_upload_response");
      }
      return { fileId, uploadUrl: slackFileUploadUrl(uploadUrl) };
    });
  }

  async transferFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    uploadUrl: URL;
    bytes: Uint8Array;
  }) {
    this.requireFileUploadScope();
    const uploadUrl = slackFileUploadUrl(input.uploadUrl.toString());
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      // Reauthorize this exact destination and live attempt immediately before
      // I/O, but do NOT forward the bot token to Slack's temporary upload URL.
      await this.headersForDestination("file.upload", uploadUrl.toString());
      let response: Response;
      try {
        response = await this.fetchImpl(uploadUrl, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: Buffer.from(input.bytes),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        throw new SlackBotProviderError("upload_transport_error");
      }
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) {
        throw new SlackBotProviderError(
          `upload_http_${response.status}`,
          slackRetryAfterMs(response),
        );
      }
      return { uploaded: true };
    });
  }

  async completeFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    threadTimestamp: string;
    fileId: string;
    title: string;
    /** Records that Slack may have the file. Runs once every earlier refusal is ruled out. */
    beforeSend: () => Promise<void>;
  }) {
    this.requireFileUploadScope();
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      const payload = await this.call(
        authority,
        "files.completeUploadExternal",
        {
          files: JSON.stringify([{ id: input.fileId, title: input.title }]),
          channel_id: input.channelId,
          thread_ts: input.threadTimestamp,
        },
        input.beforeSend,
      );
      if (
        !Array.isArray(payload.files) ||
        !payload.files.some((file) => recordOrNull(file)?.id === input.fileId)
      ) {
        throw new SlackBotProviderError("invalid_upload_completion_response");
      }
      return { fileId: input.fileId };
    });
  }

  async reconcileFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    threadTimestamp: string;
    fileId: string;
  }) {
    this.requireFileUploadScope();
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      let payload: SlackPayload;
      try {
        payload = await this.call(authority, "files.info", { file: input.fileId });
      } catch (error) {
        if (error instanceof SlackBotProviderError && error.code === "file_not_found")
          return { shared: false };
        throw error;
      }
      return {
        shared: slackFileSharedToThread(payload.file, {
          ...input,
          botUserId: this.metadata.botUserId,
        }),
      };
    });
  }

  private requireFileUploadScope() {
    if (!hasOpenGeniSlackFileUploadScope(this.connection.grantedScopes)) {
      throw new SlackBotProviderError("slack_bot_file_upload_scope_missing");
    }
  }

  /**
   * Re-fetch and authorize the exact reacted-message files before any byte or
   * workspace-storage mutation. The returned private URLs are process-local
   * capabilities only and must never be persisted, logged, or projected into
   * session input.
   */
  async prepareReactionImageDownloads(input: {
    channelId: string;
    files: readonly { id: string; name: string; title: string }[];
    authorizeSharedRead?: () => Promise<void>;
  }): Promise<PreparedSlackReactionImage[]> {
    const result = await this.withAudit("file.content.read", async (headers) => {
      if (input.authorizeSharedRead) {
        const channel = await this.requireMemberChannel(headers, input.channelId);
        await authorizeSlackSharedImageRead(channel, input.authorizeSharedRead);
      } else {
        await this.requireActiveNonSharedMemberChannel(headers, input.channelId);
      }
      const prepared: PreparedSlackReactionImage[] = [];
      for (const candidate of input.files) {
        await input.authorizeSharedRead?.();
        const payload = await this.call(headers, "files.info", { file: candidate.id });
        const fileRecord = recordOrNull(payload.file);
        const file = projectFile(fileRecord);
        if (!fileRecord || !file || file.id !== candidate.id) {
          throw new SlackBotProviderError("file_not_found");
        }
        if (!fileIsSharedToChannel(fileRecord, input.channelId)) {
          throw new SlackBotProviderError("file_not_shared_to_channel");
        }
        let downloadUrl: URL | null = null;
        try {
          downloadUrl = privateSlackFileUrl(fileRecord);
        } catch {
          // A malformed provider URL is a per-file omission, not permission to
          // send a credential to a different destination.
        }
        prepared.push(
          Object.freeze({
            fileId: file.id,
            filename: file.name || file.title || candidate.name || candidate.title || file.id,
            declaredMimeType: normalizedContentType(file.mimetype),
            declaredSizeBytes: file.size,
            downloadUrl,
          }),
        );
      }
      return { files: prepared };
    });
    return result.files;
  }

  /** Download and fully validate one previously authorized Slack image. */
  async downloadReactionImage(
    input: PreparedSlackReactionImage,
    authorizeSharedRead?: () => Promise<void>,
  ): Promise<DownloadedSlackReactionImage> {
    return await this.withAudit("file.content.read", async () => {
      if (!SLACK_REACTION_IMAGE_MIME_TYPES.has(input.declaredMimeType)) {
        throw new SlackBotProviderError("unsupported_file_type");
      }
      if (!input.downloadUrl) throw new SlackBotProviderError("file_content_unavailable");
      if (
        input.declaredSizeBytes !== null &&
        (input.declaredSizeBytes < 1 || input.declaredSizeBytes > SLACK_REACTION_IMAGE_MAX_BYTES)
      ) {
        throw new SlackBotProviderError("invalid_file_size");
      }
      const response = await this.fetchPrivateFile(
        input.downloadUrl,
        "file.content.read",
        authorizeSharedRead,
      );
      const responseContentType = normalizedContentType(response.headers.get("content-type"));
      if (!SLACK_REACTION_IMAGE_MIME_TYPES.has(responseContentType)) {
        await response.body?.cancel().catch(() => undefined);
        throw new SlackBotProviderError("unsupported_file_type");
      }
      let bytes: Uint8Array;
      try {
        bytes = await readResponseBodyBounded(
          response,
          SLACK_REACTION_IMAGE_MAX_BYTES,
          "Slack image content",
        );
      } catch {
        throw new SlackBotProviderError("invalid_file_content");
      }
      const sniffed = sniffSlackReactionImageMime(bytes);
      if (!sniffed) throw new SlackBotProviderError("invalid_file_content");
      if (input.declaredMimeType !== sniffed || responseContentType !== sniffed) {
        throw new SlackBotProviderError("file_content_type_mismatch");
      }
      if (input.declaredSizeBytes !== null && input.declaredSizeBytes !== bytes.byteLength) {
        throw new SlackBotProviderError("file_size_mismatch");
      }
      return Object.freeze({
        fileId: input.fileId,
        filename: input.filename,
        contentType: sniffed,
        bytes,
      });
    });
  }

  async listFiles(input: { channelId: string; limit?: number; cursor?: string }) {
    return await this.withAudit("files.list", async (headers) => {
      const requestedPage = this.fileListPage(input);
      const info = await this.requireMemberChannel(headers, input.channelId);
      const payload = await this.call(headers, "files.list", {
        channel: input.channelId,
        count: String(requestedPage.count),
        page: String(requestedPage.page),
      });
      const files = slackArray(payload.files)
        .map(projectFile)
        .filter((file): file is NonNullable<typeof file> => file !== null);
      const nextPage = nextSlackFilesListPage(payload, requestedPage, files.length);
      return {
        channel: info,
        files,
        nextCursor:
          nextPage === null
            ? null
            : this.fileListCursor({
                channelId: input.channelId,
                count: requestedPage.count,
                page: nextPage,
              }),
      };
    });
  }

  async fileInfo(input: { channelId: string; fileId: string; parentFileId?: string }) {
    return await this.withAudit("file.info", async (headers) => {
      const info = await this.requireMemberChannel(headers, input.channelId);
      const { file } = await this.requireFileForChannel(headers, "file.info", input);
      return { channel: info, file };
    });
  }

  async fileContent(input: {
    channelId: string;
    fileId: string;
    parentFileId?: string;
    offset?: number;
  }) {
    return await this.withAudit("file.content.read", async (headers) => {
      const info = await this.requireMemberChannel(headers, input.channelId);
      const { fileRecord, file, parentFileRecord } = await this.requireFileForChannel(
        headers,
        "file.content.read",
        input,
      );
      if (SLACK_REACTION_IMAGE_MIME_TYPES.has(normalizedContentType(file.mimetype))) {
        if (input.offset !== undefined && input.offset !== 0) {
          throw new SlackBotProviderError("invalid_file_offset");
        }
        // A context file is read only on explicit request. Keep the same
        // non-shared channel boundary and byte validation as invocation images.
        await this.requireActiveNonSharedMemberChannel(headers, input.channelId);
        if (!fileIsSharedToChannel(fileRecord, input.channelId)) {
          throw new SlackBotProviderError("file_not_shared_to_channel");
        }
        if (file.size !== null && (file.size < 1 || file.size > SLACK_REACTION_IMAGE_MAX_BYTES)) {
          throw new SlackBotProviderError("invalid_file_size");
        }
        if (file.size !== null && file.size > SLACK_MCP_IMAGE_MAX_BYTES) {
          throw new SlackBotProviderError("image_result_too_large");
        }
        const image = await this.downloadReactionImage({
          fileId: file.id,
          filename: file.name || file.title || file.id,
          declaredMimeType: normalizedContentType(file.mimetype),
          declaredSizeBytes: file.size,
          downloadUrl: privateSlackFileUrl(fileRecord),
        });
        if (image.bytes.byteLength > SLACK_MCP_IMAGE_MAX_BYTES) {
          throw new SlackBotProviderError("image_result_too_large");
        }
        await validateSlackMcpImage(image.bytes);
        return { channel: info, file, image };
      }
      const embeddedTranscript = embeddedHuddleTranscription(fileRecord, parentFileRecord);
      const { contentType, content } =
        embeddedTranscript ?? (await this.readPrivateFileText(fileRecord, "file.content.read"));
      const offset =
        typeof input.offset === "number" && Number.isInteger(input.offset) && input.offset >= 0
          ? input.offset
          : 0;
      if (offset > content.length) {
        throw new SlackBotProviderError("invalid_file_offset");
      }
      const page = content.slice(offset, offset + SLACK_FILE_CONTENT_PAGE_CHARS);
      const nextOffset = offset + page.length < content.length ? offset + page.length : null;
      return {
        channel: info,
        file,
        contentType,
        offset,
        content: page,
        nextOffset,
        truncated: nextOffset !== null,
      };
    });
  }

  private async requireFileForChannel(
    headers: SlackCallAuthority,
    operation: "file.info" | "file.content.read",
    input: { channelId: string; fileId: string; parentFileId?: string },
  ) {
    const payload = await this.call(headers, "files.info", {
      file: input.fileId,
      ...(operation === "file.content.read" ? { include_transcription: "true" } : {}),
    });
    const fileRecord = recordOrNull(payload.file);
    const file = projectFile(fileRecord);
    if (!fileRecord || !file) {
      throw new SlackBotProviderError("file_not_found");
    }
    if (fileIsSharedToChannel(fileRecord, input.channelId)) {
      return { fileRecord, file, parentFileRecord: null };
    }
    if (!input.parentFileId || input.parentFileId === input.fileId) {
      throw new SlackBotProviderError("file_not_found");
    }
    const parentPayload = await this.call(headers, "files.info", {
      file: input.parentFileId,
    });
    const parentRecord = recordOrNull(parentPayload.file);
    if (!parentRecord || !fileIsSharedToChannel(parentRecord, input.channelId)) {
      throw new SlackBotProviderError("file_not_found");
    }
    if (parentReferencesSlackFile(parentRecord, input.fileId)) {
      return { fileRecord, file, parentFileRecord: parentRecord };
    }
    const parent = await this.readPrivateFileText(parentRecord, operation);
    if (!embeddedSlackFileIds(parent.content).has(input.fileId)) {
      throw new SlackBotProviderError("file_not_found");
    }
    return { fileRecord, file, parentFileRecord: parentRecord };
  }

  private async readPrivateFileText(
    fileRecord: Record<string, unknown>,
    operation: "file.info" | "file.content.read",
  ): Promise<{ contentType: string; content: string }> {
    const downloadUrl = privateSlackFileUrl(fileRecord);
    if (!downloadUrl) {
      throw new SlackBotProviderError("file_content_unavailable");
    }
    let response: Response;
    try {
      response = await this.fetchPrivateFile(downloadUrl, operation);
    } catch (error) {
      if (
        error instanceof SlackBotProviderError &&
        error.code === "file_requires_user_access" &&
        stringOrEmpty(fileRecord.mode) === "huddle_transcript"
      ) {
        throw new SlackBotProviderError("huddle_transcript_requires_participant_access");
      }
      throw error;
    }
    const contentType = normalizedContentType(response.headers.get("content-type"));
    if (!isSupportedSlackTextContentType(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SlackBotProviderError("unsupported_file_type");
    }
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(
        await readResponseBodyBounded(
          response,
          SLACK_FILE_RESPONSE_MAX_BYTES,
          "Slack file content",
        ),
      );
      return { contentType, content };
    } catch {
      throw new SlackBotProviderError("invalid_file_content");
    }
  }

  private async fetchPrivateFile(
    url: URL,
    operation: "file.info" | "file.content.read",
    authorizeBeforeFetch?: () => Promise<void>,
  ): Promise<Response> {
    const response = await this.fetchPrivateFileOnce(url, operation, authorizeBeforeFetch);
    if (response.status < 300 || response.status >= 400) {
      return response;
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) throw new SlackBotProviderError(`http_${response.status}`);
    let redirected: URL;
    try {
      redirected = new URL(location, url);
    } catch {
      throw new SlackBotProviderError("invalid_file_redirect");
    }
    if (isSlackOwnedInteractiveFileRedirect(redirected)) {
      throw new SlackBotProviderError("file_requires_user_access");
    }
    try {
      assertPrivateSlackFileUrl(redirected);
    } catch {
      throw new SlackBotProviderError("invalid_file_redirect");
    }
    return await this.fetchPrivateFileOnce(redirected, operation, authorizeBeforeFetch);
  }

  private async fetchPrivateFileOnce(
    url: URL,
    operation: "file.info" | "file.content.read",
    authorizeBeforeFetch?: () => Promise<void>,
  ): Promise<Response> {
    try {
      assertPrivateSlackFileUrl(url);
    } catch {
      throw new SlackBotProviderError("invalid_file_url");
    }
    await authorizeBeforeFetch?.();
    const headers = await this.headersForDestination(operation, url.toString());
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          ...headers,
          accept:
            "image/png, image/jpeg, image/webp, text/*, application/json, application/xml, application/xhtml+xml",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      });
    } catch {
      throw new SlackBotProviderError("transport_error");
    }
    if (!response.ok && (response.status < 300 || response.status >= 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SlackBotProviderError(`http_${response.status}`);
    }
    return response;
  }

  private fileListPage(input: {
    channelId: string;
    limit?: number;
    cursor?: string;
  }): SlackFilesListPage {
    const key = environmentsEncryptionKeyBytes(this.settings);
    if (!key) throw new Error("connection encryption is not configured");
    return resolveSlackFilesListPage(input, {
      connectionId: this.connection.id,
      key,
    });
  }

  private fileListCursor(input: { channelId: string; count: number; page: number }): string {
    const key = environmentsEncryptionKeyBytes(this.settings);
    if (!key) throw new Error("connection encryption is not configured");
    return createSlackFilesListCursor(input, {
      connectionId: this.connection.id,
      key,
    });
  }
}
