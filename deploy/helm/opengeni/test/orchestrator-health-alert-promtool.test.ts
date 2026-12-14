import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// The Postgres orchestrator's health alerts (docs/postgres-orchestrator.md §5):
// overdue work while no stuck-work checker runs, due sessions with no
// coordinator, an engine that does not start, and a LISTEN connection down.

type Input = { series: string; values: string };
const scope = { namespace: "fixture", release: "fixture", environment: "production" };
const selector = `namespace="fixture",release="fixture",environment="production"`;
const OVERDUE = "OpenGeniOrchestratorOverdueWork";
const COORDINATOR = "OpenGeniOrchestratorCoordinatorMissing";
const NOT_RUNNING = "OpenGeniOrchestratorEngineNotRunning";
const LISTEN = "OpenGeniOrchestratorListenDisconnected";

test("orchestrator health alerts fire on their gap only, and overdue work defers to the stuck-work checker", async () => {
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
  const names = [OVERDUE, COORDINATOR, NOT_RUNNING, LISTEN];
  const rules = manifest.spec.groups
    .flatMap((group: any) => group.rules)
    .filter((item: any) => names.includes(item.alert));
  expect(rules.map((rule: any) => rule.alert).sort()).toEqual([...names].sort());
  const rule = (name: string) => rules.find((item: any) => item.alert === name);

  const series = (name: string, labels: string, values: string): Input => ({
    series: `${name}{${selector},${labels}}`,
    values,
  });
  const overdue = (kind: string, values: string) =>
    series("opengeni_orchestrator_postgres_overdue_work", `pod="api-1",kind="${kind}"`, values);
  const checked = (values: string, checkerScope = "schedules+jobs") =>
    series(
      "opengeni_orchestrator_stuck_check_last_success_timestamp_seconds",
      `pod="control-1",scope="${checkerScope}"`,
      values,
    );
  const unattended = (values: string) =>
    series(
      "opengeni_orchestrator_unattended_due_sessions",
      `pod="api-1",task_queue="opengeni"`,
      values,
    );
  const notRunning = (pod: string, values: string) =>
    series("opengeni_orchestrator_engine_not_running", `pod="${pod}"`, values);
  const listen = (pod: string, values: string) =>
    series("opengeni_orchestrator_listen_connected", `pod="${pod}",role="control"`, values);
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

  scenario(
    "a healthy Postgres engine stays silent",
    [
      overdue("jobs", "0x30"),
      overdue("schedules", "0x30"),
      unattended("0x30"),
      notRunning("api-1", "0x30"),
      listen("control-1", "1x30"),
    ],
    names.map((alert) => ({ at: "30m", alert, fires: [] })),
  );
  scenario(
    "overdue jobs with no stuck-work checker page after five minutes",
    [overdue("jobs", "0x5 3x20"), overdue("schedules", "0x25")],
    [
      { at: "9m", alert: OVERDUE, fires: [] },
      { at: "11m", alert: OVERDUE, fires: [expected(OVERDUE, { kind: "jobs" }, 3)] },
    ],
  );
  scenario(
    "overdue jobs while the stuck-work checker runs are left to its alerts",
    [overdue("jobs", "0x5 3x20"), checked("0+60x25")],
    [{ at: "15m", alert: OVERDUE, fires: [] }],
  );
  scenario(
    "a stuck-work checker of sessions only does not silence overdue jobs",
    [overdue("jobs", "0x5 3x20"), checked("0+60x25", "sessions:opengeni")],
    [{ at: "11m", alert: OVERDUE, fires: [expected(OVERDUE, { kind: "jobs" }, 3)] }],
  );
  scenario(
    "due sessions with no coordinator page after five minutes",
    [unattended("0x5 4x20")],
    [
      { at: "9m", alert: COORDINATOR, fires: [] },
      {
        at: "11m",
        alert: COORDINATOR,
        fires: [expected(COORDINATOR, { task_queue: "opengeni" }, 4)],
      },
    ],
  );
  scenario(
    "an engine that does not start warns after ten minutes; a retry that succeeds does not",
    [notRunning("api-1", "0x2 1x20"), notRunning("api-2", "0x2 1x5 0x15")],
    [
      { at: "11m", alert: NOT_RUNNING, fires: [] },
      { at: "13m", alert: NOT_RUNNING, fires: [expected(NOT_RUNNING, { pod: "api-1" }, 1)] },
    ],
  );
  scenario(
    "a LISTEN connection down for ten minutes warns; a brief reconnect does not",
    [listen("control-1", "1x2 0x20"), listen("control-2", "1x2 0x3 1x17")],
    [
      { at: "11m", alert: LISTEN, fires: [] },
      { at: "13m", alert: LISTEN, fires: [expected(LISTEN, { pod: "control-1" }, 0)] },
    ],
  );
  scenario(
    "no orchestrator series (Temporal mode) fires nothing",
    [],
    names.map((alert) => ({ at: "30m", alert, fires: [] })),
  );

  const directory = mkdtempSync(join(tmpdir(), "orchestrator-health-alert-"));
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
