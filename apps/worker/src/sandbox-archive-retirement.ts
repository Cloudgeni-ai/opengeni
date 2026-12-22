import { randomUUID } from "node:crypto";
import type { Settings } from "@opengeni/config";
import { parseWorkspaceArchiveObjectKey } from "@opengeni/contracts";
import {
  claimSandboxArchiveRetirements,
  listSandboxArchiveRetirementWorkspaces,
  observeSandboxArchiveObjects,
  pruneSandboxArchiveRetirements,
  sandboxArchiveRetirementAvailable,
  sandboxArchiveUnreferencedCauses,
  settleSandboxArchiveRetirement,
  summarizeSandboxArchiveRetirements,
  type Database,
  type SandboxArchiveListedObject,
  type SandboxArchiveObservation,
  type SandboxArchiveRetirementTotals,
  type SandboxArchiveUnreferencedCause,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import type { ObjectStorage } from "@opengeni/storage";
import {
  recordSandboxArchiveRetirementGauges,
  recordSandboxArchiveRetirementOutcome,
  recordSandboxArchiveStorageGauges,
} from "./observability-metrics/sandbox-checkpoints";

/**
 * Retirement of workspace archive tars nothing references any more
 * (docs/workspace-archive-storage.md "Retiring unreferenced archives").
 *
 * Each sandbox reaper pass, with OPENGENI_SANDBOX_ARCHIVE_RETIREMENT set to
 * `preview` or `enforce`, continues a listing of `sandbox-archives/v1/` for a
 * short time and hands every page to the database, which quarantines the keys
 * no lease, session envelope or portable copy selection names (migration
 * 2036). A full listing cycle starts at most once an hour. The continuation
 * lives in this process only: after a restart the listing starts again from
 * the beginning, which only costs a repeated read.
 *
 * Only `enforce` deletes, and only keys that stayed unreferenced for the
 * whole quarantine, after the database checked their references again. Each
 * delete names exactly one key, never a prefix.
 *
 * Every completed listing cycle also publishes what the prefix holds, by
 * state and, for unreferenced keys, by why nothing names their group, so a
 * deployment can alert when archive storage grows (in preview mode too).
 */

export const SANDBOX_ARCHIVE_PREFIX = "sandbox-archives/v1/";
/** How long one pass may list and delete before leaving the rest to the next. */
export const SANDBOX_ARCHIVE_RETIREMENT_PASS_BUDGET_MS = 15_000;
/** A full listing cycle starts at most this often. */
export const SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS = 60 * 60_000;
export const SANDBOX_ARCHIVE_RETIREMENT_PAGE_SIZE = 1_000;
export const SANDBOX_ARCHIVE_RETIREMENT_CLAIM_TTL_MS = 10 * 60_000;
const CLAIM_LIMIT_PER_WORKSPACE = 50;
const DUE_WORKSPACE_LIMIT = 20;
const DELETE_CONCURRENCY = 8;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60_000;
const TOMBSTONE_PRUNE_LIMIT = 500;
const GAUGE_REFRESH_MS = 15 * 60_000;
const MAX_RETRY_AFTER_MS = 6 * 60 * 60_000;

export type SandboxArchiveRetirementDeps = {
  available: typeof sandboxArchiveRetirementAvailable;
  observe: typeof observeSandboxArchiveObjects;
  listDue: typeof listSandboxArchiveRetirementWorkspaces;
  claim: typeof claimSandboxArchiveRetirements;
  settle: typeof settleSandboxArchiveRetirement;
  prune: typeof pruneSandboxArchiveRetirements;
  summarize: typeof summarizeSandboxArchiveRetirements;
  now: () => number;
  claimId: () => string;
};

const defaultDeps: SandboxArchiveRetirementDeps = {
  available: sandboxArchiveRetirementAvailable,
  observe: observeSandboxArchiveObjects,
  listDue: listSandboxArchiveRetirementWorkspaces,
  claim: claimSandboxArchiveRetirements,
  settle: settleSandboxArchiveRetirement,
  prune: pruneSandboxArchiveRetirements,
  summarize: summarizeSandboxArchiveRetirements,
  now: () => Date.now(),
  claimId: () => randomUUID(),
};

/** The sweep's progress in this process. */
export type SandboxArchiveRetirementCursor = {
  /** A listing cycle in progress continues here; null starts a new cycle. */
  continuationToken: string | null;
  /** True while a cycle has pages left. */
  listing: boolean;
  /** When the next cycle may start. */
  nextCycleAt: number;
  /** When enforce mode next looks for due keys. */
  nextRetireAt: number;
  /** When the ledger gauges are next refreshed. */
  nextGaugeAt: number;
  /** What the listing cycle in progress has seen so far. */
  cycle: SandboxArchiveStorageTotals;
};

/**
 * What one listing cycle found under the prefix. The states add up to every
 * listed object: `ignored` is not a canonical archive key, or one of an
 * account this database does not have.
 */
export const sandboxArchiveStorageStates = [
  "referenced",
  "busy",
  "too_young",
  "unreferenced",
  "ignored",
] as const;
export type SandboxArchiveStorageState = (typeof sandboxArchiveStorageStates)[number];

export type SandboxArchiveStorageTotals = {
  states: Record<SandboxArchiveStorageState, SandboxArchiveRetirementTotals>;
  unreferencedByCause: Record<SandboxArchiveUnreferencedCause, SandboxArchiveRetirementTotals>;
};

export function emptySandboxArchiveStorageTotals(): SandboxArchiveStorageTotals {
  const totals = <K extends string>(keys: readonly K[]) =>
    Object.fromEntries(keys.map((key) => [key, { objects: 0, bytes: 0 }])) as Record<
      K,
      SandboxArchiveRetirementTotals
    >;
  return {
    states: totals(sandboxArchiveStorageStates),
    unreferencedByCause: totals(sandboxArchiveUnreferencedCauses),
  };
}

export function newSandboxArchiveRetirementCursor(): SandboxArchiveRetirementCursor {
  return {
    continuationToken: null,
    listing: false,
    nextCycleAt: 0,
    nextRetireAt: 0,
    nextGaugeAt: 0,
    cycle: emptySandboxArchiveStorageTotals(),
  };
}

const processCursor = newSandboxArchiveRetirementCursor();

export type SandboxArchiveRetirementSettings = Pick<
  Settings,
  | "sandboxArchiveRetirement"
  | "sandboxArchiveRetirementMinAgeMs"
  | "sandboxArchiveRetirementQuarantineMs"
>;

export type SandboxArchiveRetirementResult = {
  status: "off" | "unsupported" | "unavailable" | "idle" | "ran";
  pages: number;
  observed: SandboxArchiveObservation;
  /** The listing reached its last page in this pass. */
  cycleCompleted: boolean;
  claimed: number;
  deleted: number;
  failed: number;
};

export function emptySandboxArchiveObservation(): SandboxArchiveObservation {
  return {
    listed: 0,
    ignored: 0,
    tooYoung: 0,
    referenced: 0,
    busy: 0,
    quarantined: 0,
    refreshed: 0,
    released: 0,
    referencedWhileDeleting: 0,
    tooYoungBytes: 0,
    referencedBytes: 0,
    busyBytes: 0,
    foreignBytes: 0,
    unreferencedBytes: 0,
    unreferencedGroups: [],
  };
}

function result(status: SandboxArchiveRetirementResult["status"]): SandboxArchiveRetirementResult {
  return {
    status,
    pages: 0,
    observed: emptySandboxArchiveObservation(),
    cycleCompleted: false,
    claimed: 0,
    deleted: 0,
    failed: 0,
  };
}

/** True when the next reaper pass has retirement work to do. */
export function sandboxArchiveRetirementMayHaveWork(
  settings: SandboxArchiveRetirementSettings,
  cursor: SandboxArchiveRetirementCursor = processCursor,
  now = Date.now(),
): boolean {
  if (settings.sandboxArchiveRetirement === "off") return false;
  if (cursor.listing || now >= cursor.nextCycleAt || now >= cursor.nextGaugeAt) return true;
  return settings.sandboxArchiveRetirement === "enforce" && now >= cursor.nextRetireAt;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function forEachLimited<T>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next]!;
      next += 1;
      await run(item);
    }
  });
  await Promise.all(workers);
}

