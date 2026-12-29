import { Buffer } from "node:buffer";
import { addressParser, decodeWords } from "postal-mime";
import type { GmailHeader } from "./types";

export function headerMap(headers: GmailHeader[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const header of headers ?? []) {
    if (header.name && typeof header.value === "string")
      out[header.name.toLowerCase()] = header.value;
  }
  return out;
}

export function splitHeader(value: string | undefined): string[] {
  if (!value) return [];
  return addressParser(value, { flatten: true }).flatMap((entry) =>
    entry.address
      ? [
          entry.name
            ? `"${entry.name.replace(/["\\]/gu, "\\$&")}" <${entry.address}>`
            : entry.address,
        ]
      : [],
  );
}

/**
 * Who a From header names. An encoded name is decoded only once its address
 * is told apart, so a name can't write one; several senders are all named,
 * and a header without an address is shown as it is.
 */
export function senderOf(
  value: string | undefined,
): { name: string; address: string; others?: string[] } | null {
  if (!value?.trim()) return null;
  const senders = addressParser(value, { flatten: true }).filter((entry) => entry.address);
  const [first, ...others] = new Set(senders.map((entry) => entry.address!));
  if (!first) return { name: decodeWords(value), address: "" };
  return {
    name: decodeWords(senders[0]!.name ?? ""),
    address: first,
    ...(others.length > 0 ? { others } : {}),
  };
}

export function normalizedMessageDate(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value.slice(0, 998) : date.toISOString().slice(0, 10);
}

export function encodeHeader(value: string): string {
  const normalized = value.replace(/[\r\n]+/gu, " ");
  if (normalized.length <= 70 && !/[^\x20-\x7e]/u.test(normalized)) return normalized;
  const chunks: string[] = [];
  let chunk = "";
  for (const character of normalized) {
    if (Buffer.byteLength(chunk + character) > 42) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks.map((part) => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`).join("\r\n ");
}

export function safeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").slice(0, 998);
}

export function escapeQuoted(value: string): string {
  return value.replace(/[\r\n]/gu, " ").replace(/["\\]/gu, "\\$&");
}
