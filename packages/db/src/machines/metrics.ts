import { and, asc, eq, gte, sql, type SQL } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "../database";

// ---- per-machine metrics (§10.7) ------------------------------------------

// The sampled signal set the agent piggybacks on the heartbeat. Every field is
// optional (a platform/sample may not provide it — no GPU, headless, etc.).
export type MachineMetricsSample = {
  cpuPercent?: number | null;
  load1?: number | null;
  load5?: number | null;
  load15?: number | null;
  memUsedBytes?: number | null;
  memTotalBytes?: number | null;
  diskUsedBytes?: number | null;
  diskTotalBytes?: number | null;
  gpuUtilPercent?: number | null;
  gpuMemUsedBytes?: number | null;
  gpuMemTotalBytes?: number | null;
  contention?: number | null;
  sampledAt: Date;
};

function metricColumns(sample: MachineMetricsSample) {
  return {
    cpuPercent: sample.cpuPercent ?? null,
    load1: sample.load1 ?? null,
    load5: sample.load5 ?? null,
    load15: sample.load15 ?? null,
    memUsedBytes: sample.memUsedBytes ?? null,
    memTotalBytes: sample.memTotalBytes ?? null,
    diskUsedBytes: sample.diskUsedBytes ?? null,
    diskTotalBytes: sample.diskTotalBytes ?? null,
    gpuUtilPercent: sample.gpuUtilPercent ?? null,
    gpuMemUsedBytes: sample.gpuMemUsedBytes ?? null,
    gpuMemTotalBytes: sample.gpuMemTotalBytes ?? null,
    contention: sample.contention ?? null,
    sampledAt: sample.sampledAt,
  };
}

// The target spacing between series rows: the agent heartbeats ~every 5s, but we
// downsample the long-term history to ~1/min. A new series row is
// appended only when >= this much time has elapsed since the last one.
export const MACHINE_METRICS_SERIES_INTERVAL_MS = 60_000;

type MetricColumn = keyof ReturnType<typeof metricColumns>;

/** The sample as column names and typed values, for both metrics tables. */
function metricLists(sample: MachineMetricsSample) {
  const table = schema.machineMetricsLatest;
  const entries = Object.entries(metricColumns(sample)) as [MetricColumn, Date | number | null][];
  const names = entries.map(([key]) => sql.identifier(table[key].name));
  return {
    names: sql.join(names, sql`, `),
    values: sql.join(
      entries.map(
        ([key, value]) =>
          sql`${value instanceof Date ? value.toISOString() : value}::${sql.raw(table[key].getSQLType())}`,
      ),
      sql`, `,
    ),
    fromExcluded: sql.join(
      names.map((name) => sql`${name} = excluded.${name}`),
      sql`, `,
    ),
  };
}

/** UPSERT the "now" row of the machine `source` yields as id, account_id and
 * workspace_id. A source without a row writes nothing. */
export function latestMetricsWrite(source: SQL, sample: MachineMetricsSample): SQL {
  const { names, values, fromExcluded } = metricLists(sample);
  return sql`insert into ${schema.machineMetricsLatest}
      (enrollment_id, account_id, workspace_id, ${names}, updated_at)
    select id, account_id, workspace_id, ${values}, clock_timestamp() from ${source} machine
    on conflict (enrollment_id) do update set ${fromExcluded}, updated_at = excluded.updated_at
    returning enrollment_id`;
}

/** APPEND the sample to the machine's history unless a row less than the
 * interval older than it, or a newer one, is there already. */
export function seriesMetricsWrite(
  source: SQL,
  sample: MachineMetricsSample,
  intervalMs = MACHINE_METRICS_SERIES_INTERVAL_MS,
): SQL {
  const { names, values } = metricLists(sample);
  const spacedSince = new Date(sample.sampledAt.getTime() - intervalMs).toISOString();
  return sql`insert into ${schema.machineMetricsSeries}
      (enrollment_id, account_id, workspace_id, ${names})
    select id, account_id, workspace_id, ${values} from ${source} machine
    where not exists (
      select 1 from ${schema.machineMetricsSeries} prior
      where prior.enrollment_id = machine.id
        and prior.sampled_at > ${spacedSince}::timestamptz
    )
    returning enrollment_id`;
}

