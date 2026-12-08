import postgres from "postgres";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";

/**
 * Backing services for a fault-injection run: PostgreSQL, NATS and
 * (for cutover flips) Temporal.
 *
 * - `external`: services the operator already runs (the dev VM's fault-*
 *   containers). Each run creates its own database on that server.
 * - `compose`: the same service containers the integration suites use
 *   (`startTestServices`), owned and removed by this run (CI).
 */
export type FaultServices = {
  /** Migration-owner URL of this run's database. */
  adminUrl: string;
  /** Runtime-role (opengeni_app) URL, before any proxy. */
  runtimeUrl: string;
  pgHost: string;
  pgPort: number;
  natsUrl: string;
  temporalHost?: string | undefined;
  database: string;
  down: () => Promise<void>;
};

const APP_ROLE = "opengeni_app";
const APP_PASSWORD = "opengeni_app";

async function migrateDatabase(adminUrl: string): Promise<void> {
  const { migrate } = await import("@opengeni/db/migrate");
  const { provisionRoles } = await import("@opengeni/db/provision-roles");
  await migrate(adminUrl);
  await provisionRoles(adminUrl, {
    appRole: APP_ROLE,
    appPassword: APP_PASSWORD,
    rlsStrategy: "force",
  });
}

function withDatabase(url: string, database: string, user?: string, password?: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user) parsed.username = user;
  if (password) parsed.password = password;
  return parsed.toString();
}

export async function externalServices(options: {
  /** Superuser URL of the server (any database). */
  serverUrl: string;
  natsUrl: string;
  temporalHost?: string | undefined;
  database: string;
  keepDatabase?: boolean;
}): Promise<FaultServices> {
  const admin = postgres(options.serverUrl, { max: 1, onnotice: () => undefined });
  try {
    await admin.unsafe(`drop database if exists ${options.database} with (force)`);
    await admin.unsafe(`create database ${options.database}`);
  } finally {
    await admin.end();
  }
  const adminUrl = withDatabase(options.serverUrl, options.database);
  await migrateDatabase(adminUrl);
  const parsed = new URL(options.serverUrl);
  return {
    adminUrl,
    runtimeUrl: withDatabase(options.serverUrl, options.database, APP_ROLE, APP_PASSWORD),
    pgHost: parsed.hostname,
    pgPort: Number(parsed.port || 5432),
    natsUrl: options.natsUrl,
    temporalHost: options.temporalHost,
    database: options.database,
    down: async () => {
      if (options.keepDatabase) return;
      const server = postgres(options.serverUrl, { max: 1, onnotice: () => undefined });
      try {
        await server.unsafe(`drop database if exists ${options.database} with (force)`);
      } finally {
        await server.end();
      }
    },
  };
}

export async function composeServices(options: { temporal: boolean }): Promise<FaultServices> {
  const services: TestServices = await startTestServices({ temporal: options.temporal });
  try {
    await services.migrate();
  } catch (error) {
    await services.down();
    throw error;
  }
  const parsed = new URL(services.databaseUrl);
  return {
    adminUrl: services.databaseUrl,
    runtimeUrl: services.runtimeDatabaseUrl,
    pgHost: parsed.hostname,
    pgPort: Number(parsed.port),
    natsUrl: services.natsUrl,
    temporalHost: options.temporal ? services.temporalHost : undefined,
    database: parsed.pathname.slice(1),
    down: () => services.down(),
  };
}
