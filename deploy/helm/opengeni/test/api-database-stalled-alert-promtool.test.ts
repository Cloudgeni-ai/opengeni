import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

async function renderRules() {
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
  return { promtool, groups: manifest.spec.groups as any[] };
}

function expectRulesPass(promtool: string, groups: unknown[], options: object) {
  const directory = mkdtempSync(join(tmpdir(), "api-database-stalled-alert-"));
  try {
    writeFileSync(join(directory, "rules.yaml"), Bun.YAML.stringify({ groups }));
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "1m", ...options }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// /metrics answers while the request pool is stuck, so OpenGeniServiceDown no
// longer sees that outage. This alert does, and stays as quiet as that one
// while any API pod still works.
test("API database reads stalled pages only when every API pod is stuck", async () => {
  const { promtool, groups } = await renderRules();
  const alertname = "OpenGeniApiDatabaseReadsStalled";
  const group = groups.find((candidate: any) =>
    candidate.rules.some((rule: any) => rule.alert === alertname),
  );
  const rule = group.rules.find((candidate: any) => candidate.alert === alertname);
  const labels = (pod: string) =>
    `namespace="fixture",release="fixture",environment="${group.labels.environment}",component="api",pod="${pod}"`;
  // One sample a minute, stamped with the time of the previous one.
  const refreshed = (pod: string, values: string) => ({
    series: `opengeni_automation_runs_refreshed_timestamp_seconds{${labels(pod)}}`,
    values,
  });
  const waiting = (pod: string, values: string) => ({
    series: `opengeni_database_pool_transactions_waiting{${labels(pod)},pool="api"}`,
    values,
  });
  const fresh = "0+60x40";
  const admitted = (pod: string, values: string) => ({
    series: `opengeni_database_pool_transaction_admission_seconds_count{${labels(pod)},pool="api",outcome="completed"}`,
    values,
  });
  const stuckAt10 = "0+60x10 600+0x29";
  const waitingFrom10 = "0+0x10 20+5x29";
  const quiet = (minutes: number) => ({ eval_time: `${minutes}m`, alertname, exp_alerts: [] });
  const fired = {
    exp_labels: { ...group.labels, ...rule.labels, namespace: "fixture", release: "fixture" },
    exp_annotations: expandAlertAnnotations(rule.annotations, { value: 0, labels: {} }),
  };
  const tests = [
    {
      name: "every pod stuck pages, and stops once one pod reads again",
      interval: "1m",
      input_series: [
        refreshed("api-a", "0+60x10 600+0x9 1200+60x20"),
        waiting("api-a", "0+0x10 20+5x9 0+0x20"),
        refreshed("api-b", stuckAt10),
        waiting("api-b", waitingFrom10),
        // Requests were admitted until the pods got stuck.
        admitted("api-a", "0+50x10 500+0x9 500+50x20"),
        admitted("api-b", "0+50x10 500+0x29"),
      ],
      alert_rule_test: [quiet(15), { eval_time: "18m", alertname, exp_alerts: [fired] }, quiet(22)],
    },
    {
      // After a failover, each pod's count read can hang on an old connection.
      name: "a count read stuck on every pod while requests are served does not page",
      interval: "1m",
      input_series: [
        refreshed("api-a", stuckAt10),
        waiting("api-a", "0+0x10 1+0x29"),
        refreshed("api-b", stuckAt10),
        waiting("api-b", "0+0x10 1+0x29"),
        admitted("api-a", "0+50x10 500+0x2 550+50x27"),
        admitted("api-b", "0+50x10 500+0x29"),
      ],
      alert_rule_test: [quiet(18), quiet(35)],
    },
    {
      name: "one stuck pod beside a working one does not page",
      interval: "1m",
      input_series: [
        refreshed("api-a", fresh),
        waiting("api-a", "3+0x40"),
        refreshed("api-b", stuckAt10),
        waiting("api-b", waitingFrom10),
      ],
      alert_rule_test: [quiet(18), quiet(35)],
    },
    {
      name: "a count query that fails while requests are served does not page",
      interval: "1m",
      input_series: [
        refreshed("api-a", stuckAt10),
        waiting("api-a", "0 2 0 1 0 0 3 0 1 0 0 2 0 1 0 0 1 0 0 2 0 1 0 0 1 0 0 1 0 0 1 0 0 1 0"),
      ],
      alert_rule_test: [quiet(18), quiet(30)],
    },
    {
      name: "a busy pool that keeps reading does not page",
      interval: "1m",
      input_series: [refreshed("api-a", fresh), waiting("api-a", "30+0x40")],
      alert_rule_test: [quiet(18), quiet(35)],
    },
  ];
  expectRulesPass(promtool, [{ ...group, rules: [rule] }], { tests });
}, 180_000);

// A replica that can't read the database repeats its last counts. Those must
// neither look like a ramp when they catch up nor hide one from the others.
test("old automation counts neither fake nor hide a runs ramp", async () => {
  const { promtool, groups } = await renderRules();
  const alertname = "OpenGeniAutomationRunsRamp";
  const selected = groups
    .map((group) => ({
      ...group,
      rules: group.rules.filter(
        (rule: any) =>
          rule.record?.startsWith("opengeni:automation_runs:") || rule.alert === alertname,
      ),
    }))
    .filter((group) => group.rules.length);
  const rule = selected.flatMap((group) => group.rules).find((each: any) => each.alert);
  const scope = { environment: "production", namespace: "fixture", release: "fixture" };
  const labels = 'environment="production",namespace="fixture",release="fixture"';
  const runs = (pod: string, values: string) => ({
    series: `opengeni_automation_runs_total{${labels},outcome="ok",trigger_kind="event",pod="${pod}"}`,
    values,
  });
  const refreshed = (pod: string, values: string) => ({
    series: `opengeni_automation_runs_refreshed_timestamp_seconds{${labels},pod="${pod}"}`,
    values,
  });
  const quiet = (eval_time: string) => ({ eval_time, alertname, exp_alerts: [] });
  expectRulesPass(promtool, selected, {
    fuzzy_compare: true,
    tests: [
      {
        // A steady 1 run a minute, but from 24h to 29h the only replica
        // repeats its last reading, then catches up on five hours of runs.
        name: "counts that stood still and caught up are not a ramp",
        interval: "1m",
        input_series: [
          runs("api-a", "0+1x1440 1440+0x299 1741+1x120"),
          refreshed("api-a", "0+60x1440 86400+0x299 104460+60x120"),
        ],
        promql_expr_test: [
          { eval_time: "26h", expr: "opengeni:automation_runs:deployment_total", exp_samples: [] },
        ],
        alert_rule_test: [quiet("26h"), quiet("29h30m")],
      },
      {
        // api-b runs a release without the timestamp.
        name: "a stuck replica does not hide a ramp the others see",
        interval: "1m",
        input_series: [
          runs("api-a", "0+1x1440 1440+0x120"),
          refreshed("api-a", "0+60x1440 86400+0x120"),
          runs("api-b", "0+1x1440 1450+10x120"),
        ],
        alert_rule_test: [
          {
            eval_time: "25h50m",
            alertname,
            exp_alerts: [
              {
                exp_labels: { ...scope, ...rule.labels },
                exp_annotations: expandAlertAnnotations(rule.annotations, { value: 600 }),
              },
            ],
          },
        ],
      },
    ],
  });
}, 180_000);
