import {
  type EnvironmentsEncryptionKey,
  acceptedEncryptionKeys,
  currentEncryptionKey,
} from "@opengeni/config";
import sharp from "sharp";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  SlackBotProviderError,
  type SlackFilesListPage,
  type SlackPayload,
  boundedInt,
  boundedSlackString,
  slackArray,
  slackRecord,
  slackString,
} from "./api";

export const SLACK_FILE_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

export const SLACK_REACTION_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

// Base64 plus MCP metadata must stay below the runtime's 1 MiB model-result cap.
export const SLACK_MCP_IMAGE_MAX_BYTES = 640 * 1024;

export const SLACK_FILE_CONTENT_PAGE_CHARS = 50_000;

const MAX_FILE_PAGE = 200;

const MAX_FILE_CURSOR_LENGTH = 1_024;

const SLACK_FILE_CURSOR_VERSION = "files-v1";

const SLACK_PRIVATE_FILE_HOSTS = new Set(["files.slack.com", "slack.com"]);

export const SLACK_REACTION_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export type SlackFilesCursorContext = {
  connectionId: string;
  key: EnvironmentsEncryptionKey;
};

/** Only Slack's one-time HTTPS upload endpoint may receive retained bytes. */
export function slackFileUploadUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SlackBotProviderError("invalid_upload_url");
  }
  if (
    value.length > 4096 ||
    url.protocol !== "https:" ||
    url.hostname !== "files.slack.com" ||
    url.port !== "" ||
    url.username ||
    url.password ||
    url.hash ||
    !url.pathname.startsWith("/upload/v1/")
  ) {
    throw new SlackBotProviderError("invalid_upload_url");
  }
  return url;
}

/** A channel listing alone is not proof of delivery to the requested thread. */
export function slackFileSharedToThread(
  value: unknown,
  input: { fileId: string; channelId: string; threadTimestamp: string; botUserId: string },
): boolean {
  const file = slackRecord(value);
  if (file?.id !== input.fileId || file.user !== input.botUserId) return false;
  const shares = slackRecord(file.shares);
  return ["public", "private"].some((kind) => {
    const entries = slackRecord(shares?.[kind])?.[input.channelId];
    return (
      Array.isArray(entries) &&
      entries.some((entry) => slackRecord(entry)?.thread_ts === input.threadTimestamp)
    );
  });
}

export async function authorizeSlackSharedImageRead(
  channel: {
    isArchived: boolean;
    isShared: boolean;
    isExternallyShared: boolean;
    isOrgShared: boolean;
    isPendingExternallyShared: boolean;
    isMpim: boolean;
  },
  authorizeSharedRead: (() => Promise<void>) | undefined,
): Promise<void> {
  if (channel.isArchived) {
    throw new SlackBotProviderError("is_archived");
  }
  if (
    !channel.isShared &&
    !channel.isExternallyShared &&
    !channel.isOrgShared &&
    !channel.isPendingExternallyShared &&
    !channel.isMpim
  ) {
    throw new SlackBotProviderError("slack_connect_unsupported");
  }
  if (!authorizeSharedRead) {
    throw new SlackBotProviderError("slack_connect_unsupported");
  }
  await authorizeSharedRead();
}

/** Full decode guards the model image block against header-only or corrupt files. */
export async function validateSlackMcpImage(bytes: Uint8Array): Promise<void> {
  try {
    await sharp(bytes, { limitInputPixels: 16_000_000, failOn: "error" }).stats();
  } catch {
    throw new SlackBotProviderError("invalid_file_content");
  }
}

export function projectFile(value: unknown) {
  const file = slackRecord(value);
  const id = slackString(file?.id);
  if (!file || !id) return null;
  const canvasMetadata = slackRecord(file.canvas_metadata);
  return {
    id,
    name: boundedSlackString(file.name, 512),
    title: boundedSlackString(file.title, 512),
    mimetype: boundedSlackString(file.mimetype, 256),
    filetype: boundedSlackString(file.filetype, 128),
    mode: boundedSlackString(file.mode, 64),
    size:
      typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size >= 0
        ? file.size
        : null,
    originatingHuddleId: boundedSlackString(canvasMetadata?.originating_huddle_id, 64),
    huddleTranscriptFileId: boundedSlackString(file.huddle_transcript_file_id, 64),
  };
}

export function parentReferencesSlackFile(
  parentFile: Record<string, unknown>,
  childFileId: string,
): boolean {
  if (slackString(parentFile.huddle_transcript_file_id) === childFileId) {
    return true;
  }
  return slackArray(parentFile.embedded_file_ids).some(
    (candidate) => slackString(candidate) === childFileId,
  );
}

export function fileIsSharedToChannel(file: Record<string, unknown>, channelId: string): boolean {
  if (
    [file.channels, file.groups, file.ims].some((value) =>
      slackArray(value).some((candidate) => slackString(candidate) === channelId),
    )
  ) {
    return true;
  }
  const shares = slackRecord(file.shares);
  return ["public", "private"].some((visibility) => {
    const byChannel = slackRecord(shares?.[visibility]);
    return Boolean(byChannel && Object.hasOwn(byChannel, channelId));
  });
}

