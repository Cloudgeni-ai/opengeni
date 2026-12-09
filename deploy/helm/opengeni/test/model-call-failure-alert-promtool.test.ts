import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// A customer's provider account out of credits parks its turns in a capacity
// wait that sends the same request again every few minutes, and every
// recheck is refused until someone tops up. Those refusals carry
// failure_origin="customer_provider": they must never hold the platform
// model-call alert open, nor hide a real platform failure on the same route.
test("a customer's credits wait never fires the model-call alert; platform failures on the route still do", async () => {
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
    .filter((rule: any) => rule.alert === "OpenGeniModelCallFailureRatioHigh");
  expect(rules).toHaveLength(1);
  const alert = rules[0];
  const scope = { namespace: "fixture", release: "fixture", environment: "production" };
  const scopeLabels = 'namespace="fixture",release="fixture",environment="production"';
  const provider = "organization-anthropic";
  const calls = (perMinute: Array<[outcome: string, origin: string, count: number]>) =>
    perMinute.map(([outcome, origin, count]) => ({
      series: `opengeni_model_calls_total{${scopeLabels},provider="${provider}",outcome="${outcome}",failure_origin="${origin}"}`,
      values: `0+${count}x30`,
    }));
  const firing = (value: number) => [
    {
      eval_time: "20m",
      alertname: alert.alert,
      exp_alerts: [
        {
          exp_labels: { ...scope, ...alert.labels, provider },
          exp_annotations: expandAlertAnnotations(alert.annotations, {
            value,
            labels: { provider },
          }),
        },
      ],
    },
  ];
  const tests = [
    {
      // The reported shape: 60% of the route's calls are credit refusals.
      name: "credit refusals attributed to the customer stay silent",
      interval: "1m",
      input_series: calls([
        ["completed", "none", 2],
        ["failed", "customer_provider", 3],
      ]),
      alert_rule_test: [{ eval_time: "20m", alertname: alert.alert, exp_alerts: [] }],
    },
    {
      name: "a route whose only traffic is credit refusals stays silent",
      interval: "1m",
      input_series: calls([["failed", "customer_provider", 5]]),
      alert_rule_test: [{ eval_time: "20m", alertname: alert.alert, exp_alerts: [] }],
    },
    {
      // The same traffic when the refusals were counted as platform failures.
      name: "the same failures attributed to the platform still fire",
      interval: "1m",
      input_series: calls([
        ["completed", "none", 2],
        ["failed", "platform", 3],
      ]),
      alert_rule_test: firing(3 / 5),
    },
    {
      name: "platform failures beside a credits wait fire, without dilution",
      interval: "1m",
      input_series: calls([
        ["completed", "none", 2],
        ["failed", "platform", 2],
        ["failed", "customer_provider", 30],
      ]),
      alert_rule_test: firing(2 / 4),
    },
  ];
  const directory = mkdtempSync(join(tmpdir(), "model-call-alert-"));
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
