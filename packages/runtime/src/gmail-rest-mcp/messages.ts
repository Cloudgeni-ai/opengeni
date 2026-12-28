import { Buffer } from "node:buffer";
import { decodeWords } from "postal-mime";
import { MAX_BODY_CHARS } from "./constants";
import { GmailRestInputError, GmailRestProviderError } from "./errors";
import { headerMap, normalizedMessageDate, splitHeader } from "./headers";
import type { GmailMessage, GmailPart } from "./types";

export const MESSAGE_HEADERS = ["Subject", "From", "To", "Cc", "Bcc", "Date", "Message-ID"];

export function projectMessage(message: GmailMessage, view: "metadata" | "minimal" | "full") {
  const headers = headerMap(message.payload?.headers);
  const base = {
    id: message.id ?? null,
    threadId: message.threadId ?? null,
    sender: headers.from ?? null,
    toRecipients: splitHeader(headers.to),
    ccRecipients: splitHeader(headers.cc),
    bccRecipients: splitHeader(headers.bcc),
    date: normalizedMessageDate(headers.date),
    labelIds: message.labelIds ?? [],
    internalDate: message.internalDate ?? null,
    sizeEstimate: message.sizeEstimate ?? null,
    historyId: message.historyId ?? null,
    headers: message.payload?.headers ?? [],
    dateTime:
      headers.date && !Number.isNaN(Date.parse(headers.date))
        ? new Date(headers.date).toISOString()
        : null,
  };
  if (view === "metadata") return base;
  const minimal = {
    ...base,
    subject: headers.subject ? decodeWords(headers.subject) : null,
    snippet: message.snippet ?? null,
  };
  if (view === "minimal") return minimal;
  const content = extractContent(message.payload);
  return {
    ...minimal,
    plaintextBody: content.plaintextBody,
    htmlBody: content.htmlBody,
    attachmentIds: content.attachments.flatMap((attachment) =>
      attachment.id ? [attachment.id] : [],
    ),
    attachments: content.attachments,
    contentTruncated: content.truncated,
    decodingErrors: content.decodingErrors,
    mimeParts: walkParts(message.payload).map((part) => ({
      partId: part.partId ?? "",
      mimeType: part.mimeType ?? null,
      filename: part.filename ?? "",
      headers: part.headers ?? [],
      attachmentId: part.body?.attachmentId ?? null,
      size: part.body?.size ?? null,
    })),
  };
}

