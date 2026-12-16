import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

test("one scraped catalog loss warns across pod replacement and expires by event time", async () => {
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
    .find((entry: any) => entry.alert === "OpenGeniToolCatalogLimitReached");
  expect(rule.labels.severity).toBe("warning");
  const scope = { namespace: "fixture", release: "fixture", environment: "production" };
  const trimmed = { reason: "list_byte_limit", outcome: "trimmed" };
  const refused = { reason: "catalog_entry_limit", outcome: "rejected" };
  const sample = (
    pod: string,
    labels: typeof trimmed,
    values: string,
    release = scope.release,
  ) => ({
    series: `opengeni_tool_catalog_limit_last_timestamp_seconds{namespace="fixture",release="${release}",environment="production",pod="${pod}",reason="${labels.reason}",outcome="${labels.outcome}"}`,
    values,
  });
  const check = (minute: number, ...expected: (typeof trimmed)[]) => ({
    eval_time: `${minute}m`,
    alertname: rule.alert,
    exp_alerts: expected.map((labels) => ({
      exp_labels: { ...scope, ...rule.labels, ...labels },
      exp_annotations: expandAlertAnnotations(rule.annotations, {
        value: minute * 60 - (labels === trimmed ? 60 : 120),
        labels,
      }),
    })),
  });
  const tests = [
    {
      interval: "1m",
      input_series: [
        sample("old", trimmed, "_ 60 stale"),
        sample("api", refused, "_ _ 120 120 120 120 120 120 120 120 120 120 120 120"),
        sample("other-api", refused, "_ _ 120 stale"),
        sample("foreign", trimmed, "0+60x14", "other"),
      ],
      alert_rule_test: [
        check(0),
        check(1, trimmed),
        check(4, trimmed, refused),
        check(11, refused),
        check(12),
      ],
    },
  ];
  const cwd = mkdtempSync(join(tmpdir(), "tool-catalog-alert-"));
  try {
    writeFileSync(
      join(cwd, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules: [rule] }] }),
    );
    writeFileSync(
      join(cwd, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "30s", tests }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 180_000);
