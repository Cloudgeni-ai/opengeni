import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { connectorAttachmentFileName } from "../connector-attachments";
import { optionalEmailArray, optionalString, requiredString } from "./arguments";
import { MAX_ATTACHMENT_BYTES } from "./constants";
import { GmailRestInputError } from "./errors";
import { encodeHeader, escapeQuoted, headerMap, safeHeaderValue } from "./headers";
import { formatMailbox } from "./mailboxes";
import type { GmailMessage } from "./types";

/**
 * A person approved this email without a subject, so a reply doesn't take the
 * one it answers. No caller can write it: a tool call's arguments are JSON.
 */
export const APPROVED_EMPTY_SUBJECT = Symbol("opengeni.approvedEmptySubject");

export function buildDraftMime(args: Record<string, unknown>, reply: GmailMessage | null): string {
  const to = optionalEmailArray(args.to, "to");
  const cc = optionalEmailArray(args.cc, "cc");
  const bcc = optionalEmailArray(args.bcc, "bcc");
  const replyHeaders = headerMap(reply?.payload?.headers);
  const subject =
    args.subject === APPROVED_EMPTY_SUBJECT
      ? ""
      : (optionalString(args.subject, "subject", 998) ?? replySubject(replyHeaders.subject));
  const body = optionalString(args.body, "body", 2 * 1024 * 1024) ?? "";
  const htmlBody = optionalString(args.htmlBody, "htmlBody", 2 * 1024 * 1024);
  const attachments = parseAttachments(args.attachments);
  const headers = [
    ...(args.from ? [`From: ${formatMailbox(requiredString(args.from, "from", 998))}`] : []),
    ...(args.replyTo
      ? [`Reply-To: ${formatMailbox(requiredString(args.replyTo, "replyTo", 998))}`]
      : []),
    ...(to.length ? [`To: ${to.join(", ")}`] : []),
    ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []),
    ...(bcc.length ? [`Bcc: ${bcc.join(", ")}`] : []),
    `Subject: ${encodeHeader(subject)}`,
    "MIME-Version: 1.0",
    `Message-ID: <${crypto.randomUUID()}@opengeni.invalid>`,
    `Date: ${new Date().toUTCString()}`,
  ];
  const replyMessageId = replyHeaders["message-id"];
  if (replyMessageId) {
    headers.push(`In-Reply-To: ${safeHeaderValue(replyMessageId)}`);
    headers.push(`References: ${replyReferences(replyHeaders.references, replyMessageId)}`);
  }
  const bodyEntity = mimeBody(body, htmlBody);
  if (attachments.length === 0) return `${headers.join("\r\n")}\r\n${bodyEntity}`;
  const mixed = mixedEntity(bodyEntity, attachments);
  return `${headers.join("\r\n")}\r\n${mixed}`;
}

export type MimeAttachment = {
  content: Buffer;
  filename: string;
  mimeType: string;
  /** What follows the type in its header, each with its leading ";". */
  typeParameters?: string;
  inline: boolean;
  contentId: string | undefined;
};

/** A message body with its attachments, from its own Content-Type header on. */
export function mixedEntity(bodyEntity: string, attachments: readonly MimeAttachment[]): string {
  const boundary = `opengeni-mixed-${crypto.randomUUID()}`;
  const parts = [`--${boundary}\r\n${bodyEntity}`];
  for (const attachment of attachments) {
    const disposition = attachment.inline ? "inline" : "attachment";
    const filename = attachment.filename ? `; ${fileNameParameter(attachment.filename)}` : "";
    parts.push(
      `--${boundary}\r\nContent-Type: ${attachment.mimeType}${attachment.typeParameters ?? ""}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: ${disposition}${filename}\r\n${attachment.contentId ? `Content-ID: <${attachment.contentId}>\r\n` : ""}\r\n${wrapBase64(attachment.content.toString("base64"))}`,
    );
  }
  parts.push(`--${boundary}--`);
  return `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts.join("\r\n")}`;
}

