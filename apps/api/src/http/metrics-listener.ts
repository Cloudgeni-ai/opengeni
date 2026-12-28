import type { Settings } from "@opengeni/config";
import { readAutomationRunCounts, type AutomationRunCount, type Database } from "@opengeni/db";
import { Hono } from "hono";

import { requireAccessKey } from "./auth";
import type { HttpServerDrain } from "./server-drain";

type PrometheusSource = { prometheusMetrics(): Promise<string> };
type MetricsSettings = Pick<
  Settings,
  | "serviceName"
  | "environment"
  | "deploymentRevision"
  | "observabilityMetricsEnabled"
  | "apiDatabasePoolMax"
>;

const AUTOMATION_TRIGGERS = [
  "clock",
  "event",
  "once",
  "initial",
  "manual",
  "retry",
  "repair",
  "other",
] as const;
const AUTOMATION_OUTCOMES = ["ok", "failed", "skipped"] as const;
/** How long a count read may go unanswered before a scrape starts another. */
const COUNT_READ_RETRY_MS = 60_000;
const COUNT_READS_MAX = 3;

/**
 * Each API replica reads the same durable deployment-wide counter.
 *
 * The returned function never waits for PostgreSQL: it answers with the last
 * counts read and starts the next read in the background. Until a first read
 * succeeds it exports nothing rather than zeroes, a false reset. A failed read
 * keeps the last counts; the timestamp shows their age.
 *
 * A read on a connection that stopped answering may never settle, so after a
 * minute the next scrape tries another connection. Unsettled reads are limited
 * to a third of the request pool and never more than three: a stuck pool does
 * not collect them, and once all of them are stuck the counts stay as they are.
 */
export function automationRunMetrics(db: Database, settings: MetricsSettings): () => string {
  if (!settings.observabilityMetricsEnabled) return () => "";
  const maxReads = Math.min(
    COUNT_READS_MAX,
    Math.max(1, Math.floor(settings.apiDatabasePoolMax / 3)),
  );
  let text = "";
  let unsettled = 0;
  let newest = { id: 0, startedAt: 0, settled: true };
  let shownId = 0;
  const refresh = async (read: typeof newest) => {
    // The counts are at least as new as the moment the read started.
    try {
      const counts = await readAutomationRunCounts(db);
      // A read that was overtaken must not bring back older counts.
      if (read.id > shownId) {
        shownId = read.id;
        text = automationRunExposition(counts, settings, read.startedAt);
      }
    } catch {
      // PostgreSQL is unreachable: the next scrape tries again.
    } finally {
      read.settled = true;
      unsettled -= 1;
    }
  };
  return () => {
    const last = text;
    const now = Date.now();
    if (unsettled < maxReads && (newest.settled || now - newest.startedAt >= COUNT_READ_RETRY_MS)) {
      newest = { id: newest.id + 1, startedAt: now, settled: false };
      unsettled += 1;
      void refresh(newest);
    }
    return last;
  };
}

function automationRunExposition(
  rows: AutomationRunCount[],
  settings: MetricsSettings,
  refreshedAt: number,
): string {
  const values = new Map(rows.map((row) => [`${row.trigger_kind}:${row.outcome}`, row.runs]));
  const name = "opengeni_automation_runs_total";
  const refreshed = "opengeni_automation_runs_refreshed_timestamp_seconds";
  const quote = (label: string) =>
    `"${label.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"')}"`;
  const base = `service=${quote(settings.serviceName)},environment=${quote(settings.environment)},component="api",deployment_revision=${quote(settings.deploymentRevision ?? "dev")}`;
  const lines = [
    `# HELP ${name} Persisted automation runs reaching a terminal outcome, shared by all API replicas.`,
    `# TYPE ${name} counter`,
  ];
  for (const kind of AUTOMATION_TRIGGERS) {
    for (const outcome of AUTOMATION_OUTCOMES) {
      lines.push(
        `${name}{trigger_kind="${kind}",outcome="${outcome}",${base}} ${values.get(`${kind}:${outcome}`) ?? "0"}`,
      );
    }
  }
  lines.push(
    `# HELP ${refreshed} When this API replica last read ${name} from the database.`,
    `# TYPE ${refreshed} gauge`,
    `${refreshed}{${base}} ${refreshedAt / 1000}`,
  );
  return `${lines.join("\n")}\n`;
}

/** Register the Prometheus exposition route on one Hono app. */
export function registerPrometheusMetricsRoute(
  app: Hono,
  observability: PrometheusSource,
  automation?: () => string,
): void {
  app.get("/metrics", async (c) => {
    // Process-local telemetry first, so the read `automation` starts is not
    // counted in this scrape as a transaction waiting for the pool.
    const metrics = await observability.prometheusMetrics();
    return c.text(metrics + (automation?.() ?? ""), 200, {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
    });
  });
}

/**
 * Whether the public API listener serves `GET /metrics`. A deployment that sets
 * `OPENGENI_API_METRICS_PORT` moves the exposition to a dedicated internal
 * listener, so an ingress that forwards every path to the API cannot publish it.
 */
export function publicListenerServesMetrics(settings: Pick<Settings, "apiMetricsPort">): boolean {
  return settings.apiMetricsPort === undefined;
}

/**
 * The dedicated metrics listener: only `GET /metrics`, behind the same
 * deployment-key perimeter rules as the public listener. Nothing else is
 * routed here, so exposing this port to a scraper exposes nothing else.
 */
export function createMetricsListenerApp(
  settings: Settings,
  observability: PrometheusSource,
  db?: Database,
): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    await next();
    if (!c.res.headers.has("x-content-type-options")) c.header("x-content-type-options", "nosniff");
  });
  app.use("*", requireAccessKey(settings));
  registerPrometheusMetricsRoute(
    app,
    observability,
    db ? automationRunMetrics(db, settings) : undefined,
  );
  return app;
}

/** Start the dedicated listener when configured; returns undefined otherwise. */
export function startApiMetricsListener(
  settings: Settings,
  observability: PrometheusSource,
  drain?: Pick<HttpServerDrain, "fetch">,
  db?: Database,
): ReturnType<typeof Bun.serve> | undefined {
  const port = settings.apiMetricsPort;
  if (port === undefined) return undefined;
  if (port === settings.apiPort) {
    throw new Error("OPENGENI_API_METRICS_PORT must differ from OPENGENI_API_PORT");
  }
  const app = createMetricsListenerApp(settings, observability, db);
  const fetch = (request: Request) => app.fetch(request);
  return Bun.serve({
    hostname: settings.apiHost,
    port,
    fetch: drain ? drain.fetch(fetch) : fetch,
  });
}
