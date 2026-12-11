import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

test("rendered fenced-checkpoint alert shows the first sample and growth for an hour, then resolves", async () => {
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
    .find((item: any) => item.alert === "OpenGeniSandboxCheckpointDeletionFenced");
  expect(rule).toBeDefined();
  const scope = { namespace: "fixture", release: "fixture", environment: "production" };
  const series = `opengeni:sandbox_checkpoint_artifacts:fresh_max{namespace="fixture",release="fixture",environment="production",state="delete_fenced"}`;
  const firing = (value: number) => [
    {
      exp_labels: { ...scope, state: "delete_fenced", ...rule.labels },
      exp_annotations: expandAlertAnnotations(rule.annotations, { value }),
    },
  ];
  const tests = [
    {
      // The previous release reports no delete_fenced series; the migration's
      // backfill makes the first sample already 66 and it never changes.
      name: "first sample after the backfill",
      values: "_x30 66x150",
      checks: [
        { at: "20m", alerts: [] },
        { at: "40m", alerts: firing(66) },
        { at: "85m", alerts: firing(66) },
        { at: "100m", alerts: [] },
        { at: "170m", alerts: [] },
      ],
    },
    {
      name: "growth after a steady count",
      values: "66x90 70x90",
      checks: [
        { at: "80m", alerts: [] },
        { at: "100m", alerts: firing(70) },
        { at: "145m", alerts: firing(70) },
        { at: "160m", alerts: [] },
      ],
    },
    {
      name: "a count that falls after a resolve",
      values: "66x90 10x90",
      checks: [
        { at: "100m", alerts: [] },
        { at: "170m", alerts: [] },
      ],
    },
    {
      // The inventory goes stale for ten minutes; the steady count is not new.
      name: "a short inventory gap",
      values: "66x60 _x10 66x110",
      checks: [
        { at: "75m", alerts: [] },
        { at: "125m", alerts: [] },
        { at: "135m", alerts: [] },
      ],
    },
  ].map(({ name, values, checks }) => ({
    name,
    interval: "1m",
    input_series: [{ series, values }],
    alert_rule_test: checks.map(({ at, alerts }) => ({
      eval_time: at,
      alertname: rule.alert,
      exp_alerts: alerts,
    })),
  }));
  const directory = mkdtempSync(join(tmpdir(), "checkpoint-fenced-alert-"));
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
