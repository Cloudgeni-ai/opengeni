import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// kube-state-metrics series for one autoscaler, one sample per minute.
function hpaSeries(input: {
  hpa: string;
  current: string;
  max?: number;
  exporter?: string;
  metrics: Array<{
    name: string;
    type: string;
    target: number;
    status: string;
    container?: string;
  }>;
}) {
  const scrape = input.exporter ? `,instance="${input.exporter}:8080",pod="${input.exporter}"` : "";
  const labels = `namespace="fixture",horizontalpodautoscaler="${input.hpa}"${scrape}`;
  return [
    {
      series: `kube_horizontalpodautoscaler_status_current_replicas{${labels}}`,
      values: input.current,
    },
    {
      series: `kube_horizontalpodautoscaler_spec_max_replicas{${labels}}`,
      values: `${input.max ?? 4}+0x40`,
    },
    ...input.metrics.flatMap((metric) => {
      const container = metric.container ? `,container="${metric.container}"` : "";
      const metricLabels = `${labels},metric_name="${metric.name}",metric_target_type="${metric.type}"${container}`;
      return [
        {
          series: `kube_horizontalpodautoscaler_spec_target_metric{${metricLabels}}`,
          values: `${metric.target}+0x40`,
        },
        {
          series: `kube_horizontalpodautoscaler_status_target_metric{${metricLabels}}`,
          values: metric.status,
        },
      ];
    }),
  ];
}

