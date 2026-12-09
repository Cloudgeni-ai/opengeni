// The control worker's reaper pass publishes the automations that exist, by
// trigger kind and status, under the production database setup (non-superuser
// owner, FORCE ROW LEVEL SECURITY) as the runtime role. The summary's runtime
// EXECUTE is withheld for one release (1746): until it is granted the gauge is
// absent rather than a false zero.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { bootstrapWorkspace, createDb } from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { refreshIdleSandboxReaperProjections } from "../src/activities/sandbox-lease";

setDefaultTimeout(120_000);
let fixture: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("automation-inventory-gauge");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  fixture = acquired;
  app = createDb(fixture.appUrl, { searchPath: fixture.schema });
}, 180_000);

afterAll(async () => {
  await app?.close();
  await fixture?.release();
}, 60_000);

async function scrape() {
  const observability = createObservability(testSettings(), { component: "worker-control" });
  await refreshIdleSandboxReaperProjections({
    db: app.db,
    settings: testSettings(),
    observability,
    inspectOpenSandboxInventory: async () => {
      throw new Error("OpenSandbox is not configured in this test");
    },
  });
  const metrics = await observability.prometheusMetrics();
  return (kind: string, status: string) => {
    const line = metrics
      .split("\n")
      .find(
        (entry) =>
          entry.startsWith("opengeni_automations{") &&
          entry.includes(`trigger_kind="${kind}"`) &&
          entry.includes(`status="${status}"`),
      );
    return line ? Number(line.slice(line.lastIndexOf(" ") + 1)) : undefined;
  };
}

test("the reaper pass publishes automations by trigger kind and status once granted", async () => {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Automations",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Automations",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const tasks = [
    ["Hourly", { type: "interval", everySeconds: 3600 }, "active", false, false],
    ["Daily", { type: "calendar", hour: 7, minute: 0 }, "paused", false, false],
    ["Once", { type: "once", runAt: "2030-01-01T00:00:00Z" }, "active", false, false],
    ["On push", { type: "manual" }, "active", true, false],
    ["By hand", { type: "manual" }, "active", false, false],
    ["Deleted", { type: "interval", everySeconds: 60 }, "paused", false, true],
  ] as const;
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const [name, schedule, status, event, deleted] of tasks) {
      const id = crypto.randomUUID();
      await tx`insert into scheduled_tasks (id, account_id, workspace_id, name, schedule,
          temporal_schedule_id, agent_config, execution_digest, status, deleted_at)
        values (${id}::uuid, ${grant.accountId}::uuid, ${grant.workspaceId!}::uuid, ${name},
          ${tx.json(schedule)}, ${`schedule-${id}`}, '{}', ${"0".repeat(64)}, ${status},
          ${deleted ? new Date() : null})`;
      if (event) {
        await tx`insert into scheduled_task_event_settings (task_id, account_id, workspace_id)
          values (${id}::uuid, ${grant.accountId}::uuid, ${grant.workspaceId!}::uuid)`;
      }
    }
  });

  const withheld = await scrape();
  expect(withheld("clock", "active")).toBeUndefined();

  await fixture.admin.unsafe(
    `grant execute on function opengeni_private.summarize_automation_inventory_v1() to opengeni_app`,
  );
  const sample = await scrape();
  expect(sample("clock", "active")).toBe(1);
  expect(sample("clock", "paused")).toBe(1);
  expect(sample("once", "active")).toBe(1);
  expect(sample("event", "active")).toBe(1);
  expect(sample("manual", "active")).toBe(1);
  expect(sample("once", "paused")).toBe(0);
  expect(sample("event", "paused")).toBe(0);
  expect(sample("manual", "paused")).toBe(0);
});
