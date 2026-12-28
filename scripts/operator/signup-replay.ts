/**
 * Replays the signup rules on the stored signups and prints counts only
 * (docs/signup-abuse-protection.md, "Replaying the rules"). Changes nothing:
 * everything is read in one owner transaction that is rolled back.
 *
 *   OPENGENI_MIGRATIONS_DATABASE_URL=<owner url> bun scripts/operator/signup-replay.ts
 */
import { dbSearchPath, getSettings } from "@opengeni/config";
import { createDb, replayStoredSignups } from "@opengeni/db";

if (process.argv.length > 2) throw new Error("signup-replay takes no arguments");
const url = process.env.OPENGENI_MIGRATIONS_DATABASE_URL ?? process.env.OPENGENI_DATABASE_ADMIN_URL;
if (!url) throw new Error("Set an owner database URL (OPENGENI_MIGRATIONS_DATABASE_URL)");
const searchPath = dbSearchPath(getSettings());
const client = createDb(url, { max: 1, ...(searchPath ? { searchPath } : {}) });
try {
  console.log(JSON.stringify(await replayStoredSignups(client.db), null, 2));
} finally {
  await client.close();
}
