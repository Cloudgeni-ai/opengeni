import * as schema from "@opengeni/db/schema";
import { dbSearchPath, getSettings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  countActiveSessionHistoryItems,
  countSessionHistoryItems,
  createDb,
  withWorkspaceRls,
} from "@opengeni/db";
import { eq } from "drizzle-orm";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { densityProfileSettings } from "./config";
import {
  DEFAULT_DENSITIES,
  DENSITY_SEED_MANIFEST_ENV,
  DENSITY_SEED_REAP_TIMEOUT_MS,
  MAX_SEED_MANIFEST_BYTES,
} from "./constants";
import { historyRowShape, seedHistoryRows } from "./history";
import { withDeadline, withTimeout } from "./timeouts";
import type { DensitySeedChild, DensitySeedManifest } from "./types";

export async function deleteDensityProfileAccount(
  db: Parameters<typeof withWorkspaceRls>[0],
  accountId: string,
  workspaceId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    await scopedDb.delete(schema.managedAccounts).where(eq(schema.managedAccounts.id, accountId));
  });
}

export function parseDensitySeedManifest(text: string): DensitySeedManifest {
  if (Buffer.byteLength(text, "utf8") > MAX_SEED_MANIFEST_BYTES) {
    throw new Error(`Density seed manifest must not exceed ${MAX_SEED_MANIFEST_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Density seed manifest is not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  const manifest = exactRecord(
    parsed,
    [
      "schemaVersion",
      "accountId",
      "workspaceId",
      "activeHistoryBytes",
      "inactiveHistoryBytes",
      "compactionTailBytes",
      "historyRowPayloadBytes",
      "sessions",
    ],
    "density seed manifest",
  );
  if (manifest.schemaVersion !== 1) {
    throw new Error("Density seed manifest schemaVersion must be 1");
  }
  const accountId = uuidString(manifest.accountId, "density seed manifest.accountId");
  const workspaceId = uuidString(manifest.workspaceId, "density seed manifest.workspaceId");
  const activeHistoryBytes = safeInteger(
    manifest.activeHistoryBytes,
    "density seed manifest.activeHistoryBytes",
  );
  const inactiveHistoryBytes = safeInteger(
    manifest.inactiveHistoryBytes,
    "density seed manifest.inactiveHistoryBytes",
  );
  const compactionTailBytes = safeInteger(
    manifest.compactionTailBytes,
    "density seed manifest.compactionTailBytes",
  );
  const historyRowPayloadBytes = safeInteger(
    manifest.historyRowPayloadBytes,
    "density seed manifest.historyRowPayloadBytes",
  );
  historyRowShape(
    activeHistoryBytes,
    inactiveHistoryBytes,
    historyRowPayloadBytes,
    compactionTailBytes,
  );
  if (!Array.isArray(manifest.sessions) || manifest.sessions.length < 1) {
    throw new Error("Density seed manifest.sessions must be a non-empty array");
  }
  if (manifest.sessions.length > Math.max(...DEFAULT_DENSITIES)) {
    throw new Error(
      `Density seed manifest.sessions must contain at most ${Math.max(...DEFAULT_DENSITIES)} entries`,
    );
  }
  const seenSessionIds = new Set<string>();
  const sessions = manifest.sessions.map((value, index) => {
    const session = exactRecord(value, ["sessionId", "sessionIndex"], `sessions[${index}]`);
    const sessionId = uuidString(session.sessionId, `sessions[${index}].sessionId`);
    const sessionIndex = safeInteger(session.sessionIndex, `sessions[${index}].sessionIndex`);
    if (sessionIndex !== index) {
      throw new Error(`sessions[${index}].sessionIndex must equal its zero-based array position`);
    }
    if (seenSessionIds.has(sessionId)) {
      throw new Error(`sessions[${index}].sessionId must be unique`);
    }
    seenSessionIds.add(sessionId);
    return { sessionId, sessionIndex };
  });
  return {
    schemaVersion: 1,
    accountId,
    workspaceId,
    activeHistoryBytes,
    inactiveHistoryBytes,
    compactionTailBytes,
    historyRowPayloadBytes,
    sessions,
  };
}

export async function runDensitySeedChild(
  manifestPath: string,
  densityMcpUrl: string,
): Promise<void> {
  const manifestStat = await stat(manifestPath);
  if (!manifestStat.isFile() || manifestStat.size > MAX_SEED_MANIFEST_BYTES) {
    throw new Error(
      `Density seed manifest must be a file of at most ${MAX_SEED_MANIFEST_BYTES} bytes`,
    );
  }
  const manifest = parseDensitySeedManifest(await readFile(manifestPath, "utf8"));
  const settings = densityProfileSettings(getSettings(), densityMcpUrl);
  const searchPath = dbSearchPath(settings);
  const dbClient = createDb(settings.databaseUrl, {
    ...(searchPath ? { searchPath } : {}),
    rlsStrategy: settings.rlsStrategy,
  });
  try {
    for (const session of manifest.sessions) {
      await seedHistory({
        db: dbClient.db,
        accountId: manifest.accountId,
        workspaceId: manifest.workspaceId,
        sessionId: session.sessionId,
        sessionIndex: session.sessionIndex,
        activeBytes: manifest.activeHistoryBytes,
        inactiveBytes: manifest.inactiveHistoryBytes,
        compactionTailBytes: manifest.compactionTailBytes,
        rowPayloadTargetBytes: manifest.historyRowPayloadBytes,
      });
    }
  } finally {
    await dbClient.close();
  }
}

export async function runHistorySeedSubprocess(
  manifest: DensitySeedManifest,
  deadlineAt: number,
  density: number,
  wave: number,
): Promise<void> {
  const validated = parseDensitySeedManifest(JSON.stringify(manifest));
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "opengeni-turn-density-seed-"));
  const manifestPath = join(temporaryDirectory, "manifest.json");
  let child: ReturnType<typeof Bun.spawn> | null = null;
  await withDensitySeedChildCleanup(
    async () => {
      await writeFile(manifestPath, `${JSON.stringify(validated)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      child = Bun.spawn([process.execPath, join(import.meta.dir, "../turn-density-profile.ts")], {
        env: { ...process.env, [DENSITY_SEED_MANIFEST_ENV]: manifestPath },
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      });
      const exitCode = await withDeadline(
        child.exited,
        deadlineAt,
        `Timed out during isolated history seeding for density ${density} wave ${wave}`,
      );
      if (exitCode !== 0) {
        throw new Error(
          `Isolated history seed process exited ${exitCode} for density ${density} wave ${wave}`,
        );
      }
    },
    () => child,
    () => rm(temporaryDirectory, { recursive: true, force: true }),
  );
}

/**
 * Own a seed subprocess and its manifest directory as one ordered lifecycle.
 * The reap timeout is deliberately independent from the wave deadline: the
 * latter is normally already expired when this failure path runs.
 */
export async function withDensitySeedChildCleanup<T>(
  work: () => Promise<T>,
  currentChild: () => DensitySeedChild | null,
  cleanup: () => Promise<void>,
  reapTimeoutMs = DENSITY_SEED_REAP_TIMEOUT_MS,
): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    const child = currentChild();
    if (child && child.exitCode === null) {
      try {
        child.kill(9);
        await withTimeout(
          child.exited,
          reapTimeoutMs,
          `Timed out after ${reapTimeoutMs}ms waiting for killed density seed process to exit`,
        );
      } catch (reapError) {
        attachDensitySeedSecondaryFailure(error, reapError);
      }
    }
    try {
      await cleanup();
    } catch (cleanupError) {
      attachDensitySeedSecondaryFailure(error, cleanupError);
    }
    throw error;
  }
  await cleanup();
  return result;
}

