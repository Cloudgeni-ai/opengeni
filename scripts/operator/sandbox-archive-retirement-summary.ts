import { dbSearchPath, getSettings } from "@opengeni/config";
import {
  createDb,
  summarizeSandboxArchiveRetirements,
  type Database,
  type SandboxArchiveRetirementSummary,
} from "@opengeni/db";

/**
 * What the workspace archive retirement ledger holds, and what enforce mode
 * would delete now (docs/workspace-archive-storage.md "Retiring unreferenced
 * archives"). Read-only.
 *
 *   bun run operator:sandbox-archive-retirement-summary
 *
 * The quarantine is the deployment's OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS
 * unless OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_QUARANTINE_MS overrides it,
 * so an operator can see what a different quarantine would release.
 * OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_TOP_GROUPS (default 20) sets how
 * many groups are listed.
 */

export type SandboxArchiveRetirementSummaryDependencies = {
  openDatabase: () => { db: Database; close: () => Promise<void> };
  summarize: typeof summarizeSandboxArchiveRetirements;
  quarantineMs: () => number;
  output: (line: string) => void;
};

const defaultDependencies: SandboxArchiveRetirementSummaryDependencies = {
  openDatabase: () => {
    const settings = getSettings();
    const searchPath = dbSearchPath(settings);
    const client = createDb(settings.databaseUrl, {
      ...(searchPath ? { searchPath } : {}),
      rlsStrategy: settings.rlsStrategy,
      max: 1,
    });
    return { db: client.db, close: async () => await client.close() };
  },
  summarize: summarizeSandboxArchiveRetirements,
  quarantineMs: () => getSettings().sandboxArchiveRetirementQuarantineMs,
  output: (line) => console.log(line),
};

const MAX_TOP_GROUPS = 500;

export function summaryInput(
  env: NodeJS.ProcessEnv,
  defaultQuarantineMs: () => number,
): { quarantineMs: number; topGroups: number } {
  const quarantine = env.OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_QUARANTINE_MS?.trim();
  const top = env.OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_TOP_GROUPS?.trim();
  const quarantineMs = quarantine ? Number(quarantine) : defaultQuarantineMs();
  if (!Number.isSafeInteger(quarantineMs) || quarantineMs < 0) {
    throw new Error(
      "OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_QUARANTINE_MS must be a nonnegative safe integer",
    );
  }
  const topGroups = top ? Number(top) : 20;
  if (!Number.isSafeInteger(topGroups) || topGroups < 0 || topGroups > MAX_TOP_GROUPS) {
    throw new Error(
      `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_TOP_GROUPS must be an integer from 0 to ${MAX_TOP_GROUPS}`,
    );
  }
  return { quarantineMs, topGroups };
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function totals(entry: { objects: number; bytes: number } | undefined): string {
  const objects = entry?.objects ?? 0;
  return `${objects} object${objects === 1 ? "" : "s"}, ${formatBytes(entry?.bytes ?? 0)}`;
}

export function renderSummary(
  summary: SandboxArchiveRetirementSummary,
  quarantineMs: number,
): string[] {
  const days = quarantineMs / (24 * 60 * 60_000);
  const lines = ["Workspace archive retirement ledger", ""];
  lines.push("By state:");
  for (const state of ["quarantined", "deleting", "delete_failed", "deleted"] as const) {
    lines.push(`  ${state.padEnd(14)} ${totals(summary.states[state])}`);
  }
  lines.push("");
  lines.push(
    `Deletable now (unreferenced for at least ${Number.isInteger(days) ? days : days.toFixed(2)} days): ${totals(summary.deletableNow)}`,
  );
  lines.push("");
  lines.push("Not yet deleted, by how long unreferenced:");
  for (const bucket of summary.byAge) {
    lines.push(`  ${bucket.age.padEnd(16)} ${totals(bucket)}`);
  }
  if (summary.topGroups.length > 0) {
    lines.push("");
    lines.push("Groups holding the most unreferenced bytes:");
    for (const group of summary.topGroups) {
      lines.push(
        `  ${group.accountId}/${group.workspaceId}/${group.sandboxGroupId}  ${totals(group)}`,
      );
    }
  }
  return lines;
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: SandboxArchiveRetirementSummaryDependencies = defaultDependencies,
): Promise<number> {
  const input = summaryInput(env, dependencies.quarantineMs);
  const client = dependencies.openDatabase();
  try {
    const summary = await dependencies.summarize(client.db, input);
    for (const line of renderSummary(summary, input.quarantineMs)) dependencies.output(line);
    dependencies.output(
      `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY=${JSON.stringify({
        quarantineMs: input.quarantineMs,
        ...summary,
      })}`,
    );
    return 0;
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
