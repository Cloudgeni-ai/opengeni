import {
  getErrorReportingSettings,
  type ErrorReportingSettings,
} from "@opengeni/config/error-reporting";
import { startErrorReporting, type ErrorReporting } from "@opengeni/observability/sentry";

/**
 * Sends one test event to the configured error-reporting DSN and prints
 * whether the collector accepted it (docs/application-observability.md
 * "Error reporting"). Run it where the deployment's settings are, for example
 * from /app in an API pod:
 *
 *   bun run operator:sentry-test-event
 *
 * Exit status: 0 accepted, 1 rejected or no response, 2 not configured.
 * The event goes through the same scrubbing as every other event. The DSN is
 * never printed; only its host and project.
 */

export type SentryTestEventDependencies = {
  settings: (env: NodeJS.ProcessEnv) => ErrorReportingSettings;
  start: (settings: ErrorReportingSettings) => Promise<ErrorReporting | null>;
  output: (line: string) => void;
};

const defaultDependencies: SentryTestEventDependencies = {
  settings: (env) => getErrorReportingSettings(env),
  start: async (settings) => await startErrorReporting(settings, { component: "operator" }),
  output: (line) => console.log(line),
};

function describeDsn(dsn: string): string {
  const url = new URL(dsn);
  const project = url.pathname.split("/").filter(Boolean).at(-1);
  return `${url.host} (project ${project})`;
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: SentryTestEventDependencies = defaultDependencies,
  timeoutMs = 10_000,
): Promise<number> {
  const settings = dependencies.settings(env);
  if (!settings.sentryDsn) {
    dependencies.output("Error reporting is off: OPENGENI_SENTRY_DSN is not set.");
    return 2;
  }
  const reporting = await dependencies.start(settings);
  if (!reporting) {
    dependencies.output("Error reporting did not start.");
    return 2;
  }
  try {
    dependencies.output(
      `Sending a test event to ${describeDsn(settings.sentryDsn)}: ` +
        `release ${reporting.release}, environment ${reporting.environment}.`,
    );
    const result = await reporting.sendTestEvent(timeoutMs);
    if (result.accepted) {
      dependencies.output(`Accepted (HTTP ${result.statusCode}); event ID ${result.eventId}.`);
      return 0;
    }
    dependencies.output(
      result.statusCode === undefined
        ? `Not accepted: no HTTP response from the collector (unreachable, or none within ${timeoutMs} ms); event ID ${result.eventId}.`
        : `Not accepted: the collector answered HTTP ${result.statusCode}; event ID ${result.eventId}.`,
    );
    return 1;
  } finally {
    await reporting.close(2_000);
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