function attachDensitySeedSecondaryFailure(primary: unknown, secondary: unknown): void {
  if (!(primary instanceof Error)) return;
  try {
    primary.cause =
      primary.cause === undefined
        ? secondary
        : new AggregateError(
            primary.cause instanceof AggregateError
              ? [...primary.cause.errors, secondary]
              : [primary.cause, secondary],
            "Density seed lifecycle secondary failures",
          );
  } catch {
    // A frozen or exotic thrown Error must still remain the primary failure.
  }
}

function exactRecord(value: unknown, keys: string[], path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const actualKeys = Object.keys(record).sort();
  const expectedKeys = [...keys].sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    throw new Error(`${path} must contain exactly ${expectedKeys.join(", ")}`);
  }
  return record;
}

function uuidString(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new Error(`${path} must be a UUID`);
  }
  return value;
}

function safeInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`${path} must be a safe integer`);
  }
  return value;
}

async function seedHistory(input: {
  db: Parameters<typeof withWorkspaceRls>[0];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  sessionIndex: number;
  activeBytes: number;
  inactiveBytes: number;
  compactionTailBytes: number;
  rowPayloadTargetBytes: number;
}): Promise<void> {
  const shape = historyRowShape(
    input.activeBytes,
    input.inactiveBytes,
    input.rowPayloadTargetBytes,
    input.compactionTailBytes,
  );
  await seedHistoryRows(
    input,
    input.inactiveBytes,
    false,
    shape.activeRowCount,
    input.rowPayloadTargetBytes,
    0,
  );
  await seedHistoryRows(
    input,
    input.activeBytes,
    true,
    0,
    input.rowPayloadTargetBytes,
    input.compactionTailBytes,
  );

  const [activeRows, totalRows] = await Promise.all([
    countActiveSessionHistoryItems(input.db, input.workspaceId, input.sessionId),
    countSessionHistoryItems(input.db, input.workspaceId, input.sessionId),
  ]);
  const inactiveRows = totalRows - activeRows;
  if (
    Number(activeRows) !== shape.activeRowCount ||
    Number(inactiveRows) !== shape.inactiveRowCount
  ) {
    throw new Error("Deterministic density history row shape drifted while seeding");
  }
}
