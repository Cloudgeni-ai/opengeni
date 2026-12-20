import { createHash } from "node:crypto";
import { installErrorReporter, type ErrorReport } from "./error-reporter";

/**
 * Optional, server-only error reporting to a Sentry-compatible DSN (Sentry,
 * self-hosted Sentry or GlitchTip). Off unless OPENGENI_SENTRY_DSN is set:
 * without a DSN nothing is imported, initialized or sent.
 *
 * Errors only. No tracing, profiling, sessions, logs, breadcrumbs or default
 * integrations, and no runtime module patching. Every event passes
 * `scrubErrorEvent`, which keeps an allowlist: exception types, code
 * locations, the static log message an error was logged under, and the same
 * content-free attributes the public log line carries. Exception messages are
 * replaced, because driver, provider and tool error text can carry prompts,
 * tool output, SQL or credentials (the same rule as `operationalErrorDiagnostic`).
 * See docs/application-observability.md "Error reporting".
 */

export type ErrorReportingSettings = {
  sentryDsn?: string | undefined;
  sentryEnvironment?: string | undefined;
  environment: string;
  deploymentRevision?: string | undefined;
  serverVersion?: string | undefined;
};

type SentryEventLike = Record<string, unknown>;

type SentryClientLike = {
  on: (
    hook: "afterSendEvent",
    callback: (event: SentryEventLike, response: unknown) => void,
  ) => () => void;
};

/** The part of `@sentry/bun` this module uses (a test seam, and no type dependency). */
export type SentrySdk = {
  init: (options: Record<string, unknown>) => SentryClientLike | undefined;
  captureException: (exception: unknown, captureContext?: Record<string, unknown>) => string;
  flush: (timeoutMs?: number) => Promise<boolean>;
  close: (timeoutMs?: number) => Promise<boolean>;
  dedupeIntegration: () => unknown;
  linkedErrorsIntegration: () => unknown;
  onUncaughtExceptionIntegration: () => unknown;
  onUnhandledRejectionIntegration: (options: { mode: "none" | "strict" }) => unknown;
};

export type ErrorReportingOptions = {
  /** Tags every event; for example `api`, `worker-turn`, `web`. */
  component: string;
  /**
   * Unhandled rejections the process deliberately survives and already
   * accounts for (the API's recovered database connection loss, the worker's
   * duplicate MCP lifecycle rejection). They are not reported.
   */
  ignoreUnhandledRejection?: (reason: unknown) => boolean;
  loadSdk?: () => Promise<SentrySdk>;
};

export type ErrorReportingTestEventResult = {
  accepted: boolean;
  eventId: string;
  /** The collector's HTTP status; absent when no response arrived. */
  statusCode?: number;
};

export type ErrorReporting = {
  release: string;
  environment: string;
  flush: (timeoutMs?: number) => Promise<boolean>;
  /** Sends one test event and reports whether the collector accepted it. */
  sendTestEvent: (timeoutMs?: number) => Promise<ErrorReportingTestEventResult>;
  close: (timeoutMs?: number) => Promise<void>;
};

export const ERROR_REPORTING_TEST_EVENT_MESSAGE = "Opengeni error reporting test event";

const MAX_TEXT_LENGTH = 512;
const MAX_TAG_LENGTH = 200;
const MAX_NAME_LENGTH = 128;
const MAX_RELEASE_LENGTH = 200;

async function loadSentrySdk(): Promise<SentrySdk> {
  // A literal specifier, so runtime bundles carry the SDK as a lazily loaded
  // chunk that is evaluated only when a DSN is configured.
  return (await import("@sentry/bun")) as unknown as SentrySdk;
}

/** `opengeni@<server version>+<deployment revision>`, or `opengeni@<revision>` on source builds. */
export function errorReportingRelease(
  settings: Pick<ErrorReportingSettings, "serverVersion" | "deploymentRevision">,
): string {
  const version = settings.serverVersion?.trim();
  const revision = settings.deploymentRevision?.trim() || "dev";
  const release = version ? `opengeni@${version}+${revision}` : `opengeni@${revision}`;
  // Sentry rejects release names with whitespace or slashes.
  return release.replace(/[\s/\\]+/g, "-").slice(0, MAX_RELEASE_LENGTH);
}

/**
 * Starts error reporting for this process when a DSN is configured; returns
 * null, without loading the SDK, when it is not. Call once at startup, after
 * the process installs its own fatal or unhandled-rejection boundary.
 */
