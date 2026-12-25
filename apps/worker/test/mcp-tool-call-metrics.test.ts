import { expect, test } from "bun:test";
import { createObservability, withTraceContext } from "@opengeni/observability";
import {
  MCP_LIFECYCLE_OUTCOMES,
  MCP_LIFECYCLE_PHASES,
  MCP_LIFECYCLE_POLICIES,
  MCP_TOOL_CALL_OUTCOMES,
  MCP_TOOL_CALL_GROUP_RESULTS,
  MCP_TOOL_CHAT_GROUPS,
  MCP_TOOL_SERVER_GROUPS,
} from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { initializeWorkerOutcomeMetrics } from "../src/observability-metrics/worker-outcomes";
import { runtimeMetricsHooksForObservability } from "../src/observability-metrics/runtime-hooks";

test("every model and MCP call exports measured spans under the physical attempt", async () => {
  const bodies: any[] = [];
  const observability = createObservability(
    { ...testSettings(), observabilityOtlpEndpoint: "http://collector" },
    {
      component: "worker",
      exporter: async (_url, body) => {
        bodies.push(body);
      },
    },
  );
  const hooks = runtimeMetricsHooksForObservability(observability);
  const parent = observability.startSpan("attempt");
  withTraceContext(parent, () => {
    for (let i = 0; i < 3; i++) {
      hooks.onModelCall?.({ provider: "openai", outcome: "completed", durationSeconds: 1 });
      hooks.onMcpToolCall?.({ outcome: "success", tool: "session_create", durationSeconds: 0.5 });
    }
  });
  await observability.flush();
  const spans = bodies.flatMap((body) =>
    body.resourceSpans.flatMap((resource: any) => resource.scopeSpans[0].spans),
  );
  expect(spans).toHaveLength(6);
  for (const span of spans) {
    expect(span.traceId).toBe(parent.traceId);
    expect(span.parentSpanId).toBe(parent.spanId);
    expect(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)).toBeGreaterThanOrEqual(
      500_000_000n,
    );
  }
  expect(bodies).toHaveLength(1);
  hooks.onMcpToolCall?.({
    outcome: "provider_declared_error",
    tool: "external",
    durationSeconds: 0.5,
  });
  await observability.flush();
  expect(bodies[1].resourceSpans[0].scopeSpans[0].spans[0].status.code).toBe(2);
});

test("MCP tool-call metrics expose only the closed outcome and bounded tool label", async () => {
  const observability = createObservability(testSettings(), { component: "worker" });
  const hooks = runtimeMetricsHooksForObservability(observability);

  MCP_TOOL_CALL_OUTCOMES.forEach((outcome, index) => {
    hooks.onMcpToolCall?.({ outcome, tool: "session_create", durationSeconds: index + 0.25 });
  });
  // A raw user-defined name that slipped past the runtime still collapses.
  hooks.onMcpToolCall?.({
    outcome: "success",
    tool: "acme_customer_lookup",
    durationSeconds: 20,
  });

  const metrics = await observability.prometheusMetrics();
  for (const outcome of MCP_TOOL_CALL_OUTCOMES) {
    const labels = `[^}]*outcome="${outcome}"[^}]*tool="session_create"[^}]*`;
    expect(metrics).toMatch(new RegExp(`opengeni_mcp_tool_calls_total\\{${labels}\\} 1\\b`));
    expect(metrics).toMatch(
      new RegExp(`opengeni_mcp_tool_call_duration_seconds_count\\{${labels}\\} 1\\b`),
    );
  }
  expect(metrics).toMatch(
    /opengeni_mcp_tool_call_duration_seconds_count\{[^}]*outcome="success"[^}]*tool="external"[^}]*\} 1\b/,
  );
  expect(metrics).not.toContain("acme_customer_lookup");
  expect(metrics).not.toMatch(/server(_id)?=|tool_name=|workspace(_id)?=|session(_id)?=/);
});

test("tool calls are counted by fixed groups that exist before the first call", async () => {
  const observability = createObservability(testSettings(), { component: "worker" });
  initializeWorkerOutcomeMetrics(observability);
  const hooks = runtimeMetricsHooksForObservability(observability);
  const counted = async () => {
    const lines = (await observability.prometheusMetrics())
      .split("\n")
      .filter((line) => line.startsWith("opengeni_mcp_tool_calls_by_group_total{"));
    expect(lines).toHaveLength(
      MCP_TOOL_SERVER_GROUPS.length *
        MCP_TOOL_CHAT_GROUPS.length *
        MCP_TOOL_CALL_GROUP_RESULTS.length,
    );
    return lines
      .filter((line) => !line.endsWith(" 0"))
      .map((line) => {
        const label = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(line)?.[1];
        return [
          label("server_group"),
          label("chat_group"),
          label("result"),
          line.split(" ").at(-1),
        ];
      })
      .toSorted();
  };
  expect(await counted()).toEqual([]);

  const group = { server: "external-03", chat: "07", result: "server_fault" } as const;
  for (const result of [...MCP_TOOL_CALL_GROUP_RESULTS, "server_fault"] as const)
    hooks.onMcpToolCall?.({
      outcome: result === "ok" ? "success" : "timeout",
      tool: "external",
      durationSeconds: 1,
      group: { ...group, result },
    });
  const call = { outcome: "timeout", tool: "external", durationSeconds: 1 } as const;
  // Customers' own servers, calls that say nothing and unknown labels are left out.
  hooks.onMcpToolCall?.({ ...call, group, origin: "customer" });
  hooks.onMcpToolCall?.(call);
  hooks.onMcpToolCall?.({ ...call, group: { ...group, server: "acme.example" } });
  hooks.onMcpToolCall?.({ ...call, group: { ...group, chat: crypto.randomUUID() } });

  hooks.onMcpToolCall?.({ ...call, group: { ...group, result: "acme broke" as "ok" } });

  expect(await counted()).toEqual([
    ["external-03", "07", "auth_needed", "1"],
    ["external-03", "07", "ok", "1"],
    ["external-03", "07", "server_fault", "2"],
    ["external-03", "07", "tool_error", "1"],
  ]);
});

