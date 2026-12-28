import { getTableColumns, sql } from "drizzle-orm";
import { type Database, withWorkspaceRls } from "../database";
import * as schema from "../schema";
import { type EnrollmentRecord, mapEnrollment } from "./enrollment-rows";
import { enrollmentRenewal } from "./enrollments";
import { latestMetricsWrite, type MachineMetricsSample, seriesMetricsWrite } from "./metrics";

type EnrollmentColumn = keyof typeof schema.enrollments.$inferSelect;

export type QuietMachineReport = {
  /** False when another process holds the connection now: nothing was stored. */
  renewed: boolean;
  enrollment: EnrollmentRecord | null;
  /** The browser inventory is the stored one and was marked as seen. Otherwise
   * it still has to go through `reconcileAttachedBrowserInventory`. */
  inventoryCurrent: boolean;
  /** The metrics were stored; false only without a sample or a renewal. */
  metricsStored: boolean;
};

/**
 * Everything the regular report of a connected machine or sandbox stores when
 * no Chrome profile is attached and none was before: the renewed connection,
 * the unchanged browser inventory's time and the metrics. One statement in one
 * transaction instead of three transactions, because every connected machine
 * and running sandbox reports every few seconds.
 *
 * The renewal has the fence of `renewEnrollmentConnection`, and the rest is
 * stored only with it. An inventory that is new, changed or older than the
 * stored one, or whose stored profiles still count as connected, is left alone
 * for `reconcileAttachedBrowserInventory`, which locks the enrollment and
 * decides. The statement fails as a whole: a caller that must keep a machine
 * connected whatever its sample holds renews by itself after an error.
 */
export async function recordQuietMachineReport(
  db: Database,
  input: {
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    leaseMs: number;
    /** An inventory without profiles and without ended connections. */
    emptyInventory: { bridgeGeneration: string; revision: number } | null;
    sample: MachineMetricsSample | null;
  },
): Promise<QuietMachineReport> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const { heartbeatClock, renewal } = enrollmentRenewal(scopedDb, input);
    const renewed = scopedDb.$with("renewed").as(renewal(scopedDb));
    const inventories = schema.attachedBrowserInventories;
    const devices = schema.attachedBrowserDevices;
    const none = sql`select null::uuid as enrollment_id where false`;
    const inventory = scopedDb.$with("inventory", { enrollmentId: sql<string>`enrollment_id` }).as(
      input.emptyInventory
        ? sql`update ${inventories}
            set observed_at = greatest(${inventories.observedAt}, ${heartbeatClock.now})
            from ${renewed}, ${heartbeatClock}
            where ${inventories.workspaceId} = ${renewed.workspaceId}
              and ${inventories.enrollmentId} = ${renewed.id}
              and ${inventories.bridgeGeneration} = ${input.emptyInventory.bridgeGeneration}
              and ${inventories.revision} = ${input.emptyInventory.revision}
              and not exists (
                select 1 from ${devices}
                where ${devices.workspaceId} = ${renewed.workspaceId}
                  and ${devices.enrollmentId} = ${renewed.id}
                  and ${devices.disconnectedAt} is null
              )
            returning ${inventories.enrollmentId}`
        : none,
    );
    const latest = scopedDb
      .$with("latest", { enrollmentId: sql<string>`enrollment_id` })
      .as(input.sample ? latestMetricsWrite(sql`${renewed}`, input.sample) : none);
    const series = scopedDb
      .$with("series", { enrollmentId: sql<string>`enrollment_id` })
      .as(input.sample ? seriesMetricsWrite(sql`${renewed}`, input.sample) : none);
    const columns = Object.keys(getTableColumns(schema.enrollments)) as EnrollmentColumn[];
    const renewedColumns = Object.fromEntries(columns.map((name) => [name, renewed[name]])) as Pick<
      typeof renewed,
      EnrollmentColumn
    >;
    const [row] = await scopedDb
      .with(heartbeatClock, renewed, inventory, latest, series)
      .select({
        enrollment: renewedColumns,
        inventoryCurrent: sql<boolean>`exists (select 1 from ${inventory})`,
        metricsStored: sql<boolean>`exists (select 1 from ${latest})`,
      })
      .from(renewed);
    if (!row) {
      return { renewed: false, enrollment: null, inventoryCurrent: false, metricsStored: false };
    }
    return {
      renewed: true,
      enrollment: mapEnrollment(row.enrollment),
      inventoryCurrent: row.inventoryCurrent,
      metricsStored: row.metricsStored,
    };
  });
}
