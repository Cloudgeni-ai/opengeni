// Growing a compute sandbox's disk on demand (compute/docs/adr/0049). A new
// sandbox keeps the disk it is created with (its image's length unless
// OPENGENI_COMPUTE_DISK_MIB says otherwise). Its agent heartbeats about every
// 5 s with how full its root file system is; when less than
// COMPUTE_DISK_GROWTH.freeBelowBytes is free, compute is asked to make the
// disk a step longer where the sandbox runs, up to a cap. Compute books the
// longer disk on the sandbox's host, lengthens it in place and the guest grows
// its file system live; nothing is moved or restarted.
//
// Each ask is fire-and-forget: heartbeat ingestion never waits for it, a
// failure is logged and metered and asked again later, and each sandbox is
// asked at most once per debounce window on this replica. The target is an
// absolute length computed from the reported size, so asks repeated by
// another replica, or before the guest reports its larger size, change
// nothing. A file system reports a little less than its disk's length, so
// each replica remembers the length compute last gave a sandbox: the next
// step starts from it, a file system that has not grown to it yet is not
// asked for more, and a sandbox given the cap is not asked again.

import type { Observability } from "@opengeni/observability";
import type { ComputeControlClient } from "@opengeni/runtime/sandbox";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export const COMPUTE_DISK_GROWTH = {
  /** Ask for more once less than this is free on the root file system. */
  freeBelowBytes: 2 * GIB,
  /** How much longer each growth makes the disk. */
  stepMib: 8 * 1024,
  /** The longest a growth makes a disk, unless configured otherwise. */
  defaultMaxMib: 32 * 1024,
  /** How long the compute control service may take to answer one growth. */
  timeoutMs: 75_000,
  /** How long finding a sandbox's compute sandbox may take. */
  lookupTimeoutMs: 5_000,
  /**
   * A file system at least this share of the length compute gave its disk
   * has grown to it: ext4 keeps about 3% for itself.
   */
  grownShare: 0.9,
} as const;

/** How long a sandbox is left alone after each outcome. */
export const COMPUTE_DISK_GROWTH_RETRY_MS = {
  grown: 60_000,
  busy: 15_000,
  no_capacity: 5 * 60_000,
  unavailable: 5 * 60_000,
  failed: 2 * 60_000,
  unchanged: 2 * 60_000,
  at_cap: 30 * 60_000,
  not_found: 30 * 60_000,
  invalid: 30 * 60_000,
  no_sandbox: 30 * 60_000,
} as const;

export type ComputeDiskGrowthOutcome = keyof typeof COMPUTE_DISK_GROWTH_RETRY_MS;

/** How many sandboxes' next asks one replica remembers. */
const REMEMBERED_MAX = 4096;

type Bytes = string | number;

/** The parts of an agent heartbeat the growth reads. */
export type DiskHeartbeat = {
  metrics?: { diskUsedBytes: Bytes; diskTotalBytes: Bytes } | undefined;
  capacity?: { diskFreeBytes: Bytes } | undefined;
};

