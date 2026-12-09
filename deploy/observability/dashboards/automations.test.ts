import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testTool } from "../../helm/opengeni/test/queue-demand-tooling";

describe("Automations dashboard", () => {
  test("scopes every Opengeni panel to one exact namespace, environment, and release", async () => {
    const dashboard = await loadDashboard();
    const expressions = collectExpressions(dashboard).filter((expression) =>
      expression.includes("opengeni_"),
    );
    expect(expressions.length).toBeGreaterThan(10);
    for (const expression of expressions) {
      for (const selector of expression.match(/opengeni_[a-z_]+\{[^}]*\}/gu) ?? []) {
        expect(selector).toContain('namespace="$namespace"');
        expect(selector).toContain('environment="$environment"');
        expect(selector).toContain('release="$release"');
      }
      expect(expression.replace(/\b(?:by|without|ignoring|on)\s*\([^)]*\)/gu, "")).not.toMatch(
        /opengeni_[a-z_]+(?![a-z_{])/u,
      );
      // The run counter is the same database total on every API replica:
      // deduplicate replicas before any sum.
      for (const use of expression.matchAll(/increase\(opengeni_automation_runs_total/gu)) {
        expect(expression.slice(0, use.index)).toMatch(/max by \(trigger_kind, outcome\) \($/u);
      }
    }
    expect(dashboard.uid).toBe("opengeni-automations");
    expect(dashboard.tags).toEqual(["opengeni", "observability", "automations"]);
    const variables = dashboard.templating.list.filter((variable: { name?: string }) =>
      ["namespace", "environment", "release"].includes(variable.name ?? ""),
    );
    expect(variables.map((variable: { name: string }) => variable.name)).toEqual([
      "namespace",
      "environment",
      "release",
    ]);
    for (const variable of variables) {
      expect(variable.includeAll).toBe(false);
      expect(variable.multi).toBe(false);
    }
  });

  test("charts only metrics Opengeni emits", async () => {
    const used = new Set(
      collectExpressions(await loadDashboard()).flatMap(
        (expression) => expression.match(/opengeni_[a-z_]+(?=\{)/gu) ?? [],
      ),
    );
    expect([...used].sort()).toEqual([
      "opengeni_automation_runs_total",
      "opengeni_automations",
      "opengeni_model_provider_cost_micros_total",
      "opengeni_model_tokens_total",
    ]);
    const sources = (
      await Promise.all(
        [
          "../../../apps/api/src/http/metrics-listener.ts",
          "../../../apps/worker/src/observability-metrics.ts",
        ].map((path) => readFile(new URL(path, import.meta.url), "utf8")),
      )
    ).join("\n");
    for (const name of used) expect(sources).toContain(`"${name}"`);
  });

  test("Prometheus evaluates every panel; replicas of the run counter count once", async () => {
    const promtool = await testTool("promtool");
    const dashboard = await loadDashboard();
    const render = (expr: string) =>
      expr
        .replaceAll("$namespace", "apps")
        .replaceAll("$environment", "staging")
        .replaceAll("$release", "opengeni")
        .replaceAll("$__range", "10m");
    const scope = 'namespace="apps",environment="staging",release="opengeni"';
    const panel = (title: string) =>
      (dashboard.panels as Array<{ title: string; targets?: Array<{ expr: string }> }>).find(
        (item) => item.title === title,
      )!.targets![0]!.expr;
    const runs = (instance: string, outcome: string) =>
      `opengeni_automation_runs_total{${scope},trigger_kind="clock",outcome="${outcome}",instance="${instance}"}`;
    const fixture = {
      rule_files: [],
      evaluation_interval: "1m",
      tests: [
        {
          interval: "1m",
          input_series: [
            // Two API replicas export the same database total.
            { series: runs("api-a", "ok"), values: "0+3x10" },
            { series: runs("api-b", "ok"), values: "0+3x10" },
            { series: runs("api-a", "failed"), values: "0+1x10" },
            { series: runs("api-b", "failed"), values: "0+1x10" },
            {
              series: `opengeni_automations{${scope},trigger_kind="event",status="active",instance="worker-a"}`,
              values: "4x10",
            },
            {
              series: `opengeni_model_provider_cost_micros_total{${scope},source="schedule",payer="deployment",instance="worker-a"}`,
              values: "0+100000x10",
            },
            {
              series: `opengeni_model_provider_cost_micros_total{${scope},source="web",payer="deployment",instance="worker-a"}`,
              values: "0+300000x10",
            },
          ],
          promql_expr_test: [
            {
              expr: render(panel("Runs")),
              eval_time: "10m",
              exp_samples: [{ labels: "{}", value: 40 }],
            },
            {
              expr: render(panel("Failed runs")),
              eval_time: "10m",
              exp_samples: [{ labels: "{}", value: 10 }],
            },
            {
              expr: render(panel("Active automations")),
              eval_time: "10m",
              exp_samples: [{ labels: "{}", value: 4 }],
            },
            {
              expr: render(panel("Automation model cost")),
              eval_time: "10m",
              exp_samples: [{ labels: "{}", value: 1 }],
            },
            {
              expr: render(panel("Share of model cost")),
              eval_time: "10m",
              exp_samples: [{ labels: "{}", value: 0.25 }],
            },
          ],
        },
        {
          interval: "1m",
          input_series: [],
          promql_expr_test: collectExpressions(dashboard).map((expr) => ({
            expr: render(expr),
            eval_time: "10m",
            exp_samples: [],
          })),
        },
      ],
    };
    const directory = await mkdtemp(join(tmpdir(), "opengeni-automations-dashboard-"));
    try {
      const file = join(directory, "test.yml");
      await writeFile(file, Bun.YAML.stringify(fixture));
      const result = spawnSync(promtool, ["test", "rules", file], {
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

async function loadDashboard(): Promise<any> {
  return JSON.parse(await readFile(new URL("./automations.json", import.meta.url), "utf8"));
}

function collectExpressions(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectExpressions);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  return [
    ...(typeof record.expr === "string" ? [record.expr] : []),
    ...Object.values(record).flatMap(collectExpressions),
  ];
}