test("at-max autoscaler alerts only while load is at or above its scaling target", async () => {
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
  const group = manifest.spec.groups.find((candidate: any) =>
    candidate.rules.some((rule: any) => rule.alert === "OpenGeniHpaAtMaxReplicas"),
  );
  const rule = group.rules.find((candidate: any) => candidate.alert === "OpenGeniHpaAtMaxReplicas");
  expect(rule).toBeDefined();
  // The application and observability charts render separately. The synthetic
  // series below must also make it through the bundled exporter's allowlist.
  const values = Bun.YAML.parse(
    await Bun.file(resolve(import.meta.dir, "../../../observability/values.yaml")).text(),
  ) as any;
  const allowlist = values["kube-prometheus-stack"]["kube-state-metrics"].metricAllowlist;
  const inputs = new Set((rule.expr as string).match(/\bkube_[a-z_]+/g));
  expect(inputs.size).toBeGreaterThan(0);
  for (const metric of inputs) expect(allowlist).toContain(metric);

  const control = "fixture-opengeni-worker-control";
  const turns = "fixture-opengeni-worker-turns";
  const cpu = (status: string) => ({ name: "cpu", type: "utilization", target: 70, status });
  const noAlert = (name: string, input_series: unknown[]) => ({
    name,
    interval: "1m",
    input_series,
    alert_rule_test: [{ eval_time: "30m", alertname: rule.alert, exp_alerts: [] }],
  });
  const firing = (name: string, hpa: string, input_series: unknown[]) => ({
    name,
    interval: "1m",
    input_series,
    alert_rule_test: [
      {
        eval_time: "30m",
        alertname: rule.alert,
        exp_alerts: [
          {
            exp_labels: {
              ...group.labels,
              ...rule.labels,
              namespace: "fixture",
              horizontalpodautoscaler: hpa,
            },
            exp_annotations: expandAlertAnnotations(rule.annotations, {
              value: 4,
              labels: { horizontalpodautoscaler: hpa },
            }),
          },
        ],
      },
    ],
  });
  const tests = [
    firing("sustained saturation at max alerts", control, [
      ...hpaSeries({ hpa: control, current: "1 4+0x40", metrics: [cpu("400 150+0x40")] }),
    ]),
    firing("two saturated exporters give one alert", control, [
      ...hpaSeries({ hpa: control, exporter: "a", current: "4+0x40", metrics: [cpu("70+0x40")] }),
      ...hpaSeries({ hpa: control, exporter: "b", current: "4+0x40", metrics: [cpu("80+0x40")] }),
    ]),
    firing("one complete saturated observation suffices", control, [
      ...hpaSeries({ hpa: control, exporter: "a", current: "4+0x40", metrics: [cpu("70+0x40")] }),
      ...hpaSeries({ hpa: control, exporter: "b", current: "4+0x40", metrics: [cpu("6+0x40")] }),
    ]),
    // At minute 30 the old readings are stale and the new exporter has reported
    // for less than the hold. The autoscaler has been saturated throughout.
    firing("exporter handover keeps the 15-minute clock", control, [
      ...hpaSeries({
        hpa: control,
        exporter: "old",
        current: "4+0x20 stale",
        metrics: [cpu("80+0x20 stale")],
      }),
      ...hpaSeries({
        hpa: control,
        exporter: "new",
        current: "_x18 4+0x22",
        metrics: [cpu("_x18 80+0x22")],
      }),
    ]),
    noAlert("replica ceiling and excess load from different exporters do not combine", [
      ...hpaSeries({ hpa: control, exporter: "a", current: "4+0x40", metrics: [cpu("5+0x40")] }),
      ...hpaSeries({ hpa: control, exporter: "b", current: "3+0x40", metrics: [cpu("90+0x40")] }),
    ]),
    noAlert("the higher reading does not use another exporter's lower target", [
      ...hpaSeries({ hpa: control, exporter: "a", current: "4+0x40", metrics: [cpu("60+0x40")] }),
      ...hpaSeries({
        hpa: control,
        exporter: "b",
        current: "4+0x40",
        metrics: [{ ...cpu("40+0x40"), target: 50 }],
      }),
    ]),
    firing("each container uses its own target", turns, [
      ...hpaSeries({
        hpa: turns,
        current: "4+0x40",
        metrics: [
          { ...cpu("60+0x40"), container: "worker", target: 50 },
          { ...cpu("30+0x40"), container: "sidecar" },
        ],
      }),
    ]),
    noAlert("non-positive targets are not evidence of saturation", [
      ...hpaSeries({
        hpa: control,
        current: "4+0x40",
        metrics: [{ ...cpu("90+0x40"), target: 0 }],
      }),
    ]),
    // A burst saturates for 8 minutes, then the autoscaler holds max through
    // scale-down stabilization with load already gone: nothing to act on.
    noAlert("max held after a burst ends does not alert", [
      ...hpaSeries({ hpa: control, current: "1 4+0x40", metrics: [cpu("400 150+0x7 6+0x33")] }),
    ]),
    // A bounded backfill saturates for 14 minutes and ends before 15.
    noAlert("saturation shorter than the hold does not alert", [
      ...hpaSeries({ hpa: control, current: "1 4+0x40", metrics: [cpu("400 150+0x13 6+0x27")] }),
    ]),
    noAlert("at max far below the CPU target does not alert", [
      ...hpaSeries({ hpa: control, current: "4+0x40", metrics: [cpu("6+0x40")] }),
    ]),
    noAlert("saturated below max still has room to scale", [
      ...hpaSeries({ hpa: control, current: "3+0x40", metrics: [cpu("150+0x40")] }),
    ]),
    // Any one scaling metric at its target means the autoscaler wants more pods.
    firing("a saturated custom metric alerts while CPU is low", turns, [
      ...hpaSeries({
        hpa: turns,
        current: "4+0x40",
        metrics: [
          cpu("10+0x40"),
          { name: "opengeni_turns_inflight", type: "average", target: 8, status: "9+0x40" },
        ],
      }),
    ]),
    // CPU average-value status has no matching target series and must not join.
    noAlert("a status series without a matching target is ignored", [
      ...hpaSeries({ hpa: control, current: "4+0x40", metrics: [cpu("6+0x40")] }),
      {
        series: `kube_horizontalpodautoscaler_status_target_metric{namespace="fixture",horizontalpodautoscaler="${control}",metric_name="cpu",metric_target_type="average"}`,
        values: "1.5+0x40",
      },
    ]),
  ];
  const directory = mkdtempSync(join(tmpdir(), "hpa-at-max-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ ...group, rules: [rule] }] }),
    );
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "1m", tests }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
