import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// The Postgres orchestrator's stuck-work alerts (docs/postgres-orchestrator.md,
// "Stuck work"): any repair warns, items that stay stuck across checks page,
// and a checker that stopped reporting warns.

type Input = { series: string; values: string };
const scope = { namespace: "fixture", release: "fixture", environment: "production" };
const selector = `namespace="fixture",release="fixture",environment="production"`;
const REPAIRED = "OpenGeniOrchestratorStuckWorkRepaired";
const PERSISTENT = "OpenGeniOrchestratorStuckWorkPersistent";
const STALE = "OpenGeniOrchestratorStuckCheckStale";

test("stuck-work alerts fire on repairs and persistent items, never on a quiet checker", async () => {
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
    .filter((item: any) => [REPAIRED, PERSISTENT, STALE].includes(item.alert));
  expect(rules.map((rule: any) => rule.alert).sort()).toEqual([STALE, PERSISTENT, REPAIRED]);
  const rule = (name: string) => rules.find((item: any) => item.alert === name);

  const total = (kind: string, action: string, values: string, instance = "a"): Input => ({
    series: `opengeni_orchestrator_stuck_work_total{${selector},instance="${instance}",kind="${kind}",action="${action}"}`,
    values,
  });
  const persistent = (kind: string, values: string, instance = "a"): Input => ({
    series: `opengeni_orchestrator_stuck_work_persistent{${selector},instance="${instance}",kind="${kind}"}`,
    values,
  });
  const lastSuccess = (checkScope: string, values: string, instance = "a"): Input => ({
    series: `opengeni_orchestrator_stuck_check_last_success_timestamp_seconds{${selector},instance="${instance}",scope="${checkScope}"}`,
    values,
  });
  const expected = (name: string, labels: Record<string, string>, value: number) => ({
    exp_labels: { ...scope, ...rule(name).labels, ...labels },
    exp_annotations: expandAlertAnnotations(rule(name).annotations, { value, labels }),
  });

  const cases: any[] = [];
  const scenario = (
    name: string,
    inputs: Input[],
    checks: Array<{ at: string; alert: string; fires: any[] }>,
  ) =>
    cases.push({
      name,
      interval: "1m",
      input_series: inputs,
      alert_rule_test: checks.map((check) => ({
        eval_time: check.at,
        alertname: check.alert,
        exp_alerts: check.fires,
      })),
    });

  // A checker that runs every minute and finds nothing; the counters start
  // at 0 (pre-initialized), so nothing fires.
  scenario(
    "a healthy checker stays silent",
    [
      total("session_due_unclaimed", "hint", "0x40"),
      total("job_overdue", "none", "0x40"),
      persistent("session_due_unclaimed", "0x40"),
      lastSuccess("jobs", "0+60x40"),
    ],
    [
      { at: "30m", alert: REPAIRED, fires: [] },
      { at: "30m", alert: PERSISTENT, fires: [] },
      { at: "30m", alert: STALE, fires: [] },
    ],
  );
  // One repair warns at once and clears after the 15-minute window.
  const repairedLabels = { kind: "session_due_unclaimed", action: "hint" };
  scenario(
    "a single repair warns, then clears",
    [total("session_due_unclaimed", "hint", "0x10 1x40"), lastSuccess("jobs", "0+60x50")],
    [
      { at: "9m", alert: REPAIRED, fires: [] },
      { at: "12m", alert: REPAIRED, fires: [expected(REPAIRED, repairedLabels, 1)] },
      { at: "40m", alert: REPAIRED, fires: [] },
    ],
  );
  // A case the checker could not repair is only logged until it persists.
  scenario(
    "an unrepaired case does not warn as a repair",
    [total("job_overdue", "none", "0x10 1x20")],
    [{ at: "15m", alert: REPAIRED, fires: [] }],
  );
  // A persistent item seen at one or two checks (a repair that clears it at
  // the next) does not page; three minutes of persistent items do. Another
  // process that lost the election reports 0 for the kind.
  scenario(
    "a briefly persistent item does not page",
    [persistent("job_overdue", "0x5 1x2 0x20"), persistent("job_overdue", "0x30", "b")],
    [{ at: "8m", alert: PERSISTENT, fires: [] }],
  );
  scenario(
    "items stuck across checks page",
    [persistent("job_overdue", "0x5 2x20"), persistent("job_overdue", "0x30", "b")],
    [
      { at: "7m", alert: PERSISTENT, fires: [] },
      { at: "10m", alert: PERSISTENT, fires: [expected(PERSISTENT, { kind: "job_overdue" }, 2)] },
    ],
  );
  // The checker stops reporting (every process): warn after five minutes of
  // a five-minute gap. One process still reporting keeps it quiet.
  scenario(
    "a checker that stopped reporting warns",
    [lastSuccess("jobs", "0+60x10 600x30")],
    [
      { at: "14m", alert: STALE, fires: [] },
      { at: "25m", alert: STALE, fires: [expected(STALE, { scope: "jobs" }, 900)] },
    ],
  );
  scenario(
    "one process still checking keeps the checker fresh",
    [lastSuccess("jobs", "0+60x10 600x30"), lastSuccess("jobs", "0+60x40", "b")],
    [{ at: "25m", alert: STALE, fires: [] }],
  );
  scenario(
    "no checker series (Temporal mode) fires nothing",
    [],
    [
      { at: "30m", alert: REPAIRED, fires: [] },
      { at: "30m", alert: PERSISTENT, fires: [] },
      { at: "30m", alert: STALE, fires: [] },
    ],
  );

  const directory = mkdtempSync(join(tmpdir(), "orchestrator-stuck-work-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules }] }),
    );
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "1m", tests: cases }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
