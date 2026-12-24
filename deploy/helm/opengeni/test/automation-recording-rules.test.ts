import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

test("automation rules deduplicate API replicas and sum only this deployment's automation spend", async () => {
  const [helm, promtool] = await Promise.all([testTool("helm"), testTool("promtool")]);
  const rendered = execFileSync(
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
  );
  type Group = {
    name: string;
    labels: Record<string, string>;
    rules: Array<{
      record?: string;
      alert?: string;
      expr: string;
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
    }>;
  };
  const manifest = Bun.YAML.parse(rendered) as { spec: { groups: Group[] } };
  const groups = manifest.spec.groups
    .map((group) => ({
      ...group,
      rules: group.rules.filter(
        (rule) =>
          rule.record?.startsWith("opengeni:automation_") ||
          rule.alert?.startsWith("OpenGeniAutomation"),
      ),
    }))
    .filter((group) => group.rules.length);
  expect(groups.flatMap((group) => group.rules)).toHaveLength(6);
  const alerts = new Map(
    groups
      .flatMap((group) => group.rules)
      .flatMap((rule) => (rule.alert ? [[rule.alert, rule]] : [])),
  );
  for (const rule of alerts.values()) {
    // Never pages; thresholds are relative to the deployment's own baseline.
    expect(rule.labels).toEqual({ severity: "warning", notification_policy: "investigate" });
  }
  const scope = { environment: "production", namespace: "fixture", release: "fixture" };
  const firing = (alert: string, value: number) => [
    {
      exp_labels: { ...scope, ...alerts.get(alert)!.labels },
      exp_annotations: expandAlertAnnotations(alerts.get(alert)!.annotations!, { value }),
    },
  ];
  const labels = 'environment="production",namespace="fixture",release="fixture"';
  const runSeries = (instance: string, release = "fixture") =>
    `opengeni_automation_runs_total{environment="production",namespace="fixture",release="${release}",outcome="ok",trigger_kind="event",instance="${instance}"}`;
  const costSeries = (instance: string, source: string, payer = "deployment") =>
    `opengeni_model_provider_cost_micros_total{${labels},source="${source}",payer="${payer}",instance="${instance}"}`;
  // 0.06 USD/min except for two-hour bursts starting at 24h and 192h.
  // Last week's burst was 0.60 USD/min ($36 in the hour). One sample every five
  // minutes: at one a minute, eight days of history take minutes to simulate.
  const weeklyCosts = (currentMicrosPerMinute: number) => {
    const step = currentMicrosPerMinute * 5;
    return `0+300000x288 89400000+3000000x23 158700000+300000x1991 ${756000000 + step}+${step}x23`;
  };
  const directory = mkdtempSync(join(tmpdir(), "opengeni-automation-rules-"));
  try {
    writeFileSync(join(directory, "rules.yml"), Bun.YAML.stringify({ groups }));
    writeFileSync(
      join(directory, "hour.yml"),
      Bun.YAML.stringify({
        rule_files: ["rules.yml"],
        evaluation_interval: "30s",
        fuzzy_compare: true,
        tests: [
          {
            interval: "30s",
            input_series: [
              { series: runSeries("api-a"), values: "0+1x150" },
              { series: runSeries("api-b"), values: "0+1x150" },
              { series: runSeries("api-other", "another"), values: "0+500x150" },
              { series: costSeries("worker-a", "schedule"), values: "0+1000x150" },
              { series: costSeries("worker-b", "schedule"), values: "0+2000x150" },
              { series: costSeries("worker-b", "web"), values: "0+5000x150" },
              { series: costSeries("worker-c", "schedule", "external"), values: "0+4000x150" },
            ],
            promql_expr_test: [
              {
                eval_time: "70m",
                expr: "opengeni:automation_runs:increase1h",
                exp_samples: [
                  {
                    labels: `opengeni:automation_runs:increase1h{${labels},outcome="ok",trigger_kind="event"}`,
                    value: 120,
                  },
                ],
              },
              {
                eval_time: "70m",
                expr: "opengeni:automation_provider_cost_usd:increase1h",
                exp_samples: [
                  {
                    labels: `opengeni:automation_provider_cost_usd:increase1h{${labels},payer="deployment"}`,
                    value: 0.36,
                  },
                  {
                    labels: `opengeni:automation_provider_cost_usd:increase1h{${labels},payer="external"}`,
                    value: 0.48,
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      join(directory, "day.yml"),
      Bun.YAML.stringify({
        rule_files: ["rules.yml"],
        evaluation_interval: "1m",
        fuzzy_compare: true,
        tests: [
          {
            // A steady day of 1 run and 0.06 USD a minute, then two hours at
            // ten times that: both ramps fire. Another release's ramp does not.
            name: "without week-old history a ramp against the deployment's own trailing day warns",
            interval: "1m",
            input_series: [
              { series: runSeries("api-a"), values: "0+1x1440 1450+10x120" },
              { series: runSeries("api-b"), values: "0+1x1440 1450+10x120" },
              { series: runSeries("api-other", "another"), values: "0+1x1440 1450+100x120" },
              {
                series: costSeries("worker-a", "schedule"),
                values: "0+60000x1440 86460000+600000x120",
              },
            ],
            alert_rule_test: [
              {
                eval_time: "25h50m",
                alertname: "OpenGeniAutomationRunsRamp",
                exp_alerts: firing("OpenGeniAutomationRunsRamp", 600),
              },
              {
                eval_time: "25h50m",
                alertname: "OpenGeniAutomationCostRamp",
                exp_alerts: firing("OpenGeniAutomationCostRamp", 36),
              },
            ],
          },
          {
            // The same day at a steady rate never warns, and a ramp below the
            // absolute floors (20 runs, 5 USD an hour) stays quiet.
            name: "steady or small automation activity stays quiet",
            interval: "1m",
            input_series: [
              { series: runSeries("api-a"), values: "0+0x1440 0+0.1x120" },
              { series: costSeries("worker-a", "schedule"), values: "0+1000x1560" },
            ],
            alert_rule_test: [
              { eval_time: "25h50m", alertname: "OpenGeniAutomationRunsRamp", exp_alerts: [] },
              { eval_time: "25h50m", alertname: "OpenGeniAutomationCostRamp", exp_alerts: [] },
            ],
          },
          {
            // The run series and the source-labelled cost series first appear
            // at 24h (a first install, or a release that adds the source
            // label to a cost metric that existed all day without it). Their
            // "trailing day" is only minutes long, so an ordinary busy hour
            // would look like a tenfold ramp; both alerts wait for a day of
            // history instead.
            name: "a series without a day of history is not a ramp",
            interval: "1m",
            input_series: [
              { series: runSeries("api-a"), values: "_x1440 1440+10x120" },
              {
                series: `opengeni_model_provider_cost_micros_total{${labels},payer="deployment",instance="worker-a"}`,
                values: "0+600000x1440 _x120",
              },
              { series: costSeries("worker-a", "schedule"), values: "_x1440 0+600000x120" },
            ],
            alert_rule_test: [
              { eval_time: "25h50m", alertname: "OpenGeniAutomationRunsRamp", exp_alerts: [] },
              { eval_time: "25h50m", alertname: "OpenGeniAutomationCostRamp", exp_alerts: [] },
            ],
          },
          {
            // A steady 1 run a minute while the API replicas roll twice. The
            // replica that left had read the database a few runs ahead of the
            // others, so the deduplicated total dips a little; that is not a
            // counter reset and the runs ramp stays quiet. New replicas start
            // from the database total, and the trailing day keeps its runs.
            name: "API replica rollouts do not look like a runs ramp",
            interval: "1m",
            input_series: [
              { series: runSeries("api-a"), values: "20+1x1400" },
              { series: runSeries("api-b"), values: "0+1x1500" },
              { series: runSeries("api-c"), values: "_x1450 1470+1x110" },
            ],
            promql_expr_test: [
              {
                eval_time: "25h",
                // About 1440 runs; delta() extrapolates a fraction of a run.
                expr: "floor(opengeni:automation_runs:increase24h)",
                exp_samples: [
                  {
                    labels: `{${labels},outcome="ok",trigger_kind="event"}`,
                    value: 1440,
                  },
                ],
              },
            ],
            alert_rule_test: [
              { eval_time: "24h", alertname: "OpenGeniAutomationRunsRamp", exp_alerts: [] },
              { eval_time: "25h", alertname: "OpenGeniAutomationRunsRamp", exp_alerts: [] },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      join(directory, "week.yml"),
      Bun.YAML.stringify({
        rule_files: ["rules.yml"],
        evaluation_interval: "5m",
        fuzzy_compare: true,
        tests: [
          {
            name: "an equally expensive spike in the same hour as last week stays quiet",
            interval: "5m",
            input_series: [
              {
                series: costSeries("worker-a", "schedule", "external"),
                values: weeklyCosts(600000),
              },
            ],
            alert_rule_test: [
              { eval_time: "193h50m", alertname: "OpenGeniAutomationCostRamp", exp_alerts: [] },
            ],
          },
          {
            name: "a new spend ramp above both baselines warns even for externally paid usage",
            interval: "5m",
            input_series: [
              {
                series: costSeries("worker-a", "schedule", "external"),
                values: weeklyCosts(2400000),
              },
            ],
            alert_rule_test: [
              {
                eval_time: "193h50m",
                alertname: "OpenGeniAutomationCostRamp",
                exp_alerts: firing("OpenGeniAutomationCostRamp", 144),
              },
            ],
          },
        ],
      }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "hour.yml", "day.yml", "week.yml"], {
      cwd: directory,
    });
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
