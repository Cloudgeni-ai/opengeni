// A process that starts real error reporting (the bundled @sentry/bun) against
// the DSN in OPENGENI_TEST_SENTRY_DSN and fails in the way argv[2] names.
import { createObservability } from "../../src";
import { startErrorReporting } from "../../src/sentry";
import { FIXTURE_SECRET } from "./error-reporting-secret";

const scenario = process.argv[2];
const observability = createObservability(
  { serviceName: "fixture", environment: "test", observabilityStructuredLogs: false },
  { component: "fixture-logger" },
);

if (scenario === "boundary-rejection" || scenario === "recovered-rejection") {
  // Like the API fatal boundary: registered first, owns the exit, and flushes
  // from inside its own listener before the SDK's listener has run.
  process.on("unhandledRejection", (reason) => {
    if (scenario === "recovered-rejection") return;
    void observability.flush(5_000).finally(() => process.exit(3));
    void reason;
  });
}

const reporting = await startErrorReporting(
  {
    sentryDsn: scenario === "no-dsn" ? undefined : process.env.OPENGENI_TEST_SENTRY_DSN,
    environment: "test",
    deploymentRevision: "abc123",
    serverVersion: "1.2.3",
  },
  {
    component: "fixture",
    ignoreUnhandledRejection: (reason) => reason instanceof Error && reason.name === "Recovered",
  },
);

switch (scenario) {
  case "no-dsn":
  case "logged": {
    const error = new Error(`provider said: ${FIXTURE_SECRET}`, {
      cause: new Error(`request body ${FIXTURE_SECRET}`),
    });
    observability.error("Fixture operation failed", {
      error,
      prompt: FIXTURE_SECRET,
      workspaceId: FIXTURE_SECRET,
    });
    await observability.flush(5_000);
    console.log(JSON.stringify({ started: reporting !== null }));
    process.exit(0);
    break;
  }
  case "uncaught":
    setTimeout(() => {
      throw new Error(`uncaught ${FIXTURE_SECRET}`);
    }, 0);
    break;
  case "boundary-rejection":
    void Promise.reject(new Error(`rejected ${FIXTURE_SECRET}`));
    break;
  case "recovered-rejection": {
    const recovered = new Error(`recovered ${FIXTURE_SECRET}`);
    recovered.name = "Recovered";
    void Promise.reject(recovered);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await observability.flush(5_000);
    process.exit(0);
    break;
  }
  default:
    throw new Error(`unknown scenario ${scenario}`);
}
