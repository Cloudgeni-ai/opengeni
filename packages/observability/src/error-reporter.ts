/**
 * The process-wide error report hook. `Observability.error` forwards each
 * logged Error here exactly once, and the process fatal boundaries forward the
 * failures they catch themselves. Nothing is installed by default: without a
 * reporter (no error-reporting DSN configured) every call is a no-op and no
 * reporting SDK is ever loaded. See `./sentry.ts` and
 * docs/application-observability.md "Error reporting".
 */

export type ErrorReport = {
  error: unknown;
  /** The reviewed, static log message the error was logged under. */
  message: string;
  /** Content-free attributes: the same projection the public log line carries. */
  attributes?: Record<string, string | number | boolean | null | undefined>;
  /** Defaults to the component the reporter was started for. */
  component?: string;
  level?: "error" | "fatal";
};

export type ErrorReporter = {
  report: (report: ErrorReport) => void;
  flush: (timeoutMs: number) => Promise<boolean>;
};

const REPORTER_KEY = Symbol.for("opengeni.observability.errorReporter");

type ReporterHost = { [REPORTER_KEY]?: ErrorReporter };

// Held on globalThis so every copy of this module in a process (bundled
// chunks, a package and its consumer) forwards to the one installed reporter.
function host(): ReporterHost {
  return globalThis as ReporterHost;
}

/** Installs the process's reporter; the returned function removes it again. */
export function installErrorReporter(reporter: ErrorReporter): () => void {
  host()[REPORTER_KEY] = reporter;
  return () => {
    if (host()[REPORTER_KEY] === reporter) delete host()[REPORTER_KEY];
  };
}

export function errorReporterInstalled(): boolean {
  return host()[REPORTER_KEY] !== undefined;
}

/** Never throws: a failing reporter must not change the caller's error path. */
export function reportError(report: ErrorReport): void {
  const reporter = host()[REPORTER_KEY];
  if (!reporter) return;
  try {
    reporter.report(report);
  } catch {
    // Reporting is best-effort.
  }
}

/** Bounded drain of queued reports; resolves true when nothing is left. */
export async function flushErrorReporter(timeoutMs = 2_000): Promise<boolean> {
  const reporter = host()[REPORTER_KEY];
  if (!reporter) return true;
  try {
    return await reporter.flush(timeoutMs);
  } catch {
    return false;
  }
}