export function privateSlackFileUrl(file: Record<string, unknown>): URL | null {
  const raw = slackString(file.url_private_download) || slackString(file.url_private);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    assertPrivateSlackFileUrl(url);
    return url;
  } catch {
    throw new SlackBotProviderError("invalid_file_url");
  }
}

export function assertPrivateSlackFileUrl(url: URL): void {
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !SLACK_PRIVATE_FILE_HOSTS.has(hostname) || url.port) {
    throw new Error("Slack file URL must use an allowed HTTPS Slack host");
  }
  if (url.username || url.password) {
    throw new Error("Slack file URL must not contain credentials");
  }
}

function isSlackInteractiveFileRedirect(url: URL): boolean {
  return url.pathname === "/" && url.searchParams.has("redir");
}

export function isSlackOwnedInteractiveFileRedirect(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    (hostname === "slack.com" || hostname.endsWith(".slack.com")) &&
    isSlackInteractiveFileRedirect(url)
  );
}

export function normalizedContentType(value: string | null): string {
  return (value ?? "application/octet-stream").split(";", 1)[0]!.trim().toLowerCase();
}

export function sniffSlackReactionImageMime(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null {
  if (bytes.byteLength < 12 || hasMarkupPrefix(bytes)) return null;
  if (isCompletePng(bytes)) return "image/png";
  if (isCompleteJpeg(bytes)) return "image/jpeg";
  if (isCompleteWebp(bytes)) return "image/webp";
  return null;
}

function hasMarkupPrefix(bytes: Uint8Array): boolean {
  const prefix = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.byteLength, 256)))
    .replace(/^\uFEFF/u, "")
    .trimStart()
    .toLowerCase();
  return (
    prefix.startsWith("<svg") ||
    prefix.startsWith("<html") ||
    prefix.startsWith("<!doctype") ||
    prefix.startsWith("<?xml")
  );
}

function isCompletePng(bytes: Uint8Array): boolean {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!signature.every((value, index) => bytes[index] === value)) return false;
  let offset = 8;
  let sawHeader = false;
  while (offset + 12 <= bytes.byteLength) {
    const length = readUint32Be(bytes, offset);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const next = dataOffset + length + 4;
    if (!Number.isSafeInteger(next) || next > bytes.byteLength) return false;
    const type = String.fromCharCode(
      bytes[typeOffset]!,
      bytes[typeOffset + 1]!,
      bytes[typeOffset + 2]!,
      bytes[typeOffset + 3]!,
    );
    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) return false;
      sawHeader = true;
    }
    if (type === "IEND") return length === 0 && next === bytes.byteLength;
    offset = next;
  }
  return false;
}

function isCompleteJpeg(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  let sawFrame = false;
  let inScan = false;
  while (offset < bytes.byteLength) {
    if (inScan) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (bytes[offset] === 0xff) offset += 1;
      const marker = bytes[offset];
      if (marker === undefined) return false;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 1;
        continue;
      }
      if (marker === 0xd9) return sawFrame && offset + 1 === bytes.byteLength;
      inScan = false;
      offset -= 1;
      continue;
    }
    if (bytes[offset] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0x00) return false;
    if (marker === 0xd9) return sawFrame && offset === bytes.byteLength;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.byteLength) return false;
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.byteLength) return false;
    if (
      marker === 0xc0 ||
      marker === 0xc1 ||
      marker === 0xc2 ||
      marker === 0xc3 ||
      marker === 0xc5 ||
      marker === 0xc6 ||
      marker === 0xc7 ||
      marker === 0xc9 ||
      marker === 0xca ||
      marker === 0xcb ||
      marker === 0xcd ||
      marker === 0xce ||
      marker === 0xcf
    ) {
      sawFrame = true;
    }
    if (marker === 0xda) inScan = true;
    offset += length;
  }
  return false;
}

function isCompleteWebp(bytes: Uint8Array): boolean {
  if (
    ascii(bytes, 0, 4) !== "RIFF" ||
    ascii(bytes, 8, 12) !== "WEBP" ||
    readUint32Le(bytes, 4) + 8 !== bytes.byteLength
  ) {
    return false;
  }
  let offset = 12;
  let sawImageChunk = false;
  while (offset + 8 <= bytes.byteLength) {
    const type = ascii(bytes, offset, offset + 4);
    const length = readUint32Le(bytes, offset + 4);
    const paddedLength = length + (length % 2);
    const next = offset + 8 + paddedLength;
    if (!Number.isSafeInteger(next) || next > bytes.byteLength) return false;
    if (type === "VP8 " || type === "VP8L" || type === "VP8X") sawImageChunk = true;
    offset = next;
  }
  return sawImageChunk && offset === bytes.byteLength;
}

