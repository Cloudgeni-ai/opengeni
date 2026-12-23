import { ReasoningEffort } from "@opengeni/contracts";
import type { z } from "zod";
import { splitCsv, uniqueValues } from "./env-values";
import type { Settings } from "./schema";

export function configuredAllowedReasoningEfforts(
  settings: Settings,
): Array<z.infer<typeof ReasoningEffort>> {
  return uniqueValues([
    settings.openaiReasoningEffort,
    ...splitCsv(settings.openaiAllowedReasoningEfforts),
  ]).map((value) => ReasoningEffort.parse(value));
}

/**
 * The deployment's encryption key and, while it is being replaced, the key it
 * replaces (`OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY_PREVIOUS`). Stored values are
 * written with `current` and read with either. Anything else derived from the
 * key chooses explicitly.
 */
export type EnvironmentsEncryptionKeyring = {
  current: Uint8Array;
  previous: Uint8Array | null;
};

/** What encrypts and decrypts stored values: a keyring, or one key alone. */
export type EnvironmentsEncryptionKey = Uint8Array | EnvironmentsEncryptionKeyring;

/** The key new values are written with, and new digests are computed with. */
export function currentEncryptionKey(key: EnvironmentsEncryptionKey): Uint8Array {
  return key instanceof Uint8Array ? key : key.current;
}

/** Every key a stored value may be under, the current one first. */
export function acceptedEncryptionKeys(key: EnvironmentsEncryptionKey): Uint8Array[] {
  if (key instanceof Uint8Array) return [key];
  return key.previous ? [key.current, key.previous] : [key.current];
}

/**
 * Decodes OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY and its `_PREVIOUS` value
 * (base64, exactly 32 bytes each). Returns null when no current key is set.
 * Throws naming only the env var, never echoing its value.
 */
export function environmentsEncryptionKeyring(
  settings: Pick<Settings, "environmentsEncryptionKey" | "environmentsEncryptionKeyPrevious">,
): EnvironmentsEncryptionKeyring | null {
  const name = "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY";
  if (!settings.environmentsEncryptionKey) {
    if (settings.environmentsEncryptionKeyPrevious)
      throw new Error(`${name}_PREVIOUS requires ${name}`);
    return null;
  }
  const current = decodeEncryptionKey(name, settings.environmentsEncryptionKey);
  if (!settings.environmentsEncryptionKeyPrevious) return { current, previous: null };
  const previous = decodeEncryptionKey(
    `${name}_PREVIOUS`,
    settings.environmentsEncryptionKeyPrevious,
  );
  if (Buffer.from(previous).equals(Buffer.from(current)))
    throw new Error(`${name}_PREVIOUS must differ from ${name}`);
  return { current, previous };
}

/**
 * The current encryption key alone. Reading stored values with it misses those
 * still under the key being replaced: use {@link environmentsEncryptionKeyring}.
 * Kept for hosts that embed the packages.
 */
export function environmentsEncryptionKeyBytes(settings: Settings): Uint8Array | null {
  return environmentsEncryptionKeyring(settings)?.current ?? null;
}

function decodeEncryptionKey(name: string, value: string): Uint8Array {
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32) {
    throw new Error(
      `${name} must be base64 for exactly 32 bytes (generate with: openssl rand -base64 32)`,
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
