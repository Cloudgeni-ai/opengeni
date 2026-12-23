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

const turns = (outcome: string, perMinute: number): Input => ({
  series: `opengeni_turns_total{${base},outcome="${outcome}",failure_origin="none"}`,
  values: `0+${perMinute}x60`,
});
const recoveries = (cause: string, perMinute: number): Input => ({
  series: `opengeni_turn_recoveries_total{${base},cause="${cause}"}`,
  values: `0+${perMinute}x60`,
});
const attaches = (mode: string, outcome: string, reason: string, perMinute: number): Input => ({
  series: `opengeni_interaction_operations_total{${base},component="api",resource="browser",operation="attach",mode="${mode}",outcome="${outcome}",reason="${reason}"}`,
  values: `0+${perMinute}x60`,
});

test("waits for capacity and refused programs page nobody; real faults beside them still do", async () => {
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
  const retries = named("OpenGeniTurnRecoveryRatioHigh");
  const handoff = named("OpenGeniHandoffAttachRefused");
  const operations = named("OpenGeniInteractionOperationFailureRatio");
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

  scenario(
    "every turn waiting for capacity is not a retry storm",
    retries,
    [turns("waiting_capacity", 10), turns("completed", 1)],
    false,
  );
  scenario(
    "sandbox retries during a capacity outage still page, undiluted",
    retries,
    [
      turns("waiting_capacity", 100),
      turns("recovering", 2),
      turns("completed", 2),
      recoveries("sandbox", 2),
    ],
    0.5,
  );
  const browser = { resource: "browser" };
  scenario(
    "a program refused while attaching does not read as people who cannot join",
    handoff,
    [attaches("automated", "failed", "conflict", 1), attaches("human", "completed", "none", 1)],
    false,
  );
  scenario(
    "a browser that moved to a new controller is not a refusal",
    handoff,
    [attaches("human", "stale", "controller_stale", 1)],
    false,
  );
  scenario(
    "people refused beside a busy program still page",
    handoff,
    [
      attaches("automated", "completed", "none", 100),
      attaches("human", "denied", "permission_denied", 1),
      attaches("human", "completed", "none", 1),
    ],
    0.5,
    browser,
  );
  scenario(
    "a program's refusals leave the operation failure ratio",
    operations,
    [attaches("automated", "failed", "conflict", 2)],
    false,
  );
  scenario(
    "people's failed attachments stay in it",
    operations,
    [attaches("human", "failed", "unavailable", 1), attaches("human", "completed", "none", 1)],
    0.5,
    { ...browser, operation: "attach" },
  );

  const directory = mkdtempSync(join(tmpdir(), "wait-and-refusal-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({
        groups: [{ name: "fixture", labels: scope, rules: [retries, handoff, operations] }],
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
