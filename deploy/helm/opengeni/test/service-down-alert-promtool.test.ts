import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// A Service's endpoints include pods that are not ready yet, so a rollout pod
// stuck pulling its image is a scrape target with up == 0 while the old pod
// keeps serving. Only a service with no answering target is down.
test("service down pages only when no target of the service answers", async () => {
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
    candidate.rules.some((rule: any) => rule.alert === "OpenGeniServiceDown"),
  );
  const rule = group.rules.find((candidate: any) => candidate.alert === "OpenGeniServiceDown");
  expect(rule).toBeDefined();
  const control = "fixture-opengeni-worker-control";
  const api = "fixture-opengeni-api";
  const up = (job: string, instance: string, values: string) => ({
    series: `up{namespace="fixture",release="fixture",job="${job}",instance="${instance}"}`,
    values,
  });
  const fired = (job: string) => ({
    exp_labels: { ...group.labels, ...rule.labels, namespace: "fixture", release: "fixture", job },
    exp_annotations: expandAlertAnnotations(rule.annotations, { value: 0, labels: { job } }),
  });
  const tests = [
    {
      name: "a not-ready rollout pod beside a serving pod does not page",
      interval: "1m",
      input_series: [
        up(control, "10.0.0.1:8001", "1+0x30"),
        up(control, "10.0.0.2:8001", "_x2 0+0x28"),
      ],
      alert_rule_test: [{ eval_time: "25m", alertname: rule.alert, exp_alerts: [] }],
    },
    {
      name: "a service with every target down pages once, beside a healthy service",
      interval: "1m",
      input_series: [
        up(control, "10.0.0.1:8001", "1+0x4 0+0x25"),
        up(control, "10.0.0.2:8001", "_x2 0+0x27"),
        up(api, "10.0.0.3:8000", "1+0x30"),
      ],
      alert_rule_test: [
        { eval_time: "8m", alertname: rule.alert, exp_alerts: [] },
        { eval_time: "15m", alertname: rule.alert, exp_alerts: [fired(control)] },
      ],
    },
  ];
  const directory = mkdtempSync(join(tmpdir(), "service-down-alert-"));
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
