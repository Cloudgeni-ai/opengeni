import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API_SOURCE_FILES } from "../src/api-source-files";
import { DATABASE_SOURCE_FILES } from "../src/database-source-files";
import { WORKER_SOURCE_FILES } from "../src/worker-source-files";
import {
  DIAGNOSTIC_SOURCE_FILES,
  failureDiagnostic,
  fatalErrorLogCause,
} from "../src/failure-diagnostic";
import { createObservability } from "../src";
import { RUNTIME_SOURCE_FILES } from "../src/runtime-source-files";

const sentinel = "SECRET_CANARY_481FA";
test("a fatal database error names its SQLSTATE, wrapped or not, and never its text", () => {
  const driver = Object.assign(new Error(sentinel), { name: "PostgresError", code: "42704" });
  const wrapped = Object.assign(new Error(sentinel, { cause: driver }), {
    name: "DrizzleQueryError",
  });
  const logged = (error: unknown) => fatalErrorLogCause(error, new Map());
  expect(logged(driver)).toMatchObject({ kind: "PostgresError", code: "42704" });
  expect(logged(wrapped)).toMatchObject({ kind: "DrizzleQueryError", code: "42704" });
  for (const error of [
    Object.assign(new Error(sentinel), { code: "42704" }),
    Object.assign(new Error(sentinel), { name: "PostgresError", code: sentinel }),
  ]) {
    expect(logged(error).code).toBe("unknown");
    expect(JSON.stringify(logged(error))).not.toContain(sentinel);
  }
});
test("only the exact reviewed permission rejection receives a machine-owner reason", () => {
  const known = {
    name: "PostgresError",
    code: "42501",
    message: "only the personal machine owner may attach it",
    where: "PL/pgSQL function admit_session_attempt_personal_machine() line 62 at RAISE",
  };
  const inspect = (error: unknown) =>
    failureDiagnostic({ code: "db_failure", stage: "session_attempts.claim", error });
  expect(inspect(known).rejectionReason).toBe("personal_machine_owner_required");
  for (const changed of [
    { code: "XX000" },
    { message: sentinel },
    { where: sentinel },
    { name: "Error" },
  ]) {
    const diagnostic = inspect({ ...known, ...changed });
    expect(diagnostic.rejectionReason).toBeUndefined();
    expect(JSON.stringify(diagnostic)).not.toContain(sentinel);
  }
});
test("caller-supplied correlation IDs and generations are validated, with driver SQLSTATE recovered", () => {
  const error = Object.assign(new Error(sentinel), { name: "PostgresError", code: "40P01" });
  const id = "00000000-0000-4000-8000-000000000009";
  const record = failureDiagnostic({
    code: "mcp_orchestration_failed",
    stage: "mcp.session_create",
    diagnosticId: id,
    executionGeneration: 7,
    error: new Error(sentinel, { cause: error }),
  });
  expect(record).toMatchObject({ diagnosticId: id, executionGeneration: 7, sqlState: "40P01" });
  expect(record.attempts).toBeUndefined();
  for (const executionGeneration of [0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    const invalid = failureDiagnostic({
      code: "mcp_orchestration_failed",
      stage: "mcp.session_create",
      diagnosticId: sentinel,
      executionGeneration,
      error: { name: "Error", code: "42501" },
    });
    expect(invalid.diagnosticId).not.toBe(sentinel);
    expect(invalid.executionGeneration).toBeUndefined();
    expect(invalid.sqlState).toBeUndefined();
    expect(JSON.stringify(invalid)).not.toContain(sentinel);
  }
});
test("protected diagnostic retains cause location and typed facts, never arbitrary error text", () => {
  const cause = Object.assign(new Error(sentinel), {
    name: "PostgresError",
    params: [sentinel],
    query: sentinel,
  });
  cause.stack = `PostgresError: ${sentinel}\n    at ${sentinel} (/app/${sentinel}.ts:125:4)`;
  const outer = new Error(sentinel, { cause });
  const record = failureDiagnostic(
    {
      code: "db_failure",
      stage: "failure_settlement",
      retryDecision: "exhausted",
      error: outer,
      sqlState: "23514",
      constraint: "session_events_payload_bytes_check",
      attemptId: "00000000-0000-4000-8000-000000000001",
      attempts: 3,
    },
    "a".repeat(40),
  );
  expect(record.causes).toHaveLength(2);
  expect(record.causes[1]).toMatchObject({
    kind: "PostgresError",
    frames: [{ line: 125, column: 4 }],
  });
  expect(record).toMatchObject({
    sqlState: "23514",
    constraint: "session_events_payload_bytes_check",
    attempts: 3,
    deploymentRevision: "a".repeat(40),
  });
  expect(JSON.stringify(record)).not.toContain(sentinel);
  expect(outer.message).toBe(sentinel);
  expect(cause.stack).toContain(sentinel);
});

test("hostile exception descriptors and cyclic chains are bounded and do not escape", () => {
  const hostile = new Proxy(
    {},
    {
      getOwnPropertyDescriptor: () => {
        throw new Error(sentinel);
      },
    },
  );
  expect(() =>
    failureDiagnostic({ code: "api_uncaught_exception", stage: "running", error: hostile }),
  ).not.toThrow();
  const cyclic = new Error(sentinel);
  Object.defineProperty(cyclic, "cause", { value: cyclic });
  expect(
    failureDiagnostic({ code: "api_uncaught_exception", stage: "running", error: cyclic }).causes,
  ).toHaveLength(1);
  expect(
    JSON.stringify(
      failureDiagnostic({
        code: "db_failure",
        stage: "preclaim",
        error: hostile,
        constraint: sentinel,
        sessionId: sentinel,
      }),
    ),
  ).not.toContain(sentinel);
});

test("reviewed source locations and PostgreSQL function lines remain actionable without text leakage", () => {
  const source = Object.assign(new Error(sentinel), {
    name: "PostgresError",
    where: `PL/pgSQL function admit_session_attempt_personal_resources(uuid,uuid) line 113 at SQL statement\nSQL statement ${sentinel}\nPL/pgSQL function ${sentinel}() line 99 at RAISE`,
  });
  source.stack = `PostgresError: ${sentinel}\n at ${sentinel} (/app/packages/db/src/sessions/claim.ts:123:4)\n at secret (/app/${sentinel}.ts:222:8)`;
  const record = failureDiagnostic({
    code: "db_failure",
    stage: "session_attempts.claim",
    sqlState: "P0002",
    error: new Error(sentinel, { cause: source }),
  });
  expect(record.postgresContext).toEqual([
    { functionName: "admit_session_attempt_personal_resources", line: 113 },
  ]);
  expect(record.causes[1]!.frames[0]).toMatchObject({
    source: "packages/db/src/sessions/claim.ts",
    line: 123,
    column: 4,
  });
  expect(record.causes[1]!.frames[1]).not.toHaveProperty("source");
  expect(JSON.stringify(record)).not.toContain(sentinel);
});

test("protected sink is separate, opt-in, DB-independent and drainable", async () => {
  const exported: Array<{ url: string; body: unknown; headers: unknown }> = [];
  const settings = {
    serviceName: "test",
    environment: "test",
    observabilityStructuredLogs: true,
    observabilityMetricsEnabled: false,
    observabilityOtlpEndpoint: "http://public",
    observabilityOtlpHeaders: "public=public",
  };
  const options = {
    component: "api",
    exporter: async (url: string, body: unknown, headers: unknown) => {
      exported.push({ url, body, headers });
    },
  };
  const disabled = createObservability(settings, options);
  disabled.recordFailureDiagnostic({
    code: "api_uncaught_exception",
    stage: "running",
    error: new Error(sentinel),
  });
  await disabled.flush();
  expect(exported).toHaveLength(0);
  const obs = createObservability(
    {
      ...settings,
      observabilityDiagnosticsEndpoint: "http://restricted",
      observabilityDiagnosticsHeaders: "private=private",
    },
    options,
  );
  const id = obs.recordFailureDiagnostic({
    code: "api_uncaught_exception",
    stage: "running",
    error: new Error(sentinel),
  });
  obs.startSpan("public").end();
  await obs.flush();
  expect(exported.find((e) => e.url === "http://restricted/v1/logs")!.headers).toEqual({
    private: "private",
  });
  expect(
    JSON.stringify(exported.find((e) => e.url === "http://restricted/v1/logs")!.body),
  ).toContain(id);
  expect(
    JSON.stringify(exported.find((e) => e.url === "http://public/v1/traces")!.body),
  ).not.toContain(id);
  expect(JSON.stringify(exported)).not.toContain(sentinel);
});

test("statement identity is reviewed and never includes SQL values or arbitrary relation names", () => {
  const inspect = (query: string) =>
    failureDiagnostic({
      code: "db_failure",
      stage: "session_attempts.claim",
      error: { query, params: [sentinel] },
    });
  expect(
    inspect(`insert into "session_turn_attempts" values ('${sentinel}')`).databaseStatement,
  ).toEqual({ operation: "insert", relation: "session_turn_attempts" });
  for (const query of [
    `insert into "${sentinel}" values (1)`,
    `select '${sentinel}'`,
    'insert into "session_turn_attempts_private" values (1)',
  ]) {
    expect(inspect(query).databaseStatement).toBeUndefined();
    expect(JSON.stringify(inspect(query))).not.toContain(sentinel);
  }
});

test("the reviewed database sources are exactly the modules of the database domain folders", () => {
  const directory = fileURLToPath(new URL("../../db/src/", import.meta.url));
  const onDisk = readdirSync(directory, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => /^(?!subscription-core\/).+\/(?!index\.ts$)[^/]+\.ts$/.test(name))
    .map((name) => `packages/db/src/${name}`);
  const listed = DATABASE_SOURCE_FILES.filter((file) => file.split("/").length > 4);
  // Add a new module's path to packages/observability/src/database-source-files.ts.
  expect([...listed].sort()).toEqual(onDisk.sort());
});

test("the reviewed source list names every module of the runtime's compaction and connected-machine folders", () => {
  const onDisk = ["compaction", "sandbox/selfhosted"].flatMap((folder) => {
    const path = `packages/runtime/src/${folder}`;
    const root = fileURLToPath(new URL(`../../../${path}/`, import.meta.url));
    return readdirSync(root, { recursive: true })
      .map((name) => `${path}/${String(name).replaceAll("\\", "/")}`)
      .filter((name) => name.endsWith(".ts"));
  });
  // Add a new module's path to packages/observability/src/runtime-source-files.ts.
  expect([...RUNTIME_SOURCE_FILES].sort()).toEqual(onDisk.sort());
});

test("the reviewed API sources include every module of the API's http and mcp folders", () => {
  const directory = fileURLToPath(new URL("../../../apps/api/src/", import.meta.url));
  const onDisk = ["http", "mcp"].flatMap((folder) =>
    readdirSync(`${directory}${folder}`, { recursive: true, encoding: "utf8" })
      .map((name) => name.replaceAll("\\", "/"))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => `apps/api/src/${folder}/${name}`),
  );
  const listed = API_SOURCE_FILES.filter((file) => /^apps\/api\/src\/(?:http|mcp)\//.test(file));
  // Add a new module's path to packages/observability/src/api-source-files.ts.
  expect([...listed].sort()).toEqual(onDisk.sort());
});

test("every reviewed source file exists, so a moved module cannot silently drop out", () => {
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const sources = DIAGNOSTIC_SOURCE_FILES.filter((file) => !file.includes("/dist/"));
  expect(new Set(sources).size).toBe(sources.length);
  expect(sources.filter((file) => !existsSync(`${repo}${file}`))).toEqual([]);
});

test("stack frames in modules split out of the API entry points keep their reviewed source", () => {
  // #9244 moved app.ts and mcp/server.ts code into http/, mcp/ and these modules.
  const splitOutOfApp = [
    "apps/api/src/managed-auth-handler.ts",
    "apps/api/src/routes/client-config.ts",
    "apps/api/src/routes/organization-mcp.ts",
    "apps/api/src/routes/workspace-mcp.ts",
    "apps/api/src/routes/workspace-tool-gateway.ts",
  ];
  const moved = [
    "apps/api/src/http/request-errors.ts",
    "apps/api/src/mcp/goal-tools.ts",
    ...splitOutOfApp,
  ];
  const error = new Error(sentinel);
  error.stack = [
    `Error: ${sentinel}`,
    ...moved.map((file, line) => `    at fn (/srv/opengeni/${file}:${line + 1}:3)`),
  ].join("\n");
  const diagnostic = failureDiagnostic({
    code: "http_request_failed",
    stage: "http.request",
    error,
  });
  expect(diagnostic.causes[0]!.frames.map(({ source }) => source)).toEqual(moved);
  expect(fatalErrorLogCause(error, new Map()).frames).toEqual([
    "apps/api/src/http/request-errors.ts:1:3",
    "apps/api/src/mcp/goal-tools.ts:2:3",
    "apps/api/src/managed-auth-handler.ts:3:3",
  ]);
});

test("the reviewed source list names every module of the worker's turn and sandbox lease folders", () => {
  const onDisk = ["agent-turn", "sandbox-lease"].flatMap((folder) => {
    const path = `apps/worker/src/activities/${folder}`;
    const root = fileURLToPath(new URL(`../../../${path}/`, import.meta.url));
    return readdirSync(root, { recursive: true })
      .map((name) => `${path}/${String(name).replaceAll("\\", "/")}`)
      .filter((name) => name.endsWith(".ts"));
  });
  // Add a new module's path to packages/observability/src/worker-source-files.ts.
  expect([...WORKER_SOURCE_FILES].sort()).toEqual(onDisk.sort());
});
