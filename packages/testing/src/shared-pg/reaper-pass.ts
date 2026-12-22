import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { processStartTime } from "./ownership";
import type { ReapResult } from "./reap-options";
import { reapOrphanedTestDatabases } from "./reaper";
import { ADMIN_URL, NATIVE_PG_URL } from "./server";
import {
  REAPER_MARKER_FILE,
  REAPER_OBSERVATIONS_FILE,
  REAPER_RELEASE_GRACE_MS,
  STATE_DIR,
  processIsAlive,
  reaperNote,
  withLock,
} from "./state-files";
import { templateDbName, templatePruningEnabled } from "./template";

/** Is reaping on for this process? OPENGENI_TEST_PG_REAP=0 turns it off. */
function reapingEnabled(): boolean {
  const setting = process.env.OPENGENI_TEST_PG_REAP?.trim();
  if (setting === "0") return false;
  // CI machines are discarded after each job, so there is nothing to keep tidy.
  const ci = process.env.CI?.trim();
  return !(ci && ci !== "0" && ci !== "false" && setting !== "1");
}

/**
 * Who runs (or last ran) a cleanup pass for this state directory. `start` and
 * `finishedAt` are absent in markers written by checkouts whose reaper ran as
 * a detached process.
 */
type ReaperMarker = { pid: number; start?: string; startedAt: number; finishedAt?: number };

/** A pass never runs longer than its own deadline; past this its pid is stale. */
const REAPER_PASS_STALE_MS = 20 * 60_000;

async function readReaperMarker(): Promise<ReaperMarker | null> {
  try {
    const value = JSON.parse(await readFile(REAPER_MARKER_FILE, "utf8")) as Partial<ReaperMarker>;
    if (typeof value.pid !== "number" || typeof value.startedAt !== "number") return null;
    return {
      pid: value.pid,
      startedAt: value.startedAt,
      ...(typeof value.start === "string" ? { start: value.start } : {}),
      ...(typeof value.finishedAt === "number" ? { finishedAt: value.finishedAt } : {}),
    };
  } catch {
    return null;
  }
}

async function writeReaperMarker(marker: ReaperMarker): Promise<void> {
  const temporaryPath = join(STATE_DIR, `.reaper-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, JSON.stringify(marker), "utf8");
    await rename(temporaryPath, REAPER_MARKER_FILE);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

/** Is the pass this marker records still running in a live process? */
function reaperPassRunning(marker: ReaperMarker): boolean {
  if (marker.finishedAt !== undefined || marker.pid <= 0) return false;
  if (Date.now() - marker.startedAt >= REAPER_PASS_STALE_MS) return false;
  if (!processIsAlive(marker.pid)) return false;
  const start = marker.start ? processStartTime(marker.pid) : "";
  // A readable, different start time means the pid now belongs to another process.
  return !(marker.start && start !== "" && start !== marker.start);
}

/** The cleanup pass this process runs, if any. */
let cleanupPass: { stop: boolean; done: Promise<void> } | null = null;

/** Acquisitions this process has not released yet. */
let openAcquisitions = 0;

let claimedMarker: ReaperMarker | null = null;

/** Count an acquisition of this process; finishAcquisition releases it. */
export function beginAcquisition(): void {
  openAcquisitions += 1;
}

/**
 * Claim the next cleanup pass for this process unless another live process is
 * running one. Every run's acquisition gets one when none is running, so what
 * a killed or crashed run left behind is cleaned up by the next run. Called
 * under the container lock, which makes the check and the claim atomic across
 * this state directory's processes. Never throws.
 */
export async function claimReaperPass(): Promise<boolean> {
  if (!reapingEnabled() || cleanupPass || claimedMarker) return false;
  try {
    const marker = await readReaperMarker();
    if (marker && reaperPassRunning(marker)) return false;
    claimedMarker = {
      pid: process.pid,
      start: processStartTime(process.pid),
      startedAt: Date.now(),
    };
    await writeReaperMarker(claimedMarker);
    return true;
  } catch (error) {
    claimedMarker = null;
    void reaperNote(`could not claim a cleanup pass: ${String(error)}`);
    return false;
  }
}

/**
 * Run the claimed pass inside this process, alongside its tests. It stops at
 * its next step once asked to (see finishAcquisition); anything left for later
 * is picked up by the next run, because a finished, stopped or dead pass never
 * keeps another process from claiming one.
 */
export function startCleanupPass(): void {
  const claim = claimedMarker;
  claimedMarker = null;
  if (!claim) return;
  const pass = { stop: false, done: Promise.resolve() };
  pass.done = reapSharedTestDatabases({ shouldStop: () => pass.stop })
    .then(
      () => undefined,
      (error: unknown) => reaperNote(`cleanup pass failed: ${String(error)}`),
    )
    .then(() => writeReaperMarker({ ...claim, finishedAt: Date.now() }))
    .catch(() => undefined)
    .finally(() => {
      if (cleanupPass === pass) cleanupPass = null;
    });
  cleanupPass = pass;
}

/**
 * Called when an acquisition is released. When it was this process's last
 * one, the test file is about to end (and with it this process, which is when
 * `bun test` stops anything still running), so give the cleanup pass up to
 * REAPER_RELEASE_GRACE_MS to finish, then ask it to stop at its next step.
 */
export async function finishAcquisition(): Promise<void> {
  openAcquisitions = Math.max(0, openAcquisitions - 1);
  const pass = cleanupPass;
  if (openAcquisitions > 0 || !pass) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pass.done,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, REAPER_RELEASE_GRACE_MS);
    }),
  ]);
  clearTimeout(timer);
  pass.stop = true;
}

/** One reaper pass for this harness's cluster; see reapOrphanedTestDatabases. */
export async function reapSharedTestDatabases(
  options: { dryRun?: boolean; shouldStop?: () => boolean } = {},
): Promise<ReapResult> {
  // Test-only: confine a pass to one uniquely named scope so regression tests
  // never touch other runs' databases on a shared server.
  const scope = process.env.OPENGENI_TEST_PG_REAP_SCOPE?.trim();
  const scoped = scope && /^og_[a-z0-9_]+$/u.test(scope) ? scope : undefined;
  const result = await reapOrphanedTestDatabases({
    ...options,
    ...(scoped
      ? {
          scopePrefix: scoped,
          templatePrefix: `${scoped}template_`,
          rolePrefix: `${scoped}bypass_`,
        }
      : {}),
    adminUrl: ADMIN_URL,
    observationsPath: REAPER_OBSERVATIONS_FILE,
    sameMachineServer: !NATIVE_PG_URL,
    pruneTemplates: templatePruningEnabled(),
    protectedTemplates: [await templateDbName().catch(() => "")],
    // Never queue behind a long template build: skip pruning this pass instead.
    withTemplateLock: (fn) => withLock(fn, 30_000),
  });
  const removed = [...result.dropped, ...result.templatesDropped, ...result.rolesDropped];
  if (!options.dryRun && (removed.length > 0 || result.errors.length > 0)) {
    await reaperNote(
      `reaped ${result.dropped.length} database(s), ${result.templatesDropped.length} template(s) and ${result.rolesDropped.length} role(s), kept ${result.kept}` +
        (removed.length > 0 ? ` [${removed.slice(0, 20).join(" ")}]` : "") +
        (result.errors.length > 0
          ? `; ${result.errors.length} note(s): ${result.errors.slice(0, 5).join("; ")}`
          : "") +
        (result.complete ? "" : "; the next pass continues"),
    );
  }
  return result;
}
