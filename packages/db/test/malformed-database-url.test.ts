import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

/** Every entry point a person or Job runs, with the setting it must name. */
const ENTRY_POINTS: ReadonlyArray<readonly [string, string, string[]]> = [
  ["migrate", "OPENGENI_MIGRATIONS_DATABASE_URL", ["packages/db/src/migrate.ts"]],
  ["migrate --plan", "OPENGENI_MIGRATIONS_DATABASE_URL", ["packages/db/src/migrate.ts", "--plan"]],
  ["provision-roles", "OPENGENI_DATABASE_ADMIN_URL", ["packages/db/src/provision-roles.ts"]],
  ["runtime posture", "OPENGENI_DATABASE_URL", ["packages/db/src/runtime-posture-cli.ts"]],
  ["lifecycle backfill", "OPENGENI_DATABASE_URL", ["packages/db/src/lifecycle-fact-backfill.ts"]],
  [
    "OAuth client backfill",
    "OPENGENI_MIGRATIONS_DATABASE_URL",
    ["packages/db/src/connection-oauth-client-backfill.ts"],
  ],
  [
    "session content compaction",
    "OPENGENI_DATABASE_URL",
    ["packages/db/src/session-content-compaction.ts"],
  ],
  ["preflight", "OPENGENI_DATABASE_URL", ["scripts/deployment-preflight.ts", "--live"]],
  ["API", "OPENGENI_DATABASE_URL", ["apps/api/src/index.ts"]],
  [
    "sign-in token re-encryption",
    "OPENGENI_DATABASE_URL",
    ["apps/api/src/reencrypt-managed-auth-tokens.ts"],
  ],
  [
    "catalog import",
    "OPENGENI_DATABASE_URL",
    [
      "scripts/import-integrations-catalog.ts",
      "--snapshot",
      "data/catalog/integrations-snapshot.json",
    ],
  ],
  ["signup replay", "OPENGENI_MIGRATIONS_DATABASE_URL", ["scripts/operator/signup-replay.ts"]],
  [
    "realtime debug",
    "OPENGENI_MIGRATIONS_DATABASE_URL",
    ["scripts/realtime-debug.ts", "00000000-0000-4000-8000-000000000000"],
  ],
  ["worker", "OPENGENI_DATABASE_URL", ["apps/worker/src/index.ts"]],
];

describe("a malformed database URL", () => {
  test.each(ENTRY_POINTS)(
    "%s names %s and prints none of the value",
    async (_label, setting, command) => {
      const environment = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("OPENGENI_")),
      );
      const child = Bun.spawn([process.execPath, ...command], {
        cwd: ROOT,
        env: {
          ...environment,
          OPENGENI_WORKER_ROLE: "turn",
          [setting]: "postgres://user:s3cret/pw@db.invalid/app",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const output = stdout + stderr;
      expect(exitCode).not.toBe(0);
      expect(output).toContain(setting);
      expect(output).not.toMatch(/s3cret|db\.invalid|user:/);
    },
    90_000,
  );
});