function extractContent(root: GmailPart | undefined): {
  plaintextBody: string | null;
  htmlBody: string | null;
  attachments: Array<{
    id: string | null;
    partId: string;
    filename: string;
    mimeType: string;
    size: number;
    contentId: string | null;
    disposition: string | null;
  }>;
  truncated: boolean;
  decodingErrors: string[];
} {
  let plain = "";
  let html = "";
  const attachments: Array<{
    id: string | null;
    partId: string;
    filename: string;
    mimeType: string;
    size: number;
    contentId: string | null;
    disposition: string | null;
  }> = [];
  let truncated = false;
  const decodingErrors: string[] = [];
  const pending = root ? [root] : [];
  let visited = 0;
  while (pending.length > 0 && visited < 2_048) {
    const part = pending.pop()!;
    visited += 1;
    const filename = part.filename?.trim() ?? "";
    const headers = headerMap(part.headers);
    if (!part.parts?.length && !isTextBody(part)) {
      attachments.push({
        id: part.body?.attachmentId ?? null,
        filename,
        mimeType: part.mimeType ?? "application/octet-stream",
        size: part.body?.size ?? 0,
        partId: part.partId ?? "",
        contentId: headers["content-id"] ?? null,
        disposition: headers["content-disposition"] ?? null,
      });
    } else if (part.body?.data) {
      try {
        const charset = /charset\s*=\s*["']?([^;\s"']+)/iu.exec(headers["content-type"] ?? "")?.[1];
        const { text: decoded, exact } = decodeText(decodeBinary(part.body.data), charset);
        if (!exact) decodingErrors.push(part.partId ?? "");
        if (part.mimeType === "text/plain") {
          truncated ||= plain.length + decoded.length + (plain ? 1 : 0) > MAX_BODY_CHARS;
          plain = appendBounded(plain, decoded, MAX_BODY_CHARS);
        }
        if (part.mimeType === "text/html") {
          truncated ||= html.length + decoded.length + (html ? 1 : 0) > MAX_BODY_CHARS;
          html = appendBounded(html, decoded, MAX_BODY_CHARS);
        }
      } catch {
        decodingErrors.push(part.partId ?? "");
      }
    }
    for (let index = (part.parts?.length ?? 0) - 1; index >= 0; index -= 1) {
      pending.push(part.parts![index]!);
    }
  }
  return {
    plaintextBody: plain || null,
    htmlBody: html || null,
    attachments,
    truncated: truncated || pending.length > 0,
    decodingErrors,
  };
}

/**
 * Gmail returns a text body already converted to UTF-8 while its header still
 * names the sender's charset, so the declared charset only applies to bytes
 * that aren't UTF-8 text. NUL (UTF-16) and ESC (ISO-2022) mark unconverted
 * bytes that would pass as UTF-8. Bytes the charset can't read become U+FFFD
 * so the rest of the body survives.
 */
function decodeText(
  bytes: Uint8Array,
  charset: string | undefined,
): { text: string; exact: boolean } {
  const converted = !bytes.includes(0x00) && !bytes.includes(0x1b);
  for (const label of converted ? ["utf-8", charset] : [charset, "utf-8"]) {
    if (!label) continue;
    try {
      return { text: new TextDecoder(label, { fatal: true }).decode(bytes), exact: true };
    } catch {
      // Not this charset, or not one this runtime knows.
    }
  }
  let lenient = new TextDecoder("utf-8");
  try {
    if (charset) lenient = new TextDecoder(charset);
  } catch {
    // An unknown charset reads as UTF-8.
  }
  return { text: lenient.decode(bytes), exact: false };
}

export function messageView(value: unknown): "metadata" | "minimal" | "full" {
  if (value === undefined || value === "MESSAGE_FORMAT_UNSPECIFIED" || value === "FULL_CONTENT")
    return "full";
  if (value === "MINIMAL") return "minimal";
  if (value === "METADATA_ONLY") return "metadata";
  throw new GmailRestInputError("messageFormat is invalid");
}

export function threadView(value: unknown): "metadata" | "minimal" {
  if (value === undefined || value === "THREAD_VIEW_UNSPECIFIED" || value === "THREAD_VIEW_MINIMAL")
    return "minimal";
  if (value === "THREAD_VIEW_METADATA_ONLY") return "metadata";
  throw new GmailRestInputError("view is invalid");
}

export function draftView(value: unknown): "metadata" | "full" {
  if (value === undefined || value === "DRAFT_VIEW_UNSPECIFIED" || value === "DRAFT_VIEW_FULL")
    return "full";
  if (value === "DRAFT_VIEW_METADATA_ONLY") return "metadata";
  throw new GmailRestInputError("view is invalid");
}

function appendBounded(current: string, next: string, limit: number): string {
  if (current.length >= limit) return current;
  const remaining = limit - current.length;
  const appended =
    next.length > remaining
      ? `${next.slice(0, Math.max(0, remaining - 18))}\n[content truncated]`
      : next;
  return current ? `${current}\n${appended}`.slice(0, limit) : appended.slice(0, limit);
}

export function decodeBinary(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*={0,2}$/u.test(value) || value.replace(/=+$/u, "").length % 4 === 1)
    throw new GmailRestProviderError("Invalid base64url Gmail bytes");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value.replace(/=+$/u, ""))
    throw new GmailRestProviderError("Invalid base64url Gmail bytes");
  return bytes;
}

export function walkParts(root: GmailPart | undefined): GmailPart[] {
  const pending = root ? [root] : [],
    result: GmailPart[] = [];
  while (pending.length && result.length < 2048) {
    const part = pending.pop()!;
    result.push(part);
    for (let i = (part.parts?.length ?? 0) - 1; i >= 0; i--) pending.push(part.parts![i]!);
  }
  return result;
}

export function isTextBody(part: GmailPart): boolean {
  const disposition = headerMap(part.headers)["content-disposition"] ?? "";
  return (
    !part.filename &&
    !/^attachment\b/iu.test(disposition) &&
    ["text/plain", "text/html"].includes(part.mimeType ?? "")
  );
}