/**
 * The attachment's name, written once. With both a plain and an encoded name,
 * Gmail shows the plain one, so "bjørk.csv" would arrive as "bj_rk.csv".
 */
function fileNameParameter(name: string): string {
  if (/^[\x20-\x7e]*$/u.test(name)) return `filename="${escapeQuoted(name)}"`;
  const encoded = encodeURIComponent(name.replace(/\p{Surrogate}/gu, "\ufffd")).replace(
    /['()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `filename*=UTF-8''${encoded}`;
}

const MAX_REPLY_REFERENCES = 100;

/**
 * The conversation's message IDs, one per folded line so none passes the
 * 998-character line limit. A very long conversation keeps its first ID and
 * its newest ones, which mail clients thread by.
 */
function replyReferences(references: string | undefined, messageId: string): string {
  const ids = `${references ?? ""} ${messageId}`
    .split(/\s+/u)
    .filter((id) => id && id.length <= 900);
  const kept =
    ids.length > MAX_REPLY_REFERENCES ? [ids[0]!, ...ids.slice(1 - MAX_REPLY_REFERENCES)] : ids;
  return kept.join("\r\n ");
}

export function mimeBody(plain: string, html: string | undefined): string {
  if (!html) {
    return `Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(Buffer.from(plain).toString("base64"))}`;
  }
  const boundary = `opengeni-alt-${crypto.randomUUID()}`;
  return [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(plain).toString("base64")),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(html).toString("base64")),
    `--${boundary}--`,
  ].join("\r\n");
}

function parseAttachments(value: unknown): MimeAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) {
    throw new GmailRestInputError("attachments must be an array with at most 100 items");
  }
  let total = 0;
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new GmailRestInputError(`attachments[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    const encoded =
      record.content === ""
        ? ""
        : requiredString(record.content, `attachments[${index}].content`, 40_000_000);
    const content = decodeAttachmentContent(encoded, index);
    total += content.byteLength;
    if (total > MAX_ATTACHMENT_BYTES) {
      throw new GmailRestInputError("combined attachment bytes exceed 25MB");
    }
    return {
      content,
      ...attachmentMetadata(record, index),
    };
  });
}

/** Metadata validation must not decode inline payloads during file preflight.
 * Their bytes are decoded once, under the aggregate limit in parseAttachments. */
export function attachmentMetadata(record: Record<string, unknown>, index: number) {
  return {
    filename: optionalString(record.filename, `attachments[${index}].filename`, 255) ?? "",
    mimeType: attachmentMimeType(record.mimeType, index),
    inline: record.inline === true,
    contentId: optionalContentId(record.contentId),
  };
}

function decodeAttachmentContent(value: string, index: number): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new GmailRestInputError(`attachments[${index}].content must be valid base64`);
  }
  return Buffer.from(value, "base64");
}

function replySubject(value: string | undefined): string {
  if (!value) return "";
  return /^re:/iu.test(value) ? value : `Re: ${value}`;
}

function attachmentMimeType(value: unknown, index: number): string {
  const mimeType =
    optionalString(value, `attachments[${index}].mimeType`, 255) ?? "application/octet-stream";
  if (!/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(mimeType)) {
    throw new GmailRestInputError(`attachments[${index}].mimeType is invalid`);
  }
  return mimeType;
}

function wrapBase64(value: string): string {
  return value.match(/.{1,76}/gu)?.join("\r\n") ?? "";
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertContentHash(bytes: Uint8Array, value: unknown): void {
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{64}$/iu.test(value) ||
    sha256(bytes) !== value.toLowerCase()
  )
    throw new GmailRestInputError(
      "Draft content changed or no exact reviewed contentSha256 was supplied; read the draft again before sending",
    );
}

export const safeFileName = (value: string): string => connectorAttachmentFileName(value);

function optionalContentId(value: unknown): string | undefined {
  const id = optionalString(value, "contentId", 255);
  if (id && !/^[^<>\s\u0000-\u001f\u007f]+$/u.test(id))
    throw new GmailRestInputError("contentId is invalid");
  return id;
}
