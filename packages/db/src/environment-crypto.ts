import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  acceptedEncryptionKeys,
  currentEncryptionKey,
  type EnvironmentsEncryptionKey,
} from "@opengeni/config";

const CURRENT_VERSION_PREFIX = "v2";
const LEGACY_VERSION_PREFIX = "v1";
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * Encrypts one workspace environment variable value with AES-256-GCM under an
 * operator key held outside Postgres, always the current one. v2 encodes the JavaScript string as
 * UTF-16LE before encryption so every code unit (including NUL and lone
 * surrogates) round-trips exactly. Output format:
 * `v2:<b64 iv>:<b64 ciphertext||tag>`.
 */
export function encryptEnvironmentValue(
  keys: EnvironmentsEncryptionKey,
  plaintext: string,
): string {
  const key = currentEncryptionKey(keys);
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(plaintext, "utf16le")),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return `${CURRENT_VERSION_PREFIX}:${iv.toString("base64")}:${ciphertext.toString("base64")}`;
}

/**
 * Decrypts current lossless v2 values and historical UTF-8 v1 values, under
 * the current key or the one it replaces. Error
 * messages never echo plaintext or ciphertext: unknown versions throw
 * "unsupported environment value format", auth-tag mismatches throw
 * "environment value decryption failed".
 */
export function decryptEnvironmentValue(keys: EnvironmentsEncryptionKey, stored: string): string {
  const accepted = acceptedEncryptionKeys(keys);
  for (const key of accepted) assertKey(key);
  const parts = stored.split(":");
  const version = parts[0];
  if (
    parts.length !== 3 ||
    (version !== CURRENT_VERSION_PREFIX && version !== LEGACY_VERSION_PREFIX)
  ) {
    throw new Error("unsupported environment value format");
  }
  const iv = Buffer.from(parts[1]!, "base64");
  const payload = Buffer.from(parts[2]!, "base64");
  // A tag-only payload is the valid encryption of an empty value.
  if (iv.length !== IV_BYTES || payload.length < GCM_TAG_BYTES) {
    throw new Error("unsupported environment value format");
  }
  const tag = payload.subarray(payload.length - GCM_TAG_BYTES);
  const ciphertext = payload.subarray(0, payload.length - GCM_TAG_BYTES);
  for (const key of accepted) {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    try {
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      if (version === CURRENT_VERSION_PREFIX && plaintext.length % 2 !== 0) continue;
      return plaintext.toString(version === CURRENT_VERSION_PREFIX ? "utf16le" : "utf8");
    } catch {
      // Not under this key.
    }
  }
  throw new Error("environment value decryption failed");
}

function assertKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) {
    throw new Error("environment encryption key must be exactly 32 bytes");
  }
}
