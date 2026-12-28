import type postgres from "postgres";
import { migrationRequiredEarlierReleases } from "./migration-phases";

/** How long the database must have no other client before nothing is running. */
const QUIET_MS = 10_000;
const SAMPLE_MS = 500;

/** Pending migrations whose named earlier migration had not been applied yet. */
export function missingEarlierReleases(
  sources: ReadonlyMap<string, string>,
  applied: ReadonlySet<string>,
): { file: string; requires: string }[] {
  return [...sources].flatMap(([file, source]) =>
    migrationRequiredEarlierReleases(source)
      .filter((requires) => !applied.has(requires))
      .map((requires) => ({ file, requires })),
  );
}

/**
 * Refuses, before anything is applied, a migration that breaks a release this
 * database may still be serving. `-- requires-earlier-release: <migration>`
 * names the migration whose release first stopped depending on what goes away.
 * When that one is pending too, the running release is older than it.
 *
 * Nothing can break in a database without chats, or when no service runs. The
 * runner sees the latter itself: API and workers always hold connections.
 */
export async function assertEarlierReleasesRan(
  sql: postgres.Sql,
  input: {
    sources: ReadonlyMap<string, string>;
    applied: ReadonlySet<string>;
    servicesStopped: boolean;
  },
): Promise<void> {
  const missing = missingEarlierReleases(input.sources, input.applied)[0];
  if (!missing || input.servicesStopped) return;
  // The file size, not a count: row security could hide the rows.
  const [sessions] = await sql`
    select coalesce(pg_relation_size(to_regclass('sessions')), 0) > 0 as used`;
  if (!sessions?.used) return;
  const quietAt = Date.now() + QUIET_MS;
  while (!(await otherClientsConnected(sql))) {
    if (Date.now() >= quietAt) return;
    await Bun.sleep(SAMPLE_MS);
  }
  throw new Error(
    `Migration ${missing.file} breaks releases older than ${missing.requires}, and this ` +
      "database has not run a newer one. Something is connected to it, so such a release may " +
      "still be running. Nothing was changed. Either roll out a release that has " +
      `${missing.requires} but not ${missing.file} first, on every API and worker, or stop ` +
      "every Opengeni service and run the upgrade again. If only something else is connected, " +
      "such as monitoring, set OPENGENI_MIGRATION_SERVICES_STOPPED=true for the migration.",
  );
}

async function otherClientsConnected(sql: postgres.Sql): Promise<boolean> {
  // Database and role are visible for every backend; backend_type is not, for
  // another role's. Workers of the server itself have no role.
  const [row] = await sql`
    select exists (
      select 1 from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and usename is not null
        and coalesce(backend_type, 'client backend') = 'client backend'
    ) as connected`;
  return row?.connected === true;
}
