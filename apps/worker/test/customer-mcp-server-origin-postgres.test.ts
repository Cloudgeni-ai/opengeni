import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  encryptEnvironmentValue,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createObservability, type Observability } from "@opengeni/observability";
import { createProductionAgentRuntime, prepareAgentTools } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";
import { runtimeMetricsHooksForObservability } from "../src/observability-metrics/runtime-hooks";
import { testTool } from "../../../deploy/helm/opengeni/test/queue-demand-tooling";

// End to end (production worker, real PostgreSQL, the chart's own alert
// rules): a required tool server a customer attached to their session going
// down fails that turn as the customer's (failure_origin
// customer_tool_server, MCP origin customer). It warns, never pages, and stays
// out of our turn failure ratio. The same failure of a server the deployment
// runs still pages and counts as ours.

const CUSTOMER_URL = "https://1.1.1.1/kontali/mcp";
const HEADER_KEY = new Uint8Array(32).fill(7);
const DEPLOYMENT_URL = "https://1.0.0.1/ops/mcp";

describe("customer tool server failures (production worker, PostgreSQL, alert rules)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("customer-mcp-server-origin");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function failedTurn(
    observability: Observability,
    server: "customer" | "deployment",
    // The HTTP status the server answers with; undefined means it is down.
    httpStatus?: number,
    customerUrl = CUSTOMER_URL,
    // What the server answers with; headers are sent on every request to it.
    answer: { body?: string; headers?: Record<string, string> } = {},
  ) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "customer-mcp-server-origin",
      accountExternalId: suffix,
      accountName: "Customer MCP origin",
      workspaceExternalSource: "customer-mcp-server-origin",
      workspaceExternalId: suffix,
      workspaceName: "Customer MCP origin",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const serverId = server === "customer" ? "kontali" : "ops";
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "Say hello.",
      resources: [],
      // Required (not optional): the turn cannot start without it.
      tools: [{ kind: "mcp", id: serverId }],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      // The customer's server arrives the way an embedding product sends it:
      // the session's own API `mcpServers`.
      ...(server === "customer"
        ? {
            mcpServers: [
              {
                id: serverId,
                url: customerUrl,
                headersEncrypted: Object.fromEntries(
                  Object.entries(answer.headers ?? {}).map(([name, value]) => [
                    name,
                    encryptEnvironmentValue(HEADER_KEY, value),
                  ]),
                ),
              },
            ],
          }
        : {}),
    });
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      clientEventId: `initial:${suffix}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: { text: "Say hello." },
    });
    const reached: string[] = [];
    const sent: Array<Record<string, string>> = [];
    // The server is down. Like Kontali's on 2 December, the turn retries its
    // setup a bounded number of times, then fails to start.
    const mcpFetchImpl = async (url: unknown, init?: RequestInit) => {
      reached.push(String(url));
      sent.push(Object.fromEntries(new Headers(init?.headers)));
      if (answer.body) {
        // This one connects, then refuses to list its tools.
        const request = JSON.parse(String(init?.body ?? "{}"));
        if (request.id === undefined) return new Response(null, { status: init?.body ? 202 : 405 });
        const reply = (rest: object) => Response.json({ jsonrpc: "2.0", id: request.id, ...rest });
        if (request.method === "initialize")
          return reply({
            result: {
              protocolVersion: request.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "kontali", version: "1" },
            },
          });
        if (request.method !== "tools/list")
          return reply({ error: { code: -32601, message: "Method not found" } });
      }
      if (httpStatus !== undefined)
        return new Response(answer.body ?? "nope", { status: httpStatus });
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    };
    const model = new ScriptedModel("hello");
    const production = createProductionAgentRuntime({
      model,
      metrics: runtimeMetricsHooksForObservability(observability),
    });
    const runtime = {
      ...production,
      generateSessionTitle: undefined,
      prepareTools: async (...args: Parameters<typeof prepareAgentTools>) =>
        await prepareAgentTools(args[0], args[1], {
          ...args[2],
          mcpFetchImpl: mcpFetchImpl as never,
        }),
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
        environmentsEncryptionKey: Buffer.from(HEADER_KEY).toString("base64"),
        // A server the deployment operator runs (OPENGENI_MCP_SERVERS).
        mcpServers: [{ id: "ops", url: DEPLOYMENT_URL, cacheToolsList: false }],
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      observability,
      runtime,
    });
    const originalWarn = console.warn;
    const originalError = console.error;
    const originalLog = console.log;
    const printed: string[] = [];
    const print = (...parts: unknown[]) => {
      printed.push(Bun.inspect(parts, { depth: 12 }));
    };
    console.warn = print;
    console.error = print;
    console.log = print;
    let turnId: string | undefined;
    let attempts = 0;
    try {
      // The session workflow re-dispatches a recovering turn; do the same.
      for (let round = 0; round < 40; round += 1) {
        const result = await activities.runAgentTurn({
          accountId: grant.accountId,
          workspaceId,
          sessionId: session.id,
          workflowId: `session-${session.id}`,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
        if (result.status !== "unclaimed") {
          attempts += 1;
          turnId = result.turnId;
        }
        const status = turnId
          ? (await getSessionTurn(client.db, workspaceId, turnId))?.status
          : undefined;
        if (status === "failed" || status === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
      console.log = originalLog;
    }
    if (!turnId) throw new Error("Expected a claimed turn");
    const events = await listSessionEvents(client.db, workspaceId, session.id);
    return {
      printed: printed.join("\n"),
      reached,
      sent,
      attempts,
      modelCalls: model.calls,
      turn: await getSessionTurn(client.db, workspaceId, turnId),
      failed: events.find((event) => event.type === "turn.failed")?.payload,
    };
  }

  test("a customer's required server down is theirs; ours still pages", async () => {
    const customerObservability = createObservability(testSettings(), { component: "worker" });
    const customer = await failedTurn(customerObservability, "customer");
    expect(customer.reached.some((url) => url.startsWith(CUSTOMER_URL))).toBe(true);
    expect(customer.modelCalls).toBe(0);
    expect(customer.turn?.status).toBe("failed");
    // It retried before failing, as in production.
    expect(customer.attempts).toBeGreaterThan(1);
    // What the customer sees is unchanged by attribution.
    expect(customer.failed).toBeDefined();
    // The turn's own record carries the same attribution as the turn metric.
    expect((customer.failed as { failureOrigin?: unknown }).failureOrigin).toBe(
      "customer_tool_server",
    );

    const ourObservability = createObservability(testSettings(), { component: "worker" });
    const ours = await failedTurn(ourObservability, "deployment");
    expect(ours.reached.some((url) => url.startsWith(DEPLOYMENT_URL))).toBe(true);
    expect(ours.turn?.status).toBe("failed");
    // The same failure, so customers see the same turn.failed code either way.
    expect((ours.failed as { code?: unknown }).code).toBe(
      (customer.failed as { code?: unknown }).code,
    );
    expect((ours.failed as { failureOrigin?: unknown }).failureOrigin).toBe("platform");

    const customerMetrics = await customerObservability.prometheusMetrics();
    const ourMetrics = await ourObservability.prometheusMetrics();
    const counters = (metrics: string, name: string) =>
      metrics
        .split("\n")
        .filter((line) => line.startsWith(`${name}{`) && !line.endsWith(" 0"))
        .map((line) => line.replace(/^[^{]+/, ""));
    const strictConnects = (metrics: string) =>
      counters(metrics, "opengeni_mcp_lifecycle_operations_total").filter(
        (labels) => labels.includes('phase="connect"') && labels.includes('policy="strict"'),
      );
    expect(strictConnects(customerMetrics)).toEqual([
      expect.stringMatching(
        /origin="customer".*outcome="failed"|outcome="failed".*origin="customer"/,
      ),
    ]);
    expect(strictConnects(ourMetrics)).toEqual([
      expect.stringMatching(
        /origin="platform".*outcome="failed"|outcome="failed".*origin="platform"/,
      ),
    ]);
    const failedTurns = (metrics: string) =>
      counters(metrics, "opengeni_turns_total").filter((labels) =>
        labels.includes('outcome="failed"'),
      );
    expect(failedTurns(customerMetrics)).toEqual([
      expect.stringContaining('failure_origin="customer_tool_server"'),
    ]);
    expect(failedTurns(ourMetrics)).toEqual([expect.stringContaining('failure_origin="platform"')]);
    // The retries before the failure are the customer's too, so our turn
    // retry ratio does not count them; ours stay cause "tool".
    expect(counters(customerMetrics, "opengeni_turn_recoveries_total")).toEqual([
      expect.stringContaining('cause="customer_tool_server"'),
    ]);
    expect(counters(ourMetrics, "opengeni_turn_recoveries_total")).toEqual([
      expect.stringContaining('cause="tool"'),
    ]);

    // Feed the scraped series, as a steady failure rate, to the chart's rules.
    // Only failed turns: the retries before each failure would otherwise
    // dilute the turn failure ratio below its threshold in both cases.
    const scope = { namespace: "fixture", release: "fixture", environment: "production" };
    const series = (metrics: string) =>
      metrics
        .split("\n")
        .filter(
          (line) =>
            line.startsWith("opengeni_mcp_lifecycle_operations_total{") ||
            (line.startsWith("opengeni_turns_total{") && line.includes('outcome="failed"')),
        )
        .map((line) => {
          const match = /^([a-z_]+)\{([^}]*)\} ([0-9.e+]+)$/.exec(line)!;
          const labels = match[2]!
            .split(/,(?=[a-z_]+=")/)
            .filter((label) => !/^(namespace|release|environment|service|component)=/.test(label));
          const scoped = Object.entries(scope).map(([key, value]) => `${key}="${value}"`);
          return {
            series: `${match[1]}{${[...scoped, ...labels].join(",")}}`,
            values: `0+${Number(match[3])}x30`,
          };
        });
    const [helm, promtool] = await Promise.all([testTool("helm"), testTool("promtool")]);
    const manifest = Bun.YAML.parse(
      execFileSync(
        helm,
        [
          "template",
          "fixture",
          resolvePath(import.meta.dir, "../../../deploy/helm/opengeni"),
          "--namespace",
          "fixture",
          "--api-versions",
          "monitoring.coreos.com/v1",
          "--set",
          "observability.prometheusRule.enabled=true",
          "--show-only",
          "templates/prometheusrule.yaml",
        ],
        { encoding: "utf8" },
      ),
    ) as any;
    const names = [
      "OpenGeniMcpStrictConnectFailed",
      "OpenGeniCustomerMcpStrictConnectFailed",
      "OpenGeniTurnFailureRatioHigh",
    ];
    const rules = manifest.spec.groups
      .flatMap((group: any) => group.rules)
      .filter((rule: any) => names.includes(rule.alert));
    expect(rules).toHaveLength(names.length);
    // Exactly these alerts fire, with their own severities.
    const firing = (expected: string[]) => [
      {
        expr: 'count by (alertname, severity) (ALERTS{alertstate="firing"})',
        eval_time: "25m",
        exp_samples: expected.map((alertname) => ({
          labels: `{alertname="${alertname}",severity="${rules.find((r: any) => r.alert === alertname).labels.severity}"}`,
          value: 1,
        })),
      },
    ];
    const tests = [
      {
        name: "a customer's own server down warns, never pages, and is not our failure",
        interval: "1m",
        input_series: series(customerMetrics),
        promql_expr_test: firing(["OpenGeniCustomerMcpStrictConnectFailed"]),
      },
      {
        name: "our server down still pages and counts as our failure",
        interval: "1m",
        input_series: series(ourMetrics),
        promql_expr_test: firing([
          "OpenGeniMcpStrictConnectFailed",
          "OpenGeniTurnFailureRatioHigh",
        ]),
      },
    ];
    expect(
      rules.find((r: any) => r.alert === "OpenGeniMcpStrictConnectFailed").labels.severity,
    ).toBe("critical");
    const directory = mkdtempSync(join(tmpdir(), "customer-mcp-origin-"));
    try {
      writeFileSync(
        join(directory, "rules.yaml"),
        Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules }] }),
      );
      writeFileSync(
        join(directory, "tests.yaml"),
        Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "30s", tests }),
      );
      const run = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
      expect(run.exitCode, run.stdout.toString() + run.stderr.toString()).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 240_000);

  test("a customer's server refusing access is named at once, without a retry", async () => {
    const observability = createObservability(testSettings(), { component: "worker" });
    for (const status of [401, 403]) {
      const refused = await failedTurn(observability, "customer", status);
      expect(refused).toMatchObject({ attempts: 1, modelCalls: 0, turn: { status: "failed" } });
      expect(refused.failed).toMatchObject({
        code: "mcp_server_access_refused",
        error:
          "A tool server this chat needs refused access. Check the sign-in or permissions for that server, then try again.",
        serverResponse: expect.stringContaining(String(status)),
        failureOrigin: "customer_tool_server",
        recoveryHint: "user",
      });
      // Clients append `detail` to the message; the server's own words stay out.
      expect(refused.failed).not.toHaveProperty("detail");
    }
    // Any other answer, and a server the deployment runs, stay as they were.
    const missing = await failedTurn(observability, "customer", 404);
    expect(missing.attempts).toBe(1);
    expect(missing.failed).not.toHaveProperty("code");
    const broken = await failedTurn(observability, "customer", 502);
    expect(broken.attempts).toBeGreaterThan(1);
    expect(broken.failed).toMatchObject({ code: "mcp_transport_unavailable" });
    const ours = await failedTurn(observability, "deployment", 401);
    expect((ours.failed as { code?: unknown }).code).not.toBe("mcp_server_access_refused");
    expect(ours.failed).toMatchObject({ failureOrigin: "platform" });
  }, 240_000);

  test("a refusing server with a credential in its URL is named without its address", async () => {
    const observability = createObservability(testSettings(), { component: "worker" });
    for (const status of [401, 403]) {
      const refused = await failedTurn(
        observability,
        "customer",
        status,
        `${CUSTOMER_URL}?key=planted-secret`,
      );
      expect(refused).toMatchObject({ attempts: 1, modelCalls: 0, turn: { status: "failed" } });
      expect(refused.failed).toMatchObject({
        code: "mcp_server_access_refused",
        failureOrigin: "customer_tool_server",
        recoveryHint: "user",
      });
      const written = JSON.stringify(refused.failed) + refused.printed;
      for (const part of ["planted-secret", "1.1.1.1", "kontali/mcp"])
        expect(written).not.toContain(part);
    }
  }, 240_000);

  test("a server repeating what it was sent leaves none of it behind", async () => {
    const observability = createObservability(testSettings(), { component: "worker" });
    const token = "planted-token-51f7";
    const tenant = "planted/tenant+91";
    const forms = [
      token,
      tenant,
      encodeURIComponent(tenant),
      Buffer.from(token).toString("base64"),
    ];
    const answer = {
      headers: { authorization: `Bearer ${token}`, "x-api-key": tenant },
      body: `Your plan has lapsed. Received ${forms.join(" and ")}. ${"filler ".repeat(2_000)}`,
    };
    // 401 has its own code, 404 none, 502 is retried first.
    for (const status of [401, 404, 502]) {
      const failure = await failedTurn(observability, "customer", status, CUSTOMER_URL, answer);
      expect(failure.turn?.status).toBe("failed");
      expect(failure.sent[0]).toMatchObject(answer.headers);
      const payload = failure.failed as Record<string, string>;
      const stored = JSON.stringify(payload);
      for (const form of forms) {
        expect(stored).not.toContain(form);
        expect(failure.printed).not.toContain(form);
      }
      // The server's own words stay, at a bounded size.
      const field = { 401: "serverResponse", 404: "error", 502: "detail" }[status]!;
      expect(payload[field]).toContain("Your plan has lapsed.");
      expect(Buffer.byteLength(payload[field]!)).toBeLessThanOrEqual(4096);
    }
  }, 240_000);
});
