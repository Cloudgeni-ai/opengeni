import { createHash } from "node:crypto";

/** The SHA-256 digest of text (as UTF-8) or bytes, in hexadecimal. */
export function hexDigest(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The length of a string's UTF-8 encoding, without building it. */
export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
