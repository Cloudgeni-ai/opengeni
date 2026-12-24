import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

const scope = { namespace: "fixture", release: "fixture", environment: "production" };
const base = 'namespace="fixture",release="fixture",environment="production"';
type Input = { series: string; values: string };

const gauge = (name: string, values: string): Input => ({
  series: `opengeni_usage_allowance_${name}{${base},component="worker-control"}`,
  values,
});
// Prometheus 2 stores the 10-second bucket as le="10", Prometheus 3 as le="10.0".
const passes = (perMinute: number, slowPerMinute: number, bound: string): Input[] => [
  {
    series: `opengeni_usage_allowance_fold_duration_seconds_count{${base}}`,
    values: `0+${perMinute}x60`,
  },
  {
    series: `opengeni_usage_allowance_fold_duration_seconds_bucket{${base},le="${bound}"}`,
    values: `0+${perMinute - slowPerMinute}x60`,
  },
];

test("allowance alerts fire on a wrong balance, a stalled check, old waiting usage and slow passes", async () => {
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
  const rules = manifest.spec.groups.flatMap((group: any) => group.rules);
  const named = (alert: string) => rules.find((rule: any) => rule.alert === alert);
  const drift = named("OpenGeniUsageAllowanceDrift");
  const stalled = named("OpenGeniUsageAllowanceCheckStalled");
  const old = named("OpenGeniUsageAllowanceQueueOld");
  const slow = named("OpenGeniUsageAllowanceFoldSlow");
  const tests: any[] = [];
  function scenario(
    name: string,
    rule: any,
    input_series: Input[],
    fires: number | false,
    labels: Record<string, string> = {},
  ): void {
    const alert = {
      exp_labels: { ...scope, ...rule.labels, ...labels },
      exp_annotations: expandAlertAnnotations(rule.annotations, { value: Number(fires), labels }),
    };
    tests.push({
      name,
      interval: "1m",
      input_series,
      alert_rule_test: [
        { eval_time: "45m", alertname: rule.alert, exp_alerts: fires === false ? [] : [alert] },
      ],
    });
  }

  scenario("right balances", drift, [gauge("drifted_workspaces", "0x60")], false);
  scenario("one wrong balance", drift, [gauge("drifted_workspaces", "1x60")], 1);
  scenario("no check yet, before the grant", stalled, [], false);
  scenario("hourly rounds", stalled, [gauge("balance_round_age_seconds", "4000x60")], false);
  scenario(
    "no round for three hours",
    stalled,
    [gauge("balance_round_age_seconds", "10860x60")],
    10860,
  );
  scenario("usage waiting seconds", old, [gauge("oldest_pending_seconds", "20x60")], false);
  scenario("usage waiting for minutes", old, [gauge("oldest_pending_seconds", "600x60")], 600);
  for (const bound of ["10", "10.0"]) {
    scenario(`fast passes, le="${bound}"`, slow, passes(60, 0, bound), false);
    scenario(`one slow pass in a while, le="${bound}"`, slow, passes(60, 0.05, bound), false);
    scenario(`passes of more than 10 seconds, le="${bound}"`, slow, passes(10, 2, bound), 60);
  }

  const directory = mkdtempSync(join(tmpdir(), "usage-allowance-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({
        groups: [{ name: "fixture", labels: scope, rules: [drift, stalled, old, slow] }],
      }),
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
