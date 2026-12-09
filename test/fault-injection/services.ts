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
  /**
   * Temporal namespace of this run. External services share one Temporal
   * server, and the engine's singleton workflows (the wake dispatcher, the
   * maintenance cadences) have fixed ids: in a shared namespace a run that
   * stopped without cleanup keeps them open on its own task queue, and every
   * later run only signals them (signalWithStart), so nothing polls them.
   * Each external run therefore gets its own namespace.
   */
  temporalNamespace: string;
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

async function withTemporal<T>(
  address: string,
  use: (connection: import("@temporalio/client").Connection) => Promise<T>,
): Promise<T> {
  const { Connection } = await import("@temporalio/client");
  const connection = await Connection.connect({ address, connectTimeout: 5_000 });
  try {
    return await use(connection);
  } finally {
    await connection.close();
  }
}

/** Registers `namespace` and waits until the frontend serves it. */
async function createTemporalNamespace(address: string, namespace: string): Promise<void> {
  await withTemporal(address, async (connection) => {
    type Retention = NonNullable<
      NonNullable<
        Parameters<typeof connection.workflowService.registerNamespace>[0]
      >["workflowExecutionRetentionPeriod"]
    >;
    await connection.workflowService
      .registerNamespace({
        namespace,
        // protobufjs accepts a number where the generated type says Long.
        workflowExecutionRetentionPeriod: { seconds: 24 * 60 * 60 } as unknown as Retention,
      })
      .catch((error: unknown) => {
        if (!String(error).includes("already exists")) throw error;
      });
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        await connection.workflowService.countWorkflowExecutions({ namespace });
        await connection.workflowService.describeWorkflowExecution({
          namespace,
          execution: { workflowId: "fault-namespace-probe" },
        });
        return;
      } catch (error) {
        // A missing workflow means the namespace is served.
        const message = String(error);
        if (/not found/i.test(message) && !/namespace/i.test(message)) return;
        if (Date.now() > deadline) throw error;
        await Bun.sleep(1_000);
      }
    }
  });
}

async function deleteTemporalNamespace(address: string, namespace: string): Promise<void> {
  await withTemporal(address, (connection) =>
    connection.operatorService.deleteNamespace({ namespace }),
  ).catch((error: unknown) => {
    console.warn(`could not delete Temporal namespace ${namespace}: ${String(error)}`);
  });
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
  const temporalNamespace = options.database.replaceAll("_", "-");
  if (options.temporalHost) await createTemporalNamespace(options.temporalHost, temporalNamespace);
  const parsed = new URL(options.serverUrl);
  return {
    adminUrl,
    runtimeUrl: withDatabase(options.serverUrl, options.database, APP_ROLE, APP_PASSWORD),
    pgHost: parsed.hostname,
    pgPort: Number(parsed.port || 5432),
    natsUrl: options.natsUrl,
    temporalHost: options.temporalHost,
    temporalNamespace,
    database: options.database,
    down: async () => {
      if (options.keepDatabase) return;
      if (options.temporalHost)
        await deleteTemporalNamespace(options.temporalHost, temporalNamespace);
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
    // The compose Temporal belongs to this run alone.
    temporalNamespace: "default",
    database: parsed.pathname.slice(1),
    down: () => services.down(),
  };
}
