import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Prometheus text-format metrics for the backup runner, for a node exporter's
 * textfile collector or any scraper that reads files. Everything here is
 * observation: what a run stored, what it added, how large the databases and
 * their largest relations are, and when each command last succeeded or failed.
 */

export type RelationSize = { relation: string; heap: number; toast: number; indexes: number };
export type DatabaseSize = { name: string; bytes: number; relations: RelationSize[] };
export type RunMetrics = {
  run: string;
  finishedAt: number;
  durationSeconds: number;
  files: { name: string; bytes: number; added: number; addedPacked?: number }[];
  databases: DatabaseSize[];
  /** Bytes the repository holds after the run (restic raw-data statistics), when known. */
  repositoryBytes?: number;
};
export type CommandName = "run" | "check" | "verify";
export type MetricsState = {
  lastRun?: RunMetrics;
  success: Partial<Record<CommandName, number>>;
  failure: Partial<Record<CommandName, number>>;
};

const STATE_FILE = "metrics-state.json";

/** Label values are quoted; escape what the text format requires. */
function label(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}
function labels(values: Record<string, string>): string {
  const parts = Object.entries(values).map(([key, value]) => `${key}="${label(value)}"`);
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

export function renderMetrics(state: MetricsState): string {
  const lines: string[] = [];
  const family = (
    name: string,
    help: string,
    samples: { labels?: Record<string, string>; value: number }[],
  ) => {
    if (samples.length === 0) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const sample of samples)
      if (Number.isFinite(sample.value))
        lines.push(`${name}${labels(sample.labels ?? {})} ${sample.value}`);
  };
  const commands = (record: MetricsState["success"]) =>
    Object.entries(record).map(([command, value]) => ({ labels: { command }, value: value! }));
  family(
    "opengeni_backup_last_success_timestamp_seconds",
    "Unix time the command last finished successfully.",
    commands(state.success),
  );
  family(
    "opengeni_backup_last_failure_timestamp_seconds",
    "Unix time the command last failed.",
    commands(state.failure),
  );
  const run = state.lastRun;
  if (run) {
    family("opengeni_backup_run_duration_seconds", "Wall time of the latest complete run.", [
      { value: run.durationSeconds },
    ]);
    family(
      "opengeni_backup_file_bytes",
      "Size of each file the latest complete run stored, before deduplication.",
      run.files.map((file) => ({ labels: { file: file.name }, value: file.bytes })),
    );
    family(
      "opengeni_backup_file_added_bytes",
      "Bytes of each file the repository did not hold yet (new chunks, uncompressed).",
      run.files.map((file) => ({ labels: { file: file.name }, value: file.added })),
    );
    family(
      "opengeni_backup_file_added_packed_bytes",
      "Bytes each file added to the repository after compression: the run's real storage and upload churn.",
      run.files
        .filter((file) => file.addedPacked !== undefined)
        .map((file) => ({ labels: { file: file.name }, value: file.addedPacked! })),
    );
    if (run.repositoryBytes !== undefined)
      family(
        "opengeni_backup_repository_bytes",
        "Bytes the repository holds after the latest complete run (restic raw-data statistics).",
        [{ value: run.repositoryBytes }],
      );
    family(
      "opengeni_backup_database_bytes",
      "Size of each database (pg_database_size) when the latest complete run read it.",
      run.databases.map((db) => ({ labels: { database: db.name }, value: db.bytes })),
    );
    family(
      "opengeni_backup_relation_bytes",
      "Size of each database's largest relations by part (heap, toast, indexes) when the latest complete run read them.",
      run.databases.flatMap((db) =>
        db.relations.flatMap((rel) =>
          (["heap", "toast", "indexes"] as const).map((part) => ({
            labels: { database: db.name, relation: rel.relation, part },
            value: rel[part],
          })),
        ),
      ),
    );
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

export async function readMetricsState(stateDirectory: string): Promise<MetricsState> {
  try {
    const parsed = JSON.parse(await readFile(join(stateDirectory, STATE_FILE), "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const state = parsed as Partial<MetricsState>;
      return {
        ...(state.lastRun ? { lastRun: state.lastRun } : {}),
        success: state.success ?? {},
        failure: state.failure ?? {},
      };
    }
  } catch {
    /* No state yet, or unreadable: start fresh. */
  }
  return { success: {}, failure: {} };
}

async function writeAtomically(path: string, content: string, mode: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content, { mode });
    // The process umask (the service runs with 0077 to keep secrets private)
    // narrows the mode given at creation; set it explicitly.
    await chmod(temporary, mode);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Record a command's outcome and rewrite the metrics file. Never throws. */
export async function recordMetrics(input: {
  stateDirectory: string;
  metricsFile: string | undefined;
  command: CommandName;
  outcome: "success" | "failure";
  at: number;
  lastRun?: RunMetrics;
}): Promise<void> {
  if (!input.metricsFile) return;
  try {
    const state = await readMetricsState(input.stateDirectory);
    state[input.outcome][input.command] = input.at;
    if (input.lastRun) state.lastRun = input.lastRun;
    await writeAtomically(join(input.stateDirectory, STATE_FILE), JSON.stringify(state), 0o600);
    // Scrapers run as another user; the file holds sizes and times, no secrets.
    await writeAtomically(input.metricsFile, renderMetrics(state), 0o644);
  } catch (error) {
    console.error(
      `Could not write backup metrics: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}

/** Catalog-only size query: the largest relations of the connected database. */
export const RELATION_SIZES_SQL = `SELECT n.nspname || '.' || c.relname,
  pg_relation_size(c.oid),
  COALESCE(pg_total_relation_size(NULLIF(c.reltoastrelid, 0)), 0),
  pg_indexes_size(c.oid)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 40;`;

export function parseRelationSizes(output: string): RelationSize[] {
  return output
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [relation, heap, toast, indexes] = line.split("\t");
      const numbers = [heap, toast, indexes].map((value) => Number(value));
      if (!relation || numbers.some((value) => !Number.isSafeInteger(value) || value < 0))
        throw Error("Unexpected relation size output");
      return { relation, heap: numbers[0]!, toast: numbers[1]!, indexes: numbers[2]! };
    });
}