function readUint32Be(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1_000000 +
    bytes[offset + 1]! * 0x1_0000 +
    bytes[offset + 2]! * 0x100 +
    bytes[offset + 3]!
  );
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! +
    bytes[offset + 1]! * 0x100 +
    bytes[offset + 2]! * 0x1_0000 +
    bytes[offset + 3]! * 0x1_000000
  );
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

export function isSupportedSlackTextContentType(value: string): boolean {
  return (
    value.startsWith("text/") ||
    value === "application/json" ||
    value === "application/xml" ||
    value === "application/xhtml+xml" ||
    value === "application/vnd.slack-docs" ||
    value === "application/vnd.slack-huddle-transcript"
  );
}

export function embeddedHuddleTranscription(
  fileRecord: Record<string, unknown>,
  parentFileRecord: Record<string, unknown> | null,
): { contentType: string; content: string } | null {
  for (const record of [fileRecord, parentFileRecord]) {
    if (!record) continue;
    const transcription = slackRecord(record.huddle_transcription);
    if (!transcription) continue;
    const content = JSON.stringify(transcription);
    if (content !== "{}") {
      return { contentType: "application/json", content };
    }
  }
  return null;
}

export function embeddedSlackFileIds(content: string): Set<string> {
  return new Set(
    [...content.matchAll(/\bFile ID:\s*sf:([A-Z][A-Z0-9]{4,63})\b/g)].map((match) => match[1]!),
  );
}

export function resolveSlackFilesListPage(
  input: { channelId: string; limit?: number; cursor?: string },
  context: SlackFilesCursorContext,
): SlackFilesListPage {
  const requestedCount = boundedInt(input.limit, MAX_FILE_PAGE, 100);
  if (!input.cursor) return { count: requestedCount, page: 1 };
  if (input.cursor.length > MAX_FILE_CURSOR_LENGTH) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  const [version, encoded, signature, extra] = input.cursor.split(".");
  if (
    version !== SLACK_FILE_CURSOR_VERSION ||
    !encoded ||
    !signature ||
    extra !== undefined ||
    !/^[A-Za-z0-9_-]+$/.test(encoded) ||
    !/^[A-Za-z0-9_-]+$/.test(signature)
  ) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  const receivedSignature = Buffer.from(signature, "base64url");
  if (
    receivedSignature.toString("base64url") !== signature ||
    !acceptedEncryptionKeys(context.key).some((key) => {
      const expected = createHmac("sha256", key).update(encoded).digest();
      return (
        receivedSignature.length === expected.length && timingSafeEqual(receivedSignature, expected)
      );
    })
  ) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  let decoded: unknown;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) {
      throw new Error("non-canonical cursor");
    }
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  const cursor = slackRecord(decoded);
  if (
    !cursor ||
    Object.keys(cursor).sort().join(",") !== "channelId,connectionId,count,page" ||
    cursor.connectionId !== context.connectionId ||
    cursor.channelId !== input.channelId ||
    !positiveSafeInt(cursor.count) ||
    cursor.count > MAX_FILE_PAGE ||
    !positiveSafeInt(cursor.page) ||
    (input.limit !== undefined && requestedCount !== cursor.count)
  ) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  return { count: cursor.count, page: cursor.page };
}

export function createSlackFilesListCursor(
  input: { channelId: string; count: number; page: number },
  context: SlackFilesCursorContext,
): string {
  const encoded = Buffer.from(
    JSON.stringify({
      connectionId: context.connectionId,
      channelId: input.channelId,
      count: input.count,
      page: input.page,
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", currentEncryptionKey(context.key))
    .update(encoded)
    .digest("base64url");
  return `${SLACK_FILE_CURSOR_VERSION}.${encoded}.${signature}`;
}

export function nextSlackFilesListPage(
  payload: SlackPayload,
  requested: SlackFilesListPage,
  returnedFileCount: number,
): number | null {
  const responseMetadata = slackRecord(payload.response_metadata);
  const paging = slackRecord(payload.paging);
  if (responseMetadata && Object.hasOwn(responseMetadata, "next_cursor")) {
    throw new SlackBotProviderError("invalid_files_paging");
  }
  const count = paging?.count;
  const total = paging?.total;
  const page = paging?.page;
  const pages = paging?.pages;
  if (
    !positiveSafeInt(count) ||
    !nonNegativeSafeInt(total) ||
    !positiveSafeInt(page) ||
    !nonNegativeSafeInt(pages) ||
    count !== requested.count ||
    page !== requested.page ||
    returnedFileCount > count ||
    pages !== (total === 0 ? 0 : Math.ceil(total / count)) ||
    page > Math.max(1, pages)
  ) {
    throw new SlackBotProviderError("invalid_files_paging");
  }
  if (page >= pages) return null;
  const nextPage = page + 1;
  if (!positiveSafeInt(nextPage)) {
    throw new SlackBotProviderError("invalid_files_paging");
  }
  return nextPage;
}

function positiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