function bytes(value: Bytes | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * The disk length in MiB to ask for, or null when the sandbox needs no more:
 * enough is free, its size is unknown, or it is at `maxMib` already. Free
 * space is the root file system's size less what is used, else the agent's
 * own disk free reading. `grantedMib` is the length compute last gave its
 * disk, if known: the step starts from it, and while the file system is
 * still well short of it, nothing more is asked (`unchanged`).
 */
export function computeDiskGrowthTarget(
  heartbeat: DiskHeartbeat,
  maxMib: number,
  grantedMib?: number,
): { targetMib: number } | { atCap: true } | { unchanged: true } | null {
  const total = bytes(heartbeat.metrics?.diskTotalBytes);
  if (total === 0) return null;
  const used = bytes(heartbeat.metrics?.diskUsedBytes);
  const free = used > 0 ? Math.max(0, total - used) : bytes(heartbeat.capacity?.diskFreeBytes);
  if (used === 0 && free === 0) return null;
  if (free >= COMPUTE_DISK_GROWTH.freeBelowBytes) return null;
  const currentMib = Math.ceil(total / MIB);
  if (grantedMib !== undefined && currentMib < grantedMib * COMPUTE_DISK_GROWTH.grownShare) {
    return { unchanged: true };
  }
  const fromMib = Math.max(currentMib, grantedMib ?? 0);
  const targetMib = Math.min(fromMib + COMPUTE_DISK_GROWTH.stepMib, maxMib);
  return targetMib > fromMib ? { targetMib } : { atCap: true };
}

export type ComputeDiskGrowth = {
  /** Look at one heartbeat of a compute sandbox's agent; never waits. */
  consider(
    enrollment: { id: string; workspaceId: string; kind?: string | undefined },
    heartbeat: DiskHeartbeat,
  ): void;
  /** Resolves once every ask started so far has ended (for tests). */
  whenIdle(): Promise<void>;
};

function outcomeOf(error: unknown): ComputeDiskGrowthOutcome {
  const kind = (error as { kind?: unknown } | null)?.kind;
  switch (kind) {
    case "busy":
    case "no_capacity":
    case "unavailable":
    case "not_found":
    case "invalid":
      return kind;
    default:
      return "failed";
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The on-demand disk growth of compute sandboxes, or null when it is off
 * (`maxMib` 0, OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB=0).
 */
export function createComputeDiskGrowth(deps: {
  control: Pick<ComputeControlClient, "growDisk">;
  /** The compute sandbox a sandbox enrollment runs in, or null, by `deadlineAtMs`. */
  sandboxOf: (
    agent: { workspaceId: string; enrollmentId: string },
    bound: { deadlineAtMs: number },
  ) => Promise<string | null>;
  maxMib: number;
  observability?: Pick<Observability, "info" | "warn" | "incrementCounter"> | undefined;
  now?: () => number;
}): ComputeDiskGrowth | null {
  if (deps.maxMib <= 0) return null;
  const now = deps.now ?? Date.now;
  const { observability } = deps;
  const nextAsk = new Map<string, number>();
  /** The disk length compute last gave each sandbox, by enrollment. */
  const granted = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();

  const remember = (enrollmentId: string, diskMib: number): void => {
    granted.delete(enrollmentId);
    granted.set(enrollmentId, diskMib);
    if (granted.size > REMEMBERED_MAX) {
      const oldest = granted.keys().next().value;
      if (oldest !== undefined) granted.delete(oldest);
    }
  };

  const settle = (enrollmentId: string, outcome: ComputeDiskGrowthOutcome): void => {
    nextAsk.delete(enrollmentId);
    nextAsk.set(enrollmentId, now() + COMPUTE_DISK_GROWTH_RETRY_MS[outcome]);
    if (nextAsk.size > REMEMBERED_MAX) {
      const at = now();
      for (const [id, until] of nextAsk) {
        if (nextAsk.size <= REMEMBERED_MAX) break;
        if (until <= at || id !== enrollmentId) nextAsk.delete(id);
      }
    }
    try {
      observability?.incrementCounter({
        name: "opengeni_compute_disk_growth_total",
        help: "Asks to grow a compute sandbox's disk where it runs, by outcome.",
        labels: { outcome },
      });
    } catch {
      // Metering never fails an ask.
    }
  };

  const grow = async (
    enrollment: { id: string; workspaceId: string },
    targetMib: number,
  ): Promise<void> => {
    const fields = { workspaceId: enrollment.workspaceId, enrollmentId: enrollment.id, targetMib };
    let sandboxId: string | null;
    try {
      sandboxId = await deps.sandboxOf(
        { workspaceId: enrollment.workspaceId, enrollmentId: enrollment.id },
        { deadlineAtMs: Date.now() + COMPUTE_DISK_GROWTH.lookupTimeoutMs },
      );
    } catch (error) {
      observability?.warn("Could not find the compute sandbox whose disk is short", {
        ...fields,
        error: messageOf(error),
      });
      settle(enrollment.id, "failed");
      return;
    }
    if (!sandboxId) {
      settle(enrollment.id, "no_sandbox");
      return;
    }
    try {
      const view = await deps.control.growDisk(sandboxId, targetMib, {
        timeoutMs: COMPUTE_DISK_GROWTH.timeoutMs,
      });
      const given = Number(view?.config?.["disk_mib"]);
      const diskMib = Number.isFinite(given) && given > 0 ? given : targetMib;
      remember(enrollment.id, diskMib);
      observability?.info("Grew a compute sandbox's disk where it runs", {
        ...fields,
        sandboxId,
        diskMib,
      });
      settle(enrollment.id, "grown");
    } catch (error) {
      const outcome = outcomeOf(error);
      observability?.warn("Compute did not grow a sandbox's disk; asking again later", {
        ...fields,
        sandboxId,
        outcome,
        error: messageOf(error),
      });
      settle(enrollment.id, outcome);
    }
  };

  return {
    consider(enrollment, heartbeat) {
      if (enrollment.kind !== undefined && enrollment.kind !== "sandbox") return;
      if (inFlight.has(enrollment.id)) return;
      const until = nextAsk.get(enrollment.id);
      if (until !== undefined && until > now()) return;
      const wanted = computeDiskGrowthTarget(heartbeat, deps.maxMib, granted.get(enrollment.id));
      if (!wanted) return;
      if ("unchanged" in wanted) {
        observability?.info(
          "A compute sandbox's file system has not grown to its longer disk yet",
          {
            workspaceId: enrollment.workspaceId,
            enrollmentId: enrollment.id,
            grantedMib: granted.get(enrollment.id),
          },
        );
        settle(enrollment.id, "unchanged");
        return;
      }
      if ("atCap" in wanted) {
        observability?.info("A compute sandbox is short of disk at the growth cap", {
          workspaceId: enrollment.workspaceId,
          enrollmentId: enrollment.id,
          maxMib: deps.maxMib,
        });
        settle(enrollment.id, "at_cap");
        return;
      }
      const ask = grow(enrollment, wanted.targetMib)
        .catch(() => {})
        .finally(() => inFlight.delete(enrollment.id));
      inFlight.set(enrollment.id, ask);
    },
    async whenIdle() {
      while (inFlight.size > 0) await Promise.all([...inFlight.values()]);
    },
  };
}