function addObservation(total: SandboxArchiveObservation, part: SandboxArchiveObservation): void {
  for (const key of Object.keys(total) as Array<keyof SandboxArchiveObservation>) {
    if (key === "unreferencedGroups") continue;
    total[key] += part[key];
  }
  total.unreferencedGroups.push(...part.unreferencedGroups);
}

function addTotals(into: SandboxArchiveRetirementTotals, objects: number, bytes: number): void {
  into.objects += objects;
  into.bytes += bytes;
}

/** Count one workspace's observed objects into the cycle's storage totals. */
function addStorage(
  cycle: SandboxArchiveStorageTotals,
  sent: SandboxArchiveRetirementTotals,
  observed: SandboxArchiveObservation,
): void {
  const unreferenced = observed.quarantined + observed.refreshed;
  addTotals(cycle.states.referenced, observed.referenced, observed.referencedBytes);
  addTotals(cycle.states.busy, observed.busy, observed.busyBytes);
  addTotals(cycle.states.too_young, observed.tooYoung, observed.tooYoungBytes);
  addTotals(cycle.states.unreferenced, unreferenced, observed.unreferencedBytes);
  // Whatever the database did not classify: keys of an unknown account, or
  // keys its stricter pattern rejects.
  addTotals(
    cycle.states.ignored,
    Math.max(
      0,
      sent.objects - observed.referenced - observed.busy - observed.tooYoung - unreferenced,
    ),
    Math.max(
      0,
      sent.bytes -
        observed.referencedBytes -
        observed.busyBytes -
        observed.tooYoungBytes -
        observed.unreferencedBytes,
    ),
  );
  for (const group of observed.unreferencedGroups) {
    addTotals(cycle.unreferencedByCause[group.cause], group.objects, group.bytes);
  }
}

