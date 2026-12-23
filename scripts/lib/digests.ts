import { createHash } from "node:crypto";

/** The SHA-256 digest of text (as UTF-8) or bytes, in hexadecimal. */
export function hexDigest(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The SHA-256 digest of text (as UTF-8) or bytes, written `sha256:<hex>`. */
export function prefixedDigest(data: string | Uint8Array): `sha256:${string}` {
  return `sha256:${hexDigest(data)}`;
}
