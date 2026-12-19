import { expect, test } from "bun:test";
import { bootstrapWorkspace, createDb } from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { internalMaintenanceCadences } from "../src/internal-maintenance";
import { startMaintenanceCadences } from "../src/maintenance-cadence";

test("the Spend cadence folds as the provisioned runtime and idles after a role rollback", async () => {
  const shared = await acquireSharedTestDatabase("spend-cadence");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  const client = createDb(shared.appUrl);
  try {
    const settings = testSettings();
    const observability = createObservability(settings, { component: "worker-control" });
    const job = "insights-usage-charge-fold";
    const cadences = await internalMaintenanceCadences({
      settings,
      observability,
      db: client.db,
      jobs: [job],
      workflow: {
        start: async () => {
          throw new Error("unexpected workflow");
        },
      } as never,
    });
    const runner = startMaintenanceCadences({ cadences, observability, autoStart: false });
    try {
      const id = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "spend",
        accountExternalId: id,
        accountName: "Spend",
        workspaceExternalSource: "spend",
        workspaceExternalId: id,
        workspaceName: "Spend",
        subjectId: `user:${id}`,
      });
      const { accountId, workspaceId } = access.workspaceGrants[0]!;
      const insert = async () => {
        await shared.admin`insert into credit_ledger_entries
          (account_id,workspace_id,type,amount_micros,source_type,source_id,idempotency_key,occurred_at,metadata)
          values (${accountId},${workspaceId},'model_usage_debit',-21,'model_response',gen_random_uuid()::text,
            gen_random_uuid()::text,now(),'{}')`;
      };
      const pending = async () =>
        (
          await shared.admin`select count(*)::int as n from
        opengeni_private.insights_usage_charge_pending where account_id=${accountId}`
        )[0]!.n;
      // As for a workspace present at 1972: folding alone must not set ready.
      await shared.admin`insert into opengeni_private.insights_usage_charge_rollup_scopes
        (account_id,workspace_id) values (${accountId},${workspaceId})`;
      await insert();
      expect(await pending()).toBe(1);
      expect(await runner.tick(job)).toBe("started");
      expect(await pending()).toBe(0);
      const [scope] =
        await shared.admin`select ready from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id=${accountId} and workspace_id=${workspaceId}`;
      expect(scope?.ready).toBe(true);
      // Isolated database: the previous provisioner re-withholds EXECUTE.
      await shared.admin`revoke execute on function opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean) from opengeni_app`;
      await insert();
      expect(await runner.tick(job)).toBe("idle");
      expect(await pending()).toBe(1);
    } finally {
      await runner.close();
    }
  } finally {
    await client.close();
    await shared.release();
  }
}, 180_000);