export async function startErrorReporting(
  settings: ErrorReportingSettings,
  options: ErrorReportingOptions,
): Promise<ErrorReporting | null> {
  const dsn = settings.sentryDsn?.trim();
  if (!dsn) return null;
  const sdk = await (options.loadSdk ?? loadSentrySdk)();
  const release = errorReportingRelease(settings);
  const environment = settings.sentryEnvironment?.trim() || settings.environment;
  const ignoreUnhandledRejection = options.ignoreUnhandledRejection;
  // A process that already handles unhandled rejections keeps its own policy
  // (the API exits, the worker stays up); the SDK only reports them. Without
  // one, Bun's default is to exit, so the SDK reports and then exits.
  const rejectionMode = process.listenerCount("unhandledRejection") > 0 ? "none" : "strict";
  const client = sdk.init({
    dsn,
    release,
    environment,
    defaultIntegrations: false,
    // Uncaught exceptions keep Bun's behavior: the SDK exits after reporting
    // only when no other handler is registered.
    integrations: [
      sdk.dedupeIntegration(),
      sdk.linkedErrorsIntegration(),
      sdk.onUncaughtExceptionIntegration(),
      sdk.onUnhandledRejectionIntegration({ mode: rejectionMode }),
    ],
    sendDefaultPii: false,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    includeLocalVariables: false,
    sendClientReports: false,
    enableLogs: false,
    enableOpenTelemetrySetup: false,
    enableRuntimeChannelInjection: false,
    spotlight: false,
    initialScope: { tags: { component: truncate(options.component, MAX_TAG_LENGTH) } },
    // No tracing: no sample rate is set, and with the static lifecycle the SDK
    // adds no span-streaming integration and every transaction is dropped
    // here, even if SENTRY_TRACES_SAMPLE_RATE is present in the environment.
    traceLifecycle: "static",
    beforeSendTransaction: () => null,
    beforeSend: (event: SentryEventLike, hint: { originalException?: unknown } | undefined) => {
      if (ignoreUnhandledRejection && isUnhandledRejectionEvent(event)) {
        try {
          if (ignoreUnhandledRejection(hint?.originalException)) return null;
        } catch {
          // A failing classifier reports the rejection.
        }
      }
      return scrubErrorEvent(event);
    },
  });
  const dispose = installErrorReporter({
    report: (report) => {
      sdk.captureException(report.error, captureContext(report));
    },
    flush: async (timeoutMs) => {
      // A fatal boundary flushes from its own listener before the SDK's
      // listener for the same event has captured. The SDK's flush currently
      // waits for in-flight captures too; yielding once first keeps that
      // ordering independent of SDK internals.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return await sdk.flush(timeoutMs);
    },
  });
  return {
    release,
    environment,
    flush: async (timeoutMs = 2_000) => await sdk.flush(timeoutMs),
    sendTestEvent: async (timeoutMs = 10_000) => {
      const error = new Error(ERROR_REPORTING_TEST_EVENT_MESSAGE);
      error.name = "OpengeniErrorReportingTestEvent";
      return await new Promise<ErrorReportingTestEventResult>((resolve) => {
        let eventId = "";
        let settled = false;
        const settle = (result: ErrorReportingTestEventResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsubscribe?.();
          resolve(result);
        };
        const timer = setTimeout(() => settle({ accepted: false, eventId }), timeoutMs);
        const unsubscribe = client?.on("afterSendEvent", (event, response) => {
          if (event.event_id !== eventId) return;
          const statusCode = responseStatusCode(response);
          settle({
            accepted: statusCode !== undefined && statusCode >= 200 && statusCode < 300,
            eventId,
            ...(statusCode !== undefined ? { statusCode } : {}),
          });
        });
        eventId = sdk.captureException(
          error,
          captureContext({
            error,
            message: ERROR_REPORTING_TEST_EVENT_MESSAGE,
            attributes: { testEvent: true },
          }),
        );
      });
    },
    close: async (timeoutMs = 2_000) => {
      dispose();
      await sdk.close(timeoutMs);
    },
  };
}

function captureContext(report: ErrorReport): Record<string, unknown> {
  return {
    level: report.level ?? "error",
    ...(report.component ? { tags: { component: report.component } } : {}),
    contexts: { opengeni: { ...report.attributes, logMessage: report.message } },
  };
}

function responseStatusCode(response: unknown): number | undefined {
  if (!isRecord(response)) return undefined;
  const statusCode = response.statusCode;
  return typeof statusCode === "number" && Number.isInteger(statusCode) ? statusCode : undefined;
}

function isUnhandledRejectionEvent(event: SentryEventLike): boolean {
  return exceptionValues(event).some(
    (value) =>
      isRecord(value.mechanism) && value.mechanism.type === "auto.node.onunhandledrejection",
  );
}

const KEPT_EVENT_FIELDS = [
  "event_id",
  "timestamp",
  "start_timestamp",
  "platform",
  "level",
  "logger",
  "release",
  "dist",
  "environment",
  "server_name",
  "sdk",
] as const;

const KEPT_FRAME_STRING_FIELDS = ["filename", "abs_path", "function", "module"] as const;
const KEPT_FRAME_NUMBER_FIELDS = ["lineno", "colno"] as const;

