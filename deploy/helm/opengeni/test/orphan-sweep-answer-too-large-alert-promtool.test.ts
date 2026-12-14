import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

test("oversized compute orphan-sweep list alerts on a fresh worker's first failure and on later ones", async () => {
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
  const rule = manifest.spec.groups
    .flatMap((group: any) => group.rules)
    .find((item: any) => item.alert === "OpenGeniSandboxOrphanSweepAnswerTooLarge");
  expect(rule).toBeDefined();
  const scope = { namespace: "fixture", release: "fixture", environment: "production" };
  const series = (reason: string, pod = "worker-control-a") =>
    `opengeni_sandbox_orphan_sweep_failures_total{namespace="fixture",release="fixture",environment="production",provider="compute",reason="${reason}",pod="${pod}"}`;
  const firing = (value: number) => [
    {
      exp_labels: { ...scope, ...rule.labels },
      exp_annotations: expandAlertAnnotations(rule.annotations, { value }),
    },
  ];
  const tests = [
    {
      // The worker fails once, creating the series at 1, and restarts before
      // the next sweep; increase() alone never sees a rise.
      name: "one failure on a fresh worker",
      input_series: [{ series: series("response_too_large"), values: "1x3" }],
      checks: [
        { at: "2m", alerts: firing(1) },
        { at: "25m", alerts: firing(1) },
        { at: "40m", alerts: [] },
      ],
    },
    {
      // A long-lived worker: its first failure alerts as a new series, a later
      // one through increase().
      name: "a later failure on a long-lived worker",
      input_series: [{ series: series("response_too_large"), values: "1x90 2x90" }],
      checks: [
        { at: "10m", alerts: firing(1) },
        { at: "60m", alerts: [] },
        { at: "95m", alerts: firing(1) },
        { at: "150m", alerts: [] },
      ],
    },
    {
      name: "other sweep failures do not alert",
      input_series: [{ series: series("error"), values: "1x30 2x30" }],
      checks: [
        { at: "5m", alerts: [] },
        { at: "40m", alerts: [] },
      ],
    },
  ].map(({ name, input_series, checks }) => ({
    name,
    interval: "1m",
    input_series,
    alert_rule_test: checks.map(({ at, alerts }) => ({
      eval_time: at,
      alertname: rule.alert,
      exp_alerts: alerts,
    })),
  }));
  const directory = mkdtempSync(join(tmpdir(), "orphan-sweep-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules: [rule] }] }),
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
