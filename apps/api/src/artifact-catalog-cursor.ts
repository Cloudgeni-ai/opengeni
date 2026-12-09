import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  ArtifactCatalogKind,
  type VerificationSecrets,
  verificationSecretList,
} from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

const Cursor = z
  .object({
    version: z.literal(1),
    snapshotAt: z.string().datetime(),
    expiresAt: z.number().int().positive(),
    after: z
      .object({
        key: z.string().max(4096),
        kind: ArtifactCatalogKind,
        id: z.string().min(1).max(128),
        pinned: z.boolean().optional(),
      })
      .strict(),
  })
  .strict();
export type ArtifactCatalogCursor = z.infer<typeof Cursor>;

/** Encrypted as well as authenticated: a scan frontier may name a denied row.
 * Binding includes principal, workspace, owner context, permissions and filters.
 * Encodes under the first secret; decodes under any (the rest are being retired).
 */
export function artifactCatalogCursorCodec(secrets: VerificationSecrets, binding: string) {
  const keys = verificationSecretList(secrets).map((secret) =>
    createHash("sha256").update("opengeni:artifact-catalog:v1\0").update(secret).digest(),
  );
  const key = keys[0];
  if (!key) throw new Error("artifact catalog cursor secret is missing");
  const aad = createHash("sha256").update(binding).digest();
  return {
    encode(value: ArtifactCatalogCursor): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      const bytes = Buffer.concat([
        cipher.update(JSON.stringify(Cursor.parse(value)), "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64url");
    },
    decode(value: string): ArtifactCatalogCursor {
      try {
        if (value.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
        const bytes = Buffer.from(value, "base64url");
        if (bytes.length < 29 || bytes.toString("base64url") !== value) throw new Error();
        const parsed = Cursor.parse(JSON.parse(openUnderAny(keys, aad, bytes)));
        if (parsed.expiresAt <= Date.now() || Date.parse(parsed.snapshotAt) > Date.now() + 60_000)
          throw new Error();
        return parsed;
      } catch {
        throw new HTTPException(422, { message: "Invalid or expired artifact catalog cursor" });
      }
    },
  };
}

function openUnderAny(keys: readonly Buffer[], aad: Buffer, bytes: Buffer): string {
  for (const key of keys) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAAD(aad);
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
        "utf8",
      );
    } catch {
      // Not under this key; try the next.
    }
  }
  throw new Error("cursor opens under no key");
}
