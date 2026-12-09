import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

type Dashboard = {
  uid: string;
  panels: Array<{ id: number; title: string; targets?: Array<{ expr: string }> }>;
  templating: { list: Array<{ name: string }> };
};

describe("postgres orchestrator dashboard", () => {
  test("shows the orchestrator's stages, saturation, failures and drain check", async () => {
    const dashboard = JSON.parse(
      await readFile(new URL("./postgres-orchestrator.json", import.meta.url), "utf8"),
    ) as Dashboard;
    expect(dashboard.uid).toBe("opengeni-postgres-orchestrator");
    expect(dashboard.panels.find((panel) => panel.title === "Postgres orchestrator")).toBeDefined();
    const serialized = JSON.stringify(dashboard);
    for (const metric of [
      "opengeni_orchestrator_stage_seconds_bucket",
      "opengeni_orchestrator_due_sessions",
      "opengeni_orchestrator_oldest_due_seconds",
      "opengeni_orchestrator_active_loops",
      "opengeni_orchestrator_parked_sessions",
      "opengeni_orchestrator_events_total",
      "opengeni_orchestrator_listen_connected",
      "opengeni_orchestrator_purge_backlog",
      "opengeni_orchestrator_coordinator_seen_seconds",
      "opengeni_orchestrator_temporal_owned_sessions",
      "opengeni_orchestrator_temporal_owned_work",
      "opengeni_orchestrator_hint_statements_total",
      "opengeni_orchestrator_hints_total",
      "opengeni_orchestrator_postgres_owned_work",
      "opengeni_orchestrator_postgres_overdue_work",
      "opengeni_orchestrator_stuck_work_total",
      "opengeni_orchestrator_stuck_work_persistent",
      "opengeni_orchestrator_stuck_work_oldest_seconds",
      "opengeni_orchestrator_stuck_check_duration_seconds",
      "opengeni_orchestrator_stuck_check_statements",
      "opengeni_orchestrator_engine_not_running",
      "opengeni_orchestrator_unattended_due_sessions",
    ]) {
      expect(serialized).toContain(metric);
    }
    expect(serialized).not.toContain("session_id");
  });

  test("pins every selector to one namespace, environment and release", async () => {
    const dashboard = JSON.parse(
      await readFile(new URL("./postgres-orchestrator.json", import.meta.url), "utf8"),
    ) as Dashboard;
    const names = dashboard.templating.list.map((variable) => variable.name);
    expect(names).toEqual(["datasource", "namespace", "environment", "release"]);
    for (const panel of dashboard.panels) {
      for (const target of panel.targets ?? []) {
        expect(target.expr).toContain(
          'namespace="$namespace",environment="$environment",release="$release"',
        );
      }
    }
  });
});