/**
 * Ingest ONE sampled metrics point for an enrollment (the M10 ingestion seam):
 *   1. UPSERT machine_metrics_latest (the "now" row, one per enrollment) — always.
 *   2. APPEND a machine_metrics_series row only when >= ~1/min has elapsed since
 *      the last series row (downsample) — so the 5s heartbeat cadence does not
 *      flood the history table.
 * Both happen under the same RLS context. Returns whether a series row was
 * appended (the downsample decision) so the caller / tests can assert the ~1/min
 * spacing. A null/absent `sampledAt` on the prior row treats it as "no prior" →
 * append.
 */
export async function ingestMachineMetricsSample(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    sample: MachineMetricsSample;
    /** Override the downsample interval (tests). Defaults to ~1/min. */
    seriesIntervalMs?: number;
  },
): Promise<{ latestUpserted: true; seriesAppended: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const source = sql`(select ${input.enrollmentId}::uuid as id,
        ${input.accountId}::uuid as account_id, ${input.workspaceId}::uuid as workspace_id)`;
      const [stored] = await rawRows<{ appended: boolean }>(
        scopedDb,
        sql`with latest as (${latestMetricsWrite(source, input.sample)}),
          series as (${seriesMetricsWrite(source, input.sample, input.seriesIntervalMs)})
          select exists (select 1 from series) as appended from latest`,
      );
      return { latestUpserted: true, seriesAppended: stored?.appended === true };
    },
  );
}

// The mapped read shape of a stored metrics sample (latest or a series point).
// numeric columns come back as strings from postgres-js; map them to numbers (or
// null when never reported). The byte columns are bigint(mode:"number").
export type MachineMetricsRow = {
  enrollmentId: string;
  cpuPercent: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
  gpuUtilPercent: number | null;
  gpuMemUsedBytes: number | null;
  gpuMemTotalBytes: number | null;
  contention: number | null;
  sampledAt: string;
};

function numericOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function mapMetricsRow(row: {
  enrollmentId: string;
  cpuPercent: number | string | null;
  load1: number | string | null;
  load5: number | string | null;
  load15: number | string | null;
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
  gpuUtilPercent: number | string | null;
  gpuMemUsedBytes: number | null;
  gpuMemTotalBytes: number | null;
  contention: number | string | null;
  sampledAt: Date;
}): MachineMetricsRow {
  return {
    enrollmentId: row.enrollmentId,
    cpuPercent: numericOrNull(row.cpuPercent),
    load1: numericOrNull(row.load1),
    load5: numericOrNull(row.load5),
    load15: numericOrNull(row.load15),
    memUsedBytes: row.memUsedBytes ?? null,
    memTotalBytes: row.memTotalBytes ?? null,
    diskUsedBytes: row.diskUsedBytes ?? null,
    diskTotalBytes: row.diskTotalBytes ?? null,
    gpuUtilPercent: numericOrNull(row.gpuUtilPercent),
    gpuMemUsedBytes: row.gpuMemUsedBytes ?? null,
    gpuMemTotalBytes: row.gpuMemTotalBytes ?? null,
    contention: numericOrNull(row.contention),
    sampledAt: row.sampledAt.toISOString(),
  };
}

// Read the latest sample for EVERY enrollment in a workspace, keyed by
// enrollmentId — the Machines list joins this onto the fleet entries with ONE
// query rather than N per-machine reads.
export async function readMachineMetricsLatestForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<Map<string, MachineMetricsRow>> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.machineMetricsLatest)
      .where(eq(schema.machineMetricsLatest.workspaceId, workspaceId));
    const byEnrollment = new Map<string, MachineMetricsRow>();
    for (const row of rows) {
      byEnrollment.set(row.enrollmentId, mapMetricsRow(row));
    }
    return byEnrollment;
  });
}

// Read the downsampled series for ONE enrollment over a time window (the
// dashboard time-range read). `sinceMs` bounds the window (e.g. now - 1h);
// ordered oldest-first for a left-to-right chart. `limit` caps the row count
// (defensive against an unbounded window).
export async function readMachineMetricsSeries(
  db: Database,
  input: {
    workspaceId: string;
    enrollmentId: string;
    since: Date;
    limit?: number;
  },
): Promise<MachineMetricsRow[]> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.machineMetricsSeries)
      .where(
        and(
          eq(schema.machineMetricsSeries.workspaceId, input.workspaceId),
          eq(schema.machineMetricsSeries.enrollmentId, input.enrollmentId),
          gte(schema.machineMetricsSeries.sampledAt, input.since),
        ),
      )
      .orderBy(asc(schema.machineMetricsSeries.sampledAt))
      .limit(input.limit ?? 5_000);
    return rows.map(mapMetricsRow);
  });
}
