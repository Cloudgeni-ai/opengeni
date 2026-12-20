import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { createObservability, errorReporterInstalled, installErrorReporter } from "../src";
import type { ErrorReport } from "../src/error-reporter";
import {
  errorReportingRelease,
  scrubErrorEvent,
  startErrorReporting,
  type SentrySdk,
} from "../src/sentry";
import { FIXTURE_SECRET } from "./fixtures/error-reporting-secret";

const fixture = resolve(import.meta.dir, "fixtures/error-reporting-process.ts");

function observability(component = "api") {
  return createObservability(
    { serviceName: "test", environment: "test", observabilityStructuredLogs: true },
    { component },
  );
}

function quietErrors<T>(run: () => T): T {
  const original = { error: console.error, warn: console.warn, log: console.log };
  console.error = () => {};
  console.warn = () => {};
  console.log = () => {};
  try {
    return run();
  } finally {
    Object.assign(console, original);
  }
}

type FakeSdk = SentrySdk & { initOptions: Record<string, unknown>[]; captured: unknown[][] };

function fakeSdk(): FakeSdk {
  const sdk: FakeSdk = {
    initOptions: [],
    captured: [],
    init: (options) => {
      sdk.initOptions.push(options);
      return { on: () => () => {} };
    },
    captureException: (...args) => {
      sdk.captured.push(args);
      return "event";
    },
    flush: async () => true,
    close: async () => true,
    dedupeIntegration: () => "dedupe",
    linkedErrorsIntegration: () => "linked-errors",
    onUncaughtExceptionIntegration: () => "uncaught",
    onUnhandledRejectionIntegration: (options) => `rejection:${options.mode}`,
  };
  return sdk;
}

let disposers: Array<() => unknown> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