test("MCP lifecycle metrics expose only bounded structural dimensions", async () => {
  const observability = createObservability(testSettings(), { component: "worker" });
  const hooks = runtimeMetricsHooksForObservability(observability);

  let durationSeconds = 0.25;
  for (const phase of MCP_LIFECYCLE_PHASES) {
    for (const policy of MCP_LIFECYCLE_POLICIES) {
      for (const outcome of MCP_LIFECYCLE_OUTCOMES) {
        hooks.onMcpLifecycle?.({ phase, policy, outcome, durationSeconds });
        durationSeconds += 1;
      }
    }
  }

  const metrics = await observability.prometheusMetrics();
  for (const phase of MCP_LIFECYCLE_PHASES) {
    for (const policy of MCP_LIFECYCLE_POLICIES) {
      for (const outcome of MCP_LIFECYCLE_OUTCOMES) {
        const labels = `[^}]*outcome="${outcome}"[^}]*phase="${phase}"[^}]*policy="${policy}"[^}]*`;
        expect(metrics).toMatch(
          new RegExp(`opengeni_mcp_lifecycle_operations_total\\{${labels}\\} 1\\b`),
        );
        expect(metrics).toMatch(
          new RegExp(`opengeni_mcp_lifecycle_operation_duration_seconds_count\\{${labels}\\} 1\\b`),
        );
      }
    }
  }
  expect(metrics).not.toMatch(/server(_id)?=|tool(_name)?=|workspace(_id)?=|session(_id)?=/);
});

test("MCP metrics label who runs the server with a closed two-value origin", async () => {
  const observability = createObservability(testSettings(), { component: "worker" });
  const hooks = runtimeMetricsHooksForObservability(observability);
  const lifecycle = { phase: "connect", policy: "strict", outcome: "failed" } as const;
  hooks.onMcpLifecycle?.({ ...lifecycle, durationSeconds: 1, origin: "customer" });
  hooks.onMcpLifecycle?.({ ...lifecycle, durationSeconds: 1, origin: "platform" });
  // An older runtime sends no origin; that is ours.
  hooks.onMcpLifecycle?.({ ...lifecycle, durationSeconds: 1 });
  // An unexpected value can never become a new series.
  hooks.onMcpLifecycle?.({ ...lifecycle, durationSeconds: 1, origin: "acme" as never });
  hooks.onMcpToolCall?.({ outcome: "success", tool: "x", durationSeconds: 1, origin: "customer" });
  hooks.onMcpToolCall?.({ outcome: "success", tool: "x", durationSeconds: 1 });

  const metrics = await observability.prometheusMetrics();
  const series = (name: string, origin: string) =>
    metrics
      .split("\n")
      .filter((line) => line.startsWith(`${name}{`) && line.includes(`origin="${origin}"`));
  expect(series("opengeni_mcp_lifecycle_operations_total", "customer")).toEqual([
    expect.stringMatching(/ 1$/),
  ]);
  expect(series("opengeni_mcp_lifecycle_operations_total", "platform")).toEqual([
    expect.stringMatching(/ 3$/),
  ]);
  expect(series("opengeni_mcp_tool_calls_total", "customer")).toEqual([
    expect.stringMatching(/ 1$/),
  ]);
  expect(series("opengeni_mcp_tool_calls_total", "platform")).toEqual([
    expect.stringMatching(/ 1$/),
  ]);
  expect(
    series("opengeni_mcp_lifecycle_operation_duration_seconds_count", "customer"),
  ).toHaveLength(1);
  expect(series("opengeni_mcp_tool_call_duration_seconds_count", "customer")).toHaveLength(1);
  expect(metrics).not.toContain("acme");
  const origins = new Set(
    [...metrics.matchAll(/opengeni_mcp_[a-z_]+\{[^}]*origin="([^"]*)"/g)].map((match) => match[1]),
  );
  expect([...origins].sort()).toEqual(["customer", "platform"]);
});

test("alerted MCP series exist at zero per origin from worker start", async () => {
  // Otherwise the first failure on a fresh worker starts a new series at 1,
  // which increase() never counts, and an alert misses it.
  const observability = createObservability(testSettings(), { component: "worker" });
  initializeWorkerOutcomeMetrics(observability);
  const metrics = await observability.prometheusMetrics();
  for (const origin of ["platform", "customer"]) {
    expect(metrics).toMatch(
      new RegExp(
        `opengeni_mcp_tool_calls_total\\{(?=[^}]*outcome="outcome_uncertain")(?=[^}]*tool="external")(?=[^}]*origin="${origin}")[^}]*\\} 0\\b`,
      ),
    );
    for (const policy of MCP_LIFECYCLE_POLICIES) {
      for (const outcome of MCP_LIFECYCLE_OUTCOMES)
        expect(metrics).toMatch(
          new RegExp(
            `opengeni_mcp_lifecycle_operations_total\\{(?=[^}]*phase="connect")(?=[^}]*policy="${policy}")(?=[^}]*outcome="${outcome}")(?=[^}]*origin="${origin}")[^}]*\\} 0\\b`,
          ),
        );
      expect(metrics).toMatch(
        new RegExp(
          `opengeni_mcp_lifecycle_operations_total\\{(?=[^}]*phase="close")(?=[^}]*policy="${policy}")(?=[^}]*outcome="failed")(?=[^}]*origin="${origin}")[^}]*\\} 0\\b`,
        ),
      );
    }
  }
});