/**
 * The `beforeSend` allowlist. Drops request data, user fields, breadcrumbs,
 * extra data, every context except the Opengeni attributes and runtime, and
 * all exception message text; truncates what remains. Returns null (drops the
 * event) if the event cannot be read.
 */
export function scrubErrorEvent(event: SentryEventLike): SentryEventLike | null {
  try {
    const scrubbed: SentryEventLike = {};
    for (const field of KEPT_EVENT_FIELDS) {
      if (event[field] !== undefined) scrubbed[field] = event[field];
    }
    const contexts = isRecord(event.contexts) ? event.contexts : {};
    const opengeni = isRecord(contexts.opengeni) ? primitiveRecord(contexts.opengeni) : undefined;
    const logMessage = typeof opengeni?.logMessage === "string" ? opengeni.logMessage : undefined;
    const keptContexts: SentryEventLike = {};
    if (opengeni) keptContexts.opengeni = opengeni;
    if (isRecord(contexts.runtime)) {
      const runtime = primitiveRecord(contexts.runtime, ["name", "version"]);
      if (Object.keys(runtime).length > 0) keptContexts.runtime = runtime;
    }
    if (Object.keys(keptContexts).length > 0) scrubbed.contexts = keptContexts;
    if (isRecord(event.tags)) {
      const tags = primitiveRecord(event.tags, undefined, MAX_TAG_LENGTH);
      if (Object.keys(tags).length > 0) scrubbed.tags = tags;
    }
    if (typeof event.message === "string") {
      // Only Opengeni's own code produces message events, with static text.
      scrubbed.message = truncate(event.message, MAX_TEXT_LENGTH);
    }
    const values = exceptionValues(event);
    if (values.length > 0) {
      // Linked errors put the root cause first and the logged error last.
      scrubbed.exception = {
        values: values.map((value, index) =>
          scrubExceptionValue(value, index === values.length - 1 ? logMessage : undefined),
        ),
      };
    }
    return scrubbed;
  } catch {
    return null;
  }
}

function scrubExceptionValue(
  value: SentryEventLike,
  logMessage: string | undefined,
): SentryEventLike {
  const scrubbed: SentryEventLike = {};
  if (typeof value.type === "string") scrubbed.type = truncate(value.type, MAX_NAME_LENGTH);
  if (logMessage !== undefined) {
    scrubbed.value = logMessage;
  } else if (typeof value.value === "string" && value.value.length > 0) {
    // The same digest public logs carry as failureFingerprint, shortened.
    const digest = createHash("sha256").update(value.value).digest("hex").slice(0, 16);
    scrubbed.value = `[redacted sha256:${digest}]`;
  }
  if (isRecord(value.mechanism)) {
    const mechanism: SentryEventLike = {};
    if (typeof value.mechanism.type === "string") {
      mechanism.type = truncate(value.mechanism.type, MAX_NAME_LENGTH);
    }
    if (typeof value.mechanism.handled === "boolean") mechanism.handled = value.mechanism.handled;
    for (const key of ["exception_id", "parent_id"] as const) {
      if (typeof value.mechanism[key] === "number") mechanism[key] = value.mechanism[key];
    }
    if (typeof value.mechanism.source === "string") {
      mechanism.source = truncate(value.mechanism.source, MAX_NAME_LENGTH);
    }
    if (value.mechanism.is_exception_group === true) mechanism.is_exception_group = true;
    scrubbed.mechanism = mechanism;
  }
  if (isRecord(value.stacktrace) && Array.isArray(value.stacktrace.frames)) {
    scrubbed.stacktrace = {
      frames: value.stacktrace.frames.filter(isRecord).map((frame) => {
        const kept: SentryEventLike = {};
        for (const key of KEPT_FRAME_STRING_FIELDS) {
          if (typeof frame[key] === "string") kept[key] = truncate(frame[key], MAX_TEXT_LENGTH);
        }
        for (const key of KEPT_FRAME_NUMBER_FIELDS) {
          if (typeof frame[key] === "number") kept[key] = frame[key];
        }
        if (typeof frame.in_app === "boolean") kept.in_app = frame.in_app;
        return kept;
      }),
    };
  }
  return scrubbed;
}

function exceptionValues(event: SentryEventLike): SentryEventLike[] {
  const exception = event.exception;
  if (!isRecord(exception) || !Array.isArray(exception.values)) return [];
  return exception.values.filter(isRecord);
}

function primitiveRecord(
  record: Record<string, unknown>,
  keys?: readonly string[],
  maxLength = MAX_TEXT_LENGTH,
): Record<string, string | number | boolean> {
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(record)) {
    if (keys && !keys.includes(key)) continue;
    const name = truncate(key, MAX_NAME_LENGTH);
    if (typeof value === "string") kept[name] = truncate(value, maxLength);
    else if (typeof value === "boolean") kept[name] = value;
    else if (typeof value === "number" && Number.isFinite(value)) kept[name] = value;
  }
  return kept;
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
