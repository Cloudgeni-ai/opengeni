import { SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS } from "@opengeni/contracts/values";
import { z } from "zod";
import { EnvBoolean } from "./env-values";

export const platformServiceFields = {
  serviceName: z.string().default("opengeni"),
  environment: z.string().default("local"),
  deploymentRevision: z.string().default("dev"),
  // The release-train version baked into official images (OPENGENI_SERVER_VERSION).
  // Absent on dev/source builds — consumers must treat it as optional.
  serverVersion: z.string().optional(),
  databaseUrl: z.string().default("postgres://opengeni:opengeni@127.0.0.1:5432/opengeni"),
  // Optional files holding the runtime login's password (the user in
  // databaseUrl), read on every new connection so the password can be rotated
  // without a restart. Unset → the URL password, exactly as before. A missing
  // or empty current file also falls back to the URL password; a missing or
  // empty previous file means no previous candidate. During a rotation the
  // pools try previous first and switch to current after one rejected login.
  // See docs/deployment.md ("Rotating the runtime database password").
  databasePasswordFile: z.string().optional(),
  databasePreviousPasswordFile: z.string().optional(),
  // LISTEN needs a session-pinned connection. Direct deployments reuse the
  // ordinary URL; transaction poolers supply this separate direct endpoint.
  databaseNotificationUrl: z.string().optional(),
  // A transaction pooler in front of databaseUrl: `postgres://host:port`, with
  // `?sslmode=require` when the pooler serves TLS. The login, password and
  // database stay those of OPENGENI_DATABASE_URL. See
  // settings/database-pooler.ts and docs/deployment.md ("Connection pooler").
  databasePoolerUrl: z.string().optional(),
  // API application pool only. Managed auth owns its separate pool; readiness
  // reuses the application handle. Keep the historical default for existing
  // deployments and let operators budget this per process with replica counts.
  apiDatabasePoolMax: z.coerce.number().int().positive().default(32),
  // Named prepared statements for the application database pools. Unset → on
  // for direct connections and off when the URL targets port 6432 (PgBouncer's
  // port, including Azure Flexible Server's built-in pooler). Set false for any
  // other transaction-pooling proxy; set true to force them on.
  databasePreparedStatements: EnvBoolean.optional(),
  // Application pool connection recycling, in seconds. Unset → the pool
  // defaults in @opengeni/db: idle connections close after 30 s and each
  // connection lives at most 600 s (jittered down by up to a quarter), because
  // every PostgreSQL backend keeps its catalog cache and prepared plans until
  // it closes. 0 disables the timer. The ceiling is the longest timer the
  // runtime can arm (2^31 - 1 ms); a longer one would fire after 1 ms.
  databasePoolIdleTimeoutSeconds: z.coerce.number().int().nonnegative().max(2_147_483).optional(),
  databasePoolMaxLifetimeSeconds: z.coerce.number().int().nonnegative().max(2_147_483).optional(),
  // Count queries without an answer for about 30 seconds, by what PostgreSQL
  // says about them. Uses at most one extra connection per process, only while
  // it asks (docs/deployment.md, "Counting queries that get no answer").
  databaseUnansweredQueryCheckEnabled: EnvBoolean.default(false),
  // The main database pool of each worker process, control and turn. A turn's
  // claim reads on four connections at once, so a smaller pool makes it wait.
  workerDatabasePoolMax: z.coerce.number().int().positive().default(10),
  // Worker main pool connections kept open between turns (pinged before the
  // idle timeout). Unset → 8 for the turn worker, 0 for the control worker.
  workerDatabaseWarmConnections: z.coerce.number().int().nonnegative().max(100).optional(),
  // Scheduled-run start pacing per organization (docs/scheduled-task-
  // access.md, "Start pacing"). Unset → 2000 ms spacing, 60000 ms cap; a
  // spacing of 0 turns pacing off. The cap may not exceed the workflow's own
  // clamp, SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS (120000 ms).
  scheduledTaskStartSpacingMs: z.coerce.number().int().nonnegative().max(60_000).optional(),
  scheduledTaskStartMaxDelayMs: z.coerce
    .number()
    .int()
    .nonnegative()
    .max(SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS)
    .optional(),
  // Step I (§7.8 runtime half). Dedicated Postgres schema for the EMBEDDED
  // topology. Default "" → standalone: no search_path scoping, server default
  // (`public`). When set (e.g. "opengeni"), the db handle + the managed-auth
  // pool send `search_path = "<dbSchema>","opengeni_private","public"` so every
  // query resolves into the dedicated schema with NO query rewrite (schema-isolation contract F1).
  dbSchema: z.string().default(""),
  // Step I (§7.7). RLS posture. "force" (default) = today's FORCE-RLS via the
  // non-owner `opengeni_app` role. "scoped" = the embedded owner-role path (the
  // GUC is still emitted defensively, so the query path is identical).
  rlsStrategy: z.enum(["force", "scoped"]).default("force"),
  // Exact PostgreSQL login identity required by the standalone FORCE-RLS
  // startup/readiness assertion. Embedded `scoped` hosts own their role model
  // and are deliberately not constrained to this name.
  runtimeDatabaseRole: z.string().min(1).default("opengeni_app"),
  natsUrl: z.string().default("nats://127.0.0.1:4222"),
  // Servers in the NATS cluster (deploy/stacks/official-nats.ha.values.yaml
  // runs 3). Lets every process notice missing routes between servers, even
  // one that started while they were missing. Unset for a single server.
  natsClusterSize: z.coerce.number().int().positive().optional(),
  temporalHost: z.string().default("127.0.0.1:7233"),
  temporalNamespace: z.string().default("default"),
  temporalTaskQueue: z.string().default("opengeni-runs-ts"),
  temporalTlsEnabled: EnvBoolean.default(false),
  temporalApiKey: z.string().optional(),
  temporalTlsServerName: z.string().optional(),
  temporalTlsRootCaCertificateBase64: z.string().optional(),
  temporalTlsClientCertificateBase64: z.string().optional(),
  temporalTlsClientPrivateKeyBase64: z.string().optional(),
  // Which engine coordinates session loops, turn dispatch, background jobs and
  // user schedules. `temporal` (the default) keeps today's behaviour exactly.
  // `postgres` runs the Postgres-native coordinator, turn dispatch, pg-boss jobs
  // and next_fire_at schedules; Temporal is then optional (docs/postgres-orchestrator.md).
  orchestrator: z.enum(["temporal", "postgres"]).default("temporal"),
  // Whether this process also runs the other engine so work it still owns can
  // finish (cutover and rollback). `auto`: with `postgres`, drain Temporal when
  // OPENGENI_TEMPORAL_HOST is set; with `temporal`, drain Postgres only once the
  // Postgres engine has been used on this database (a durable marker row).
  orchestratorDrain: z.enum(["auto", "true", "false"]).default("auto"),
  // Postgres engine: a running turn whose worker did not renew its lease for
  // this long is declared lost and recovered (Temporal's heartbeatTimeout
  // analogue). Runners renew every 10 s; the sweeper also waits until it has
  // had healthy database access this long, so a database outage does not
  // declare live turns lost.
  orchestratorTurnLeaseMs: z.coerce.number().int().min(15_000).max(600_000).default(60_000),
  // Postgres engine: session loops one control process runs at once. A loop
  // whose turn runs gives its slot back until the turn settles, so this caps
  // sessions being decided, not running turns.
  orchestratorMaxSessionLoops: z.coerce.number().int().min(1).max(10_000).default(512),
  // Postgres engine: connections of its own pool in a control worker and in a
  // turn worker (claims, lease renewals, dispatch, sweeps, hint flushes;
  // pg-boss and activities keep the shared pool), opened on demand. Each
  // counts against max_connections. A control worker's session loops need
  // about 10 (docs/postgres-orchestrator.md, "Benchmark").
  orchestratorControlPoolMax: z.coerce.number().int().min(1).max(100).default(10),
  orchestratorTurnPoolMax: z.coerce.number().int().min(1).max(100).default(3),
  // True when OPENGENI_TEMPORAL_HOST was set explicitly (not the built-in default).
  temporalHostConfigured: EnvBoolean.default(false),
  startupDependencyRetryAttempts: z.coerce.number().int().positive().default(30),
  startupDependencyRetryInitialDelayMs: z.coerce.number().int().positive().default(1000),
  startupDependencyRetryMaxDelayMs: z.coerce.number().int().positive().default(5000),
};