describe("without a DSN", () => {
  test("nothing loads, initializes, installs or sends", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    let loads = 0;
    try {
      for (const sentryDsn of [undefined, "", "   "]) {
        const reporting = await startErrorReporting(
          { sentryDsn, environment: "test" },
          {
            component: "api",
            loadSdk: async () => {
              loads += 1;
              return fakeSdk();
            },
          },
        );
        expect(reporting).toBeNull();
      }
      // The default loader is never reached either.
      expect(await startErrorReporting({ environment: "test" }, { component: "api" })).toBeNull();
      expect(loads).toBe(0);
      expect(errorReporterInstalled()).toBe(false);
      quietErrors(() => observability().error("Failed", { error: new Error("boom") }));
      await observability().flush(50);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a process without a DSN sends nothing and reports that it did not start", async () => {
    const received: string[] = [];
    const collector = Bun.serve({
      port: 0,
      fetch: async (request) => {
        received.push(await request.text());
        return new Response("{}");
      },
    });
    try {
      const child = Bun.spawn(["bun", fixture, "no-dsn"], {
        env: {
          ...process.env,
          OPENGENI_TEST_SENTRY_DSN: `http://public@127.0.0.1:${collector.port}/42`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({ started: false });
      expect(received).toEqual([]);
    } finally {
      collector.stop(true);
    }
  });
});

describe("with a DSN", () => {
  test("initializes errors-only: no tracing, PII, breadcrumbs, default integrations or patching", async () => {
    const sdk = fakeSdk();
    const reporting = await startErrorReporting(
      {
        sentryDsn: "https://public@errors.example.com/42",
        sentryEnvironment: "staging",
        environment: "production",
        deploymentRevision: "abc123",
        serverVersion: "6.57.0",
      },
      { component: "api", loadSdk: async () => sdk },
    );
    disposers.push(() => reporting?.close());
    expect(reporting).toMatchObject({ release: "opengeni@6.57.0+abc123", environment: "staging" });
    const options = sdk.initOptions[0]!;
    expect(options).toMatchObject({
      dsn: "https://public@errors.example.com/42",
      release: "opengeni@6.57.0+abc123",
      environment: "staging",
      defaultIntegrations: false,
      sendDefaultPii: false,
      maxBreadcrumbs: 0,
      includeLocalVariables: false,
      sendClientReports: false,
      enableLogs: false,
      enableOpenTelemetrySetup: false,
      enableRuntimeChannelInjection: false,
      spotlight: false,
      traceLifecycle: "static",
    });
    for (const key of ["tracesSampleRate", "tracesSampler", "profilesSampleRate", "sampleRate"]) {
      expect(options).not.toHaveProperty(key);
    }
    expect((options.beforeBreadcrumb as () => unknown)()).toBeNull();
    expect((options.beforeSendTransaction as () => unknown)()).toBeNull();
    expect(errorReporterInstalled()).toBe(true);
  });

  test("keeps a process's own unhandled-rejection policy, and Bun's exit without one", async () => {
    const modes: unknown[] = [];
    const noop = () => {};
    const existing = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    try {
      for (const withBoundary of [false, true]) {
        if (withBoundary) process.on("unhandledRejection", noop);
        const sdk = fakeSdk();
        const reporting = await startErrorReporting(
          { sentryDsn: "https://public@errors.example.com/42", environment: "test" },
          { component: "api", loadSdk: async () => sdk },
        );
        await reporting?.close();
        modes.push((sdk.initOptions[0]!.integrations as unknown[]).at(-1));
      }
    } finally {
      process.off("unhandledRejection", noop);
      for (const listener of existing) process.on("unhandledRejection", listener);
    }
    expect(modes).toEqual(["rejection:strict", "rejection:none"]);
  });

  test("drops the unhandled rejections the process survives", async () => {
    const sdk = fakeSdk();
    const reporting = await startErrorReporting(
      { sentryDsn: "https://public@errors.example.com/42", environment: "test" },
      {
        component: "api",
        loadSdk: async () => sdk,
        ignoreUnhandledRejection: (reason) => reason === "survived",
      },
    );
    disposers.push(() => reporting?.close());
    const beforeSend = sdk.initOptions[0]!.beforeSend as (
      event: Record<string, unknown>,
      hint: { originalException?: unknown },
    ) => unknown;
    const event = {
      exception: {
        values: [{ type: "Error", mechanism: { type: "auto.node.onunhandledrejection" } }],
      },
    };
    expect(beforeSend(event, { originalException: "survived" })).toBeNull();
    expect(beforeSend(event, { originalException: "fatal" })).not.toBeNull();
    // Only unhandled rejections consult the classifier.
    const logged = { exception: { values: [{ type: "Error", mechanism: { type: "generic" } }] } };
    expect(beforeSend(logged, { originalException: "survived" })).not.toBeNull();
  });

  test("source builds without a server version still get a valid release", () => {
    expect(errorReportingRelease({ deploymentRevision: "abc123" })).toBe("opengeni@abc123");
    expect(errorReportingRelease({})).toBe("opengeni@dev");
    expect(errorReportingRelease({ serverVersion: "1.0.0", deploymentRevision: "a/b c" })).toBe(
      "opengeni@1.0.0+a-b-c",
    );
  });
});

describe("the central error log hook", () => {
  test("forwards a logged Error exactly once, with only the public log attributes", () => {
    const reports: ErrorReport[] = [];
    disposers.push(
      installErrorReporter({
        report: (report) => reports.push(report),
        flush: async () => true,
      }),
    );
    const obs = observability("worker-turn");
    const error = new Error(`provider said ${FIXTURE_SECRET}`);
    quietErrors(() => {
      obs.error("Model call failed", {
        error,
        prompt: FIXTURE_SECRET,
        toolOutput: FIXTURE_SECRET,
        errorCode: "model_call_failed",
      });
      obs.error("Failed without an error object", { surface: "worker_shutdown" });
      obs.warn("A warning", { surface: "x" });
      obs.info("Info", { surface: "x" });
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.error).toBe(error);
    expect(reports[0]!.message).toBe("Model call failed");
    expect(reports[0]!.component).toBe("worker-turn");
    expect(reports[0]!.attributes).toMatchObject({ failureKind: "Error" });
    expect(reports[0]!.attributes?.failureFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(reports[0]!.attributes)).not.toContain(FIXTURE_SECRET);
  });

  test("a failing reporter never breaks logging", () => {
    disposers.push(
      installErrorReporter({
        report: () => {
          throw new Error("reporter down");
        },
        flush: async () => {
          throw new Error("reporter down");
        },
      }),
    );
    expect(() =>
      quietErrors(() => observability().error("Failed", { error: new Error("x") })),
    ).not.toThrow();
  });

  test("flushing observability drains the reporter", async () => {
    let flushes = 0;
    disposers.push(
      installErrorReporter({
        report: () => {},
        flush: async () => {
          flushes += 1;
          return true;
        },
      }),
    );
    await observability().flush(100);
    expect(flushes).toBe(1);
  });
});

describe("scrubbing", () => {
  const longText = "x".repeat(5_000);
  const event = {
    event_id: "0123456789abcdef0123456789abcdef",
    timestamp: 1_700_000_000,
    platform: "javascript",
    level: "error",
    release: "opengeni@1.0.0+abc",
    environment: "production",
    server_name: "api-0",
    sdk: { name: "sentry.javascript.bun", version: "11.28.0" },
    request: {
      url: `https://app.example.com/v1/sessions?token=${FIXTURE_SECRET}`,
      method: "POST",
      headers: { authorization: `Bearer ${FIXTURE_SECRET}`, cookie: `session=${FIXTURE_SECRET}` },
      cookies: { session: FIXTURE_SECRET },
      query_string: `token=${FIXTURE_SECRET}`,
      data: { prompt: FIXTURE_SECRET },
    },
    user: { id: "user-1", email: "person@example.com", ip_address: "203.0.113.9" },
    breadcrumbs: [{ category: "console", message: FIXTURE_SECRET }],
    extra: { toolOutput: FIXTURE_SECRET },
    modules: { secretish: FIXTURE_SECRET },
    contexts: {
      opengeni: { logMessage: "Model call failed", failureKind: "Error", nested: { a: 1 } },
      runtime: { name: "bun", version: "1.4.4", raw_description: FIXTURE_SECRET },
      os: { name: "Linux", kernel_version: FIXTURE_SECRET },
      trace: { trace_id: "a".repeat(32), data: { prompt: FIXTURE_SECRET } },
    },
    tags: { component: "api", long: longText },
    message: longText,
    exception: {
      values: [
        {
          type: "DatabaseError",
          value: `select * from secrets where key = '${FIXTURE_SECRET}'`,
          mechanism: {
            type: "chained",
            handled: true,
            exception_id: 1,
            parent_id: 0,
            data: { s: FIXTURE_SECRET },
          },
          stacktrace: {
            frames: [
              {
                filename: "/app/apps/api/dist/process/index.js",
                function: "query",
                lineno: 10,
                colno: 4,
                in_app: true,
                context_line: FIXTURE_SECRET,
                pre_context: [FIXTURE_SECRET],
                post_context: [FIXTURE_SECRET],
                vars: { prompt: FIXTURE_SECRET },
              },
            ],
          },
        },
        {
          type: "Error",
          value: `wrapped: ${FIXTURE_SECRET}`,
          mechanism: { type: "generic", handled: true },
        },
      ],
    },
  };

  test("drops request data, user fields, breadcrumbs, extra and other contexts; replaces messages", () => {
    const scrubbed = scrubErrorEvent(event)!;
    expect(JSON.stringify(scrubbed)).not.toContain(FIXTURE_SECRET);
    for (const key of ["request", "user", "breadcrumbs", "extra", "modules"]) {
      expect(scrubbed).not.toHaveProperty(key);
    }
    expect(scrubbed).toMatchObject({
      event_id: event.event_id,
      release: event.release,
      environment: "production",
      server_name: "api-0",
      contexts: {
        opengeni: { logMessage: "Model call failed", failureKind: "Error" },
        runtime: { name: "bun", version: "1.4.4" },
      },
    });
    expect(Object.keys(scrubbed.contexts as object).sort()).toEqual(["opengeni", "runtime"]);
    const values = (scrubbed.exception as { values: Record<string, unknown>[] }).values;
    // The logged (last) error carries the static log message; causes a digest.
    expect(values[1]).toEqual({
      type: "Error",
      value: "Model call failed",
      mechanism: { type: "generic", handled: true },
    });
    expect(values[0]!.value).toMatch(/^\[redacted sha256:[a-f0-9]{16}\]$/);
    expect(values[0]!.mechanism).toEqual({
      type: "chained",
      handled: true,
      exception_id: 1,
      parent_id: 0,
    });
    expect(values[0]!.stacktrace).toEqual({
      frames: [
        {
          filename: "/app/apps/api/dist/process/index.js",
          function: "query",
          lineno: 10,
          colno: 4,
          in_app: true,
        },
      ],
    });
  });

  test("truncates long messages and tags", () => {
    const scrubbed = scrubErrorEvent(event)!;
    expect((scrubbed.message as string).length).toBe(512);
    expect((scrubbed.tags as Record<string, string>).long!.length).toBe(200);
    expect((scrubbed.tags as Record<string, string>).component).toBe("api");
    const long = scrubErrorEvent({ contexts: { opengeni: { logMessage: longText } } })!;
    expect(
      ((long.contexts as Record<string, Record<string, string>>).opengeni!.logMessage ?? "").length,
    ).toBe(512);
  });

  test("an unhandled error without a log message keeps only a digest of its text", () => {
    const scrubbed = scrubErrorEvent({
      exception: { values: [{ type: "TypeError", value: FIXTURE_SECRET }] },
    })!;
    expect(scrubbed.exception).toEqual({
      values: [
        { type: "TypeError", value: expect.stringMatching(/^\[redacted sha256:[a-f0-9]{16}\]$/) },
      ],
    });
  });
});

describe("the real SDK in a process", () => {
  type Envelope = { raw: string; event: Record<string, unknown> };

  async function runFixture(scenario: string, status = 200) {
    const envelopes: Envelope[] = [];
    const collector = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const raw = await request.text();
        const [, itemHeader, payload] = raw.split("\n");
        if (itemHeader && JSON.parse(itemHeader).type === "event") {
          envelopes.push({ raw, event: JSON.parse(payload!) });
        }
        return new Response("{}", { status });
      },
    });
    try {
      const child = Bun.spawn(["bun", fixture, scenario], {
        env: {
          ...process.env,
          OPENGENI_TEST_SENTRY_DSN: `http://public@127.0.0.1:${collector.port}/42`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timeout = setTimeout(() => child.kill(), 20_000);
      const code = await child.exited;
      clearTimeout(timeout);
      return { code, envelopes };
    } finally {
      collector.stop(true);
    }
  }

  function expectClean(envelope: Envelope) {
    expect(envelope.raw).not.toContain(FIXTURE_SECRET);
    for (const key of ["request", "user", "breadcrumbs", "extra"]) {
      expect(envelope.event).not.toHaveProperty(key);
    }
    expect(envelope.event).toMatchObject({ release: "opengeni@1.2.3+abc123", environment: "test" });
  }

  test("a logged Error arrives once, as its static log message, with no secret text", async () => {
    const { code, envelopes } = await runFixture("logged");
    expect(code).toBe(0);
    expect(envelopes).toHaveLength(1);
    expectClean(envelopes[0]!);
    const event = envelopes[0]!.event;
    const values = (event.exception as { values: Record<string, unknown>[] }).values;
    expect(values.at(-1)!.value).toBe("Fixture operation failed");
    expect(values).toHaveLength(2);
    expect(values[0]!.value).toMatch(/^\[redacted sha256:[a-f0-9]{16}\]$/);
    expect(event.tags).toMatchObject({ component: "fixture-logger" });
    expect(event.contexts).toMatchObject({ opengeni: { logMessage: "Fixture operation failed" } });
  });

  test("an uncaught exception is reported and the process still exits 1", async () => {
    const { code, envelopes } = await runFixture("uncaught");
    expect(code).toBe(1);
    expect(envelopes).toHaveLength(1);
    expectClean(envelopes[0]!);
    expect(envelopes[0]!.event).toMatchObject({ level: "fatal", tags: { component: "fixture" } });
  });

  test("a rejection reaches the collector before a fatal boundary's flush-and-exit", async () => {
    const { code, envelopes } = await runFixture("boundary-rejection");
    expect(code).toBe(3);
    expect(envelopes).toHaveLength(1);
    expectClean(envelopes[0]!);
  });

  test("a rejection the process survives is not reported", async () => {
    const { code, envelopes } = await runFixture("recovered-rejection");
    expect(code).toBe(0);
    expect(envelopes).toEqual([]);
  });
});