/**
 * One retirement pass of the sandbox reaper: continue the listing, and in
 * enforce mode delete what stayed unreferenced for the whole quarantine.
 */
export async function retireSandboxArchives(
  input: {
    db: Database;
    settings: SandboxArchiveRetirementSettings;
    observability: Observability;
    objectStorage: ObjectStorage | null;
    cursor?: SandboxArchiveRetirementCursor;
  },
  overrides: Partial<SandboxArchiveRetirementDeps> = {},
): Promise<SandboxArchiveRetirementResult> {
  const deps = { ...defaultDeps, ...overrides };
  const { db, settings, observability } = input;
  const cursor = input.cursor ?? processCursor;
  const mode = settings.sandboxArchiveRetirement;
  if (mode === "off") return result("off");
  const started = deps.now();
  if (!sandboxArchiveRetirementMayHaveWork(settings, cursor, started)) return result("idle");
  const listObjects = input.objectStorage?.listObjects;
  if (!input.objectStorage || !listObjects) {
    // Nothing to do until the storage can list; say so once per cycle.
    cursor.nextCycleAt = started + SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS;
    cursor.nextRetireAt = cursor.nextCycleAt;
    cursor.nextGaugeAt = cursor.nextCycleAt;
    recordSandboxArchiveRetirementOutcome(observability, "unsupported");
    observability.warn("sandbox reaper: archive retirement needs object storage listing", {
      mode,
    });
    return result("unsupported");
  }
  if (!(await deps.available(db))) {
    cursor.nextCycleAt = started + SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS;
    cursor.nextRetireAt = cursor.nextCycleAt;
    cursor.nextGaugeAt = cursor.nextCycleAt;
    recordSandboxArchiveRetirementOutcome(observability, "unavailable");
    observability.warn("sandbox reaper: archive retirement routines are not granted yet", {
      mode,
    });
    return result("unavailable");
  }

  const outcome = result("ran");
  const deadline = started + SANDBOX_ARCHIVE_RETIREMENT_PASS_BUDGET_MS;
  const minAgeMs = settings.sandboxArchiveRetirementMinAgeMs;
  const quarantineMs = settings.sandboxArchiveRetirementQuarantineMs;

  // Observe: continue (or start) the listing until the pass budget runs out.
  if (cursor.listing || started >= cursor.nextCycleAt) {
    if (!cursor.listing) {
      cursor.listing = true;
      cursor.continuationToken = null;
      cursor.nextCycleAt = started + SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS;
      cursor.cycle = emptySandboxArchiveStorageTotals();
    }
    try {
      while (cursor.listing && deps.now() < deadline) {
        const page = await listObjects({
          prefix: SANDBOX_ARCHIVE_PREFIX,
          ...(cursor.continuationToken ? { continuationToken: cursor.continuationToken } : {}),
          pageSize: SANDBOX_ARCHIVE_RETIREMENT_PAGE_SIZE,
        });
        outcome.pages += 1;
        // This page's totals join the cycle only once the whole page is
        // recorded, so a repeated page is not counted twice.
        const pageTotals = emptySandboxArchiveStorageTotals();
        const byWorkspace = new Map<
          string,
          { accountId: string; workspaceId: string; objects: SandboxArchiveListedObject[] }
        >();
        const now = deps.now();
        for (const object of page.objects) {
          const parsed = parseWorkspaceArchiveObjectKey(object.key);
          if (!parsed) {
            outcome.observed.ignored += 1;
            addTotals(pageTotals.states.ignored, 1, object.bytes);
            continue;
          }
          // The database applies the same age rule; skipping here saves the
          // call for a page of fresh archives.
          if (now - object.lastModified.getTime() < minAgeMs) {
            outcome.observed.tooYoung += 1;
            outcome.observed.tooYoungBytes += object.bytes;
            addTotals(pageTotals.states.too_young, 1, object.bytes);
            continue;
          }
          const scope = `${parsed.accountId}/${parsed.workspaceId}`;
          const entry = byWorkspace.get(scope) ?? {
            accountId: parsed.accountId,
            workspaceId: parsed.workspaceId,
            objects: [],
          };
          entry.objects.push(object);
          byWorkspace.set(scope, entry);
        }
        for (const entry of byWorkspace.values()) {
          const observed = await deps.observe(db, { ...entry, minAgeMs });
          addObservation(outcome.observed, observed);
          addStorage(
            pageTotals,
            {
              objects: entry.objects.length,
              bytes: entry.objects.reduce((sum, object) => sum + object.bytes, 0),
            },
            observed,
          );
        }
        for (const state of sandboxArchiveStorageStates) {
          const part = pageTotals.states[state];
          addTotals(cursor.cycle.states[state], part.objects, part.bytes);
        }
        for (const cause of sandboxArchiveUnreferencedCauses) {
          const part = pageTotals.unreferencedByCause[cause];
          addTotals(cursor.cycle.unreferencedByCause[cause], part.objects, part.bytes);
        }
        // Advance only once the whole page is recorded, so a failure repeats
        // the page instead of skipping it.
        if (page.nextContinuationToken) {
          cursor.continuationToken = page.nextContinuationToken;
        } else {
          cursor.continuationToken = null;
          cursor.listing = false;
          outcome.cycleCompleted = true;
          cursor.nextGaugeAt = 0;
          recordSandboxArchiveStorageGauges(observability, cursor.cycle, deps.now());
        }
      }
    } catch (error) {
      observability.warn("sandbox reaper: archive listing failed", {
        mode,
        error: errorMessage(error),
      });
    }
    recordSandboxArchiveRetirementOutcome(
      observability,
      "quarantined",
      outcome.observed.quarantined,
    );
    recordSandboxArchiveRetirementOutcome(
      observability,
      "released_referenced",
      outcome.observed.released,
    );
    recordSandboxArchiveRetirementOutcome(
      observability,
      "referenced_while_deleting",
      outcome.observed.referencedWhileDeleting,
    );
    if (outcome.observed.released > 0 || outcome.observed.referencedWhileDeleting > 0) {
      // Quarantined keys are not expected to become referenced again.
      observability.warn("sandbox reaper: quarantined archives became referenced again", {
        released: outcome.observed.released,
        referencedWhileDeleting: outcome.observed.referencedWhileDeleting,
      });
    }
  }

  // Retire (enforce only): delete keys that stayed unreferenced for the whole
  // quarantine and that the claim found unreferenced again.
  if (mode === "enforce" && deps.now() >= cursor.nextRetireAt) {
    try {
      const workspaces = await deps.listDue(db, {
        quarantineMs,
        claimTtlMs: SANDBOX_ARCHIVE_RETIREMENT_CLAIM_TTL_MS,
        limit: DUE_WORKSPACE_LIMIT,
      });
      for (const workspace of workspaces) {
        if (deps.now() >= deadline) break;
        const claimId = deps.claimId();
        const claims = await deps.claim(db, {
          ...workspace,
          claimId,
          limit: CLAIM_LIMIT_PER_WORKSPACE,
          quarantineMs,
          claimTtlMs: SANDBOX_ARCHIVE_RETIREMENT_CLAIM_TTL_MS,
        });
        outcome.claimed += claims.length;
        await forEachLimited(claims, DELETE_CONCURRENCY, async (claim) => {
          try {
            await input.objectStorage!.deleteObject(claim.objectKey);
            if (
              await deps.settle(db, {
                objectKey: claim.objectKey,
                claimId,
                deleted: true,
                retryAfterMs: 0,
              })
            ) {
              outcome.deleted += 1;
            }
          } catch (error) {
            outcome.failed += 1;
            const retryAfterMs = Math.min(
              MAX_RETRY_AFTER_MS,
              5_000 * 2 ** Math.min(claim.deleteAttempts, 17),
            );
            await deps
              .settle(db, {
                objectKey: claim.objectKey,
                claimId,
                deleted: false,
                error: errorMessage(error),
                retryAfterMs,
              })
              .catch(() => false);
            observability.warn("sandbox reaper: archive delete failed", {
              attempt: claim.deleteAttempts,
              error: errorMessage(error),
            });
          }
        });
      }
      // Nothing due: look again with the next listing cycle. Otherwise come
      // back on the next pass for the rest.
      cursor.nextRetireAt =
        outcome.claimed === 0 ? deps.now() + SANDBOX_ARCHIVE_RETIREMENT_CYCLE_MS : 0;
      if (outcome.claimed > 0) cursor.nextGaugeAt = 0;
      await deps.prune(db, TOMBSTONE_RETENTION_MS, TOMBSTONE_PRUNE_LIMIT);
    } catch (error) {
      observability.warn("sandbox reaper: archive retirement failed", {
        error: errorMessage(error),
      });
    }
    recordSandboxArchiveRetirementOutcome(observability, "deleted", outcome.deleted);
    recordSandboxArchiveRetirementOutcome(observability, "delete_failed", outcome.failed);
  }

  if (deps.now() >= cursor.nextGaugeAt) {
    cursor.nextGaugeAt = deps.now() + GAUGE_REFRESH_MS;
    await deps
      .summarize(db, { quarantineMs, topGroups: 0 })
      .then((summary) => recordSandboxArchiveRetirementGauges(observability, summary))
      .catch((error) => {
        observability.warn("sandbox reaper: archive retirement summary failed", {
          error: errorMessage(error),
        });
      });
  }
  return outcome;
}
