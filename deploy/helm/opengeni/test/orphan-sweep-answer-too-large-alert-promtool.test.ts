import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

test("oversized compute orphan-sweep list alerts on every failure, however the worker restarts", async () => {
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
  // The gauge holds the Unix time of the last failure; promtool's clock starts
  // at 0, so a failure at minute 1 is the value 60.
  const series = (reason: string, pod = "worker-control-a") =>
    `opengeni_sandbox_orphan_sweep_last_failure_timestamp_seconds{namespace="fixture",release="fixture",environment="production",provider="compute",reason="${reason}",pod="${pod}"}`;
  const firing = (value: number) => [
    {
      exp_labels: { ...scope, ...rule.labels },
      exp_annotations: expandAlertAnnotations(rule.annotations, { value }),
    },
  ];
  const tests = [
    {
      // The worker fails once and restarts before the next sweep, so the
      // series disappears after three minutes.
      name: "one failure on a worker that then restarts",
      input_series: [{ series: series("response_too_large"), values: "_ 60x3" }],
      checks: [
        { at: "2m", alerts: firing(60) },
        { at: "25m", alerts: firing(1440) },
        { at: "40m", alerts: [] },
      ],
    },
    {
      // The same pod restarts and fails once more after the first alert has
      // resolved; a counter would read 1 again and show no rise.
      name: "a second single failure after a restart of the same pod",
      input_series: [{ series: series("response_too_large"), values: "_ 60x3 _x40 2700x3" }],
      checks: [
        { at: "40m", alerts: [] },
        { at: "46m", alerts: firing(60) },
      ],
    },
    {
      name: "other sweep failures do not alert",
      input_series: [{ series: series("error"), values: "_ 60x3" }],
      checks: [{ at: "2m", alerts: [] }],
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
