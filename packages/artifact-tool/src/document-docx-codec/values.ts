import type { DocumentParagraph } from "../document";
import type { ImportedParagraph } from "../document-docx-import";

export type ParagraphProjection = { source: ImportedParagraph; target: DocumentParagraph };

export function ownedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function appendMap<K, T>(map: Map<K, T[]>, key: K, value: T): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

export function initials(author: string): string {
  const value = author
    .trim()
    .split(/\s+/u)
    .slice(0, 2)
    .map((part) => Array.from(part)[0]?.toUpperCase() ?? "")
    .join("");
  return Array.from(value).slice(0, 8).join("") || "U";
}

export function ptToTwip(value: number): number {
  return Math.round(value * 20);
}

export function normalizeHex(value: string): string {
  if (!/^#?[0-9A-Fa-f]{6}$/.test(value)) throw new Error(`Invalid or unsafe color: ${value}`);
  return `#${value.replace(/^#/, "").toUpperCase()}`;
}
