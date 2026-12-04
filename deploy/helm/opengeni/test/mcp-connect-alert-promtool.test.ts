import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// Every turn connects each of its accounts again, so one account whose sign-in
// Opengeni already refused (outcome auth_needed) fails on every turn. The person
// already sees it needs a reconnect; it must not page operators or dilute the
// ratio of real connection failures.
test("connects refused for a known-broken sign-in never page; real connect failures still do", async () => {
  const [helm, promtool] = await Promise.all([testTool("helm"), testTool("promtool")]);
  const manifest = Bun.YAML.parse(
    execFileSync(
      helm,
      [
        "template",
        "fixture",
        resolve(import.meta.dir, ".."),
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
  const rules = manifest.spec.groups
    .flatMap((group: any) => group.rules)
    .filter((rule: any) =>
      ["OpenGeniMcpBestEffortConnectFailureRatio", "OpenGeniMcpStrictConnectFailed"].includes(
        rule.alert,
      ),
    );
  expect(rules).toHaveLength(2);
  const ratio = rules.find(
    (rule: any) => rule.alert === "OpenGeniMcpBestEffortConnectFailureRatio",
  );
  const strict = rules.find((rule: any) => rule.alert === "OpenGeniMcpStrictConnectFailed");
  const scope = { namespace: "fixture", release: "fixture", environment: "production" };
  const scopeLabels = 'namespace="fixture",release="fixture",environment="production"';
  const connects = (policy: string, perMinute: Record<string, number>) =>
    Object.entries(perMinute).map(([outcome, count]) => ({
      series: `opengeni_mcp_lifecycle_operations_total{${scopeLabels},phase="connect",policy="${policy}",outcome="${outcome}"}`,
      values: `0+${count}x30`,
    }));
  const quiet = (name: string, perMinute: Record<string, number>) => ({
    name,
    interval: "1m",
    input_series: connects("best_effort", perMinute),
    promql_expr_test: [{ expr: 'ALERTS{alertstate="firing"}', eval_time: "20m", exp_samples: [] }],
  });
  const tests = [
    // Two accounts refused a credential and one unreachable server out of 13
    // connects per minute: 23% when refusals counted as failures, 9% now.
    quiet("known-broken sign-ins do not page", { completed: 10, auth_needed: 2, failed: 1 }),
    quiet("only known-broken sign-ins do not page", { auth_needed: 5 }),
    {
      name: "real failures still page beside known-broken sign-ins, without dilution",
      interval: "1m",
      input_series: connects("best_effort", { completed: 10, failed: 4, auth_needed: 20 }),
      alert_rule_test: [
        {
          eval_time: "20m",
          alertname: ratio.alert,
          exp_alerts: [
            {
              exp_labels: { ...scope, ...ratio.labels },
              exp_annotations: expandAlertAnnotations(ratio.annotations, {
                value: 4 / 14,
                labels: {},
              }),
            },
          ],
        },
      ],
    },
    {
      name: "a required server refused a credential still pages",
      interval: "1m",
      input_series: connects("strict", { completed: 10, auth_needed: 1 }),
      alert_rule_test: [
        {
          eval_time: "20m",
          alertname: strict.alert,
          exp_alerts: [
            {
              exp_labels: { ...scope, ...strict.labels },
              exp_annotations: expandAlertAnnotations(strict.annotations, {
                value: 5,
                labels: {},
              }),
            },
          ],
        },
      ],
    },
  ];
  const directory = mkdtempSync(join(tmpdir(), "mcp-connect-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules }] }),
    );
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "30s", tests }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);

// A customer's own required server going down is not our outage: it must not
// page as critical, and gets its own warning. Our servers, and series from
// workers that do not label origin yet, still page.
test("a customer's own required server failing warns instead of paging; ours still pages", async () => {
  const [helm, promtool] = await Promise.all([testTool("helm"), testTool("promtool")]);
  const manifest = Bun.YAML.parse(
    execFileSync(
      helm,
      [
        "template",
        "fixture",
        resolve(import.meta.dir, ".."),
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
    "OpenGeniCustomerMcpConnectFailureRatioHigh",
    "OpenGeniCustomerMcpToolFailureRatioHigh",
    "OpenGeniMcpBestEffortConnectFailureRatio",
    "OpenGeniMcpToolFailureRatio",
    "OpenGeniMcpToolOutcomeUncertain",
    "OpenGeniCustomerMcpToolOutcomeUncertain",
  ];
  const rules = manifest.spec.groups
    .flatMap((group: any) => group.rules)
    .filter((rule: any) => names.includes(rule.alert));
  expect(rules).toHaveLength(names.length);
  const rule = (name: string) => rules.find((candidate: any) => candidate.alert === name);
  const strict = rule("OpenGeniMcpStrictConnectFailed");
  const customer = rule("OpenGeniCustomerMcpStrictConnectFailed");
  const customerRatio = rule("OpenGeniCustomerMcpConnectFailureRatioHigh");
  const customerToolRatio = rule("OpenGeniCustomerMcpToolFailureRatioHigh");
  expect(strict.labels.severity).toBe("critical");
  expect(customer.labels.severity).toBe("warning");
  expect(customerRatio.labels.severity).toBe("warning");
  expect(customerToolRatio.labels.severity).toBe("warning");
  const scope = { namespace: "fixture", release: "fixture", environment: "production" };
  const scopeLabels = 'namespace="fixture",release="fixture",environment="production"';
  const originLabel = (origin: string | undefined) =>
    origin === undefined ? "" : `,origin="${origin}"`;
  const connect = (origin: string | undefined, policy: string, outcome: string, count: number) => ({
    series: `opengeni_mcp_lifecycle_operations_total{${scopeLabels}${originLabel(origin)},phase="connect",policy="${policy}",outcome="${outcome}"}`,
    values: `0+${count}x30`,
  });
  const toolCalls = (origin: string | undefined, outcome: string, count: number) => ({
    series: `opengeni_mcp_tool_calls_total{${scopeLabels}${originLabel(origin)},tool="external",outcome="${outcome}"}`,
    values: `0+${count}x30`,
  });
  const firing = (alert: any, value: number) => ({
    eval_time: "20m",
    alertname: alert.alert,
    exp_alerts: [
      {
        exp_labels: { ...scope, ...alert.labels },
        exp_annotations: expandAlertAnnotations(alert.annotations, { value, labels: {} }),
      },
    ],
  });
  const silent = (alert: any) => ({ eval_time: "20m", alertname: alert.alert, exp_alerts: [] });
  const tests = [
    {
      name: "a customer's required server down warns and never pages",
      interval: "1m",
      input_series: [
        connect("customer", "strict", "failed", 2),
        connect("platform", "strict", "completed", 10),
        // Other customers' servers are healthy: one server down is theirs.
        connect("customer", "strict", "completed", 20),
        // Customer connectors and tools failing do not move our ratios either.
        connect("customer", "best_effort", "failed", 10),
        connect("platform", "best_effort", "completed", 10),
        toolCalls("customer", "thrown_transport_error", 10),
        toolCalls("customer", "completed", 20),
        toolCalls("platform", "completed", 10),
      ],
      alert_rule_test: [
        silent(strict),
        firing(customer, 30),
        silent(customerRatio),
        silent(customerToolRatio),
        silent(rule("OpenGeniMcpBestEffortConnectFailureRatio")),
        silent(rule("OpenGeniMcpToolFailureRatio")),
      ],
    },
    {
      // A fault of ours that only shows on customers' servers (egress, DNS,
      // the MCP client) still raises a warning.
      name: "most customer servers failing at once warns as possibly ours",
      interval: "1m",
      input_series: [
        connect("customer", "best_effort", "failed", 8),
        connect("customer", "best_effort", "completed", 2),
        connect("platform", "best_effort", "completed", 10),
      ],
      alert_rule_test: [
        silent(strict),
        silent(rule("OpenGeniMcpBestEffortConnectFailureRatio")),
        firing(customerRatio, 0.8),
      ],
    },
    {
      name: "most customer tool calls failing at once warns as possibly ours",
      interval: "1m",
      input_series: [
        toolCalls("customer", "thrown_transport_error", 8),
        toolCalls("customer", "completed", 2),
        toolCalls("platform", "completed", 10),
      ],
      alert_rule_test: [
        silent(rule("OpenGeniMcpToolFailureRatio")),
        firing(customerToolRatio, 0.8),
      ],
    },
    {
      name: "an unconfirmed call to a customer's server warns; ours (or unlabelled) still pages",
      interval: "1m",
      input_series: [toolCalls("customer", "outcome_uncertain", 1)],
      alert_rule_test: [
        silent(rule("OpenGeniMcpToolOutcomeUncertain")),
        firing(rule("OpenGeniCustomerMcpToolOutcomeUncertain"), 5),
      ],
    },
    {
      name: "an unconfirmed call to our server still pages",
      interval: "1m",
      input_series: [toolCalls(undefined, "outcome_uncertain", 1)],
      alert_rule_test: [
        firing(rule("OpenGeniMcpToolOutcomeUncertain"), 5),
        silent(rule("OpenGeniCustomerMcpToolOutcomeUncertain")),
      ],
    },
    {
      name: "our required server failing still pages",
      interval: "1m",
      input_series: [
        connect("platform", "strict", "failed", 1),
        connect("customer", "strict", "completed", 10),
      ],
      alert_rule_test: [firing(strict, 5), silent(customer)],
    },
    {
      name: "a failure without an origin label (an older worker) still pages",
      interval: "1m",
      input_series: [connect(undefined, "strict", "failed", 1)],
      alert_rule_test: [firing(strict, 5), silent(customer)],
    },
    {
      name: "a single customer connect failure stays quiet",
      interval: "1m",
      input_series: [
        {
          series: `opengeni_mcp_lifecycle_operations_total{${scopeLabels},origin="customer",phase="connect",policy="strict",outcome="failed"}`,
          values: "0 1x30",
        },
      ],
      alert_rule_test: [silent(strict), silent(customer)],
    },
  ];
  const directory = mkdtempSync(join(tmpdir(), "mcp-origin-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules }] }),
    );
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "30s", tests }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
