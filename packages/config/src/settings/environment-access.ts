import { ReasoningEffort } from "@opengeni/contracts";
import type { z } from "zod";
import { namingSetting, splitCsv, uniqueValues } from "./env-values";
import type { Settings } from "./schema";

export function configuredAllowedReasoningEfforts(
  settings: Settings,
): Array<z.infer<typeof ReasoningEffort>> {
  return uniqueValues([
    settings.openaiReasoningEffort,
    ...splitCsv(settings.openaiAllowedReasoningEfforts),
  ]).map((value) =>
    namingSetting("OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS", () => ReasoningEffort.parse(value)),
  );
}

/**
 * Decodes OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY (base64, exactly 32 bytes) for
 * AES-256-GCM workspace environment value encryption. Returns null when unset.
 * Throws naming only the env var, never echoing its value.
 */
export function environmentsEncryptionKeyBytes(settings: Settings): Uint8Array | null {
  if (!settings.environmentsEncryptionKey) {
    return null;
  }
  const decoded = Buffer.from(settings.environmentsEncryptionKey, "base64");
  if (decoded.length !== 32) {
    throw new Error(
      "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY must be base64 for exactly 32 bytes (generate with: openssl rand -base64 32)",
    );
  }
  return new Uint8Array(decoded);
}

/**
 * The connection `search_path` for Opengeni's db handles + the managed-auth pool
 * (Step I, §7.8 runtime half). Returns `undefined` when `dbSchema` is unset
 * (standalone) so no `search_path` startup parameter is sent and the server
 * default (`public`) applies — byte-for-byte today's behavior. When `dbSchema`
 * is set (embedded), returns `"<schema>,opengeni_private,public"` — `public`
 * stays LAST so `gen_random_uuid()` (pgcrypto) and the `vector` type still
 * resolve (the schema-isolation contract live footgun). `opengeni_private` is on the path so the
 * RLS GUC-reader helpers resolve when referenced unqualified.
 */
export function dbSearchPath(settings: Pick<Settings, "dbSchema">): string | undefined {
  const schema = settings.dbSchema?.trim();
  if (!schema) {
    return undefined;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new Error(`OPENGENI_DB_SCHEMA is not a valid Postgres identifier: ${schema}`);
  }
  return `${schema},opengeni_private,public`;
}

export function collectGitIdentityEnvironment(settings: Settings): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      GIT_AUTHOR_NAME: settings.gitAuthorName,
      GIT_AUTHOR_EMAIL: settings.gitAuthorEmail,
      GIT_COMMITTER_NAME: settings.gitCommitterName ?? settings.gitAuthorName,
      GIT_COMMITTER_EMAIL: settings.gitCommitterEmail ?? settings.gitAuthorEmail,
    }).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && entry[1].trim().length > 0,
    ),
  );
}
