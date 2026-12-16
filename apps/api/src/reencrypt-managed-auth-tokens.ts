/**
 * Rewrite every stored sign-in (OAuth) token under the current Better Auth
 * secret during a Better Auth secret rotation (docs/deployment.md, "Rotating
 * signing secrets"). Run it inside an API pod after the switch has rolled out:
 *
 *   bun run auth:reencrypt-tokens [-- --check]
 *
 * `--check` only counts. Exits 1 when a token can't be decrypted or, with
 * `--check`, when any token still needs rewriting.
 */
import { dbSearchPath, getSettings } from "@opengeni/config";
import type { ManagedEmailTransport } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import { createManagedAuth } from "./auth/managed-auth";
import { reencryptManagedAuthTokens } from "./auth/managed-auth-secret-rotation";

const noEmail: ManagedEmailTransport = {
  sender: "none@invalid",
  idempotency: { scope: "reencrypt-managed-auth-tokens", retentionSeconds: 0 },
  send: async () => {
    throw new Error("Re-encrypting stored sign-in tokens never sends email");
  },
};

export async function runReencryptManagedAuthTokens(
  argv: readonly string[] = process.argv,
): Promise<void> {
  const check = argv.includes("--check");
  const settings = getSettings();
  const searchPath = dbSearchPath(settings);
  const client: DbClient = createDb(settings.databaseUrl, {
    serviceName: "reencrypt-managed-auth-tokens",
    ...(searchPath ? { searchPath } : {}),
    rlsStrategy: settings.rlsStrategy,
    max: 2,
  });
  try {
    const auth = createManagedAuth(settings, client.db, noEmail);
    if (!auth) throw new Error("Managed auth is not enabled in this deployment");
    const result = await reencryptManagedAuthTokens(auth, { check });
    console.log(JSON.stringify({ check, ...result }, null, 2));
    if (result.unreadable.length > 0 || (check && result.reencrypted > 0)) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  await runReencryptManagedAuthTokens();
  process.exit();
}
