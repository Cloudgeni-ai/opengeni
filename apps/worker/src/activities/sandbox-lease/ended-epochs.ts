import { errorMessage } from "@opengeni/contracts/values";
import {
  listEndedEpochSandboxSetupUncertainties,
  listEndedEpochWorkspaceBlockers,
  reconcileCompletedSandboxSetup,
  settleEndedEpochWorkspaceBlockers,
} from "@opengeni/db";
import type { ControlActivityServices as ActivityServices } from "../types";
import { RETAINED_PROCESS_PROBE_TIMEOUT, withRetainedProcessProbeTimeout } from "./probe-session";
import type { HistoricalModalSandboxLifecycleProbeFn } from "./types";

/** Tuples listed per sweep (random order, the next sweep lists again) and the
 * share of the reaper tick the probes may use, so the pass never crowds out
 * the orphan sweep and GC after it. A box the provider cannot yet prove gone is
 * re-probed on an exponential backoff instead of on every tick. */
const ENDED_EPOCH_BLOCKER_LIST_LIMIT = 200;

const ENDED_EPOCH_BLOCKER_SWEEP_BUDGET_MS = 60_000;

const ENDED_EPOCH_BLOCKER_BACKOFF_BASE_MS = 5 * 60_000;

const ENDED_EPOCH_BLOCKER_BACKOFF_MAX_MS = 6 * 60 * 60_000;

/** Per worker process: when each historical box may be probed again. */
export type EndedEpochProbeBackoff = Map<string, { failures: number; nextProbeAtMs: number }>;

/**
 * Settle open requests still recorded on a Modal box whose lease
 * epoch has ended (a legacy loss, or a cold commit that left them). Lease
 * succession alone proves nothing about the old box, so each exact tuple is
 * settled only after its historical sandbox is observed terminated. NotFound
 * is ambiguous here (deletion or a rotated Modal credential workspace) and,
 * like a running or unreachable box, keeps the rows for a later probe (with
 * backoff) or an operator.
 *
 * The same observation also ends a turn's wait on sandbox setup whose start
 * outcome is unknown: once the exact box all its setup ran on is terminated,
 * nothing it may have started can still run, so the turn's setup reruns its
 * idempotent preparation (`reconcileCompletedSandboxSetup`). A start that
 * failed before any process was recorded otherwise had nothing to exit and
 * stayed recovering forever.
 */
export async function settleEndedEpochBlockers(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  inspectHistoricalModalSandbox: HistoricalModalSandboxLifecycleProbeFn,
  backoff: EndedEpochProbeBackoff,
): Promise<void> {
  // Same scope as the Modal orphan sweep: no Modal API calls from workers of
  // a deployment that never configured Modal.
  if (settings.sandboxBackend !== "modal" && !settings.modalTokenId && !settings.modalTokenSecret) {
    return;
  }
  const startedAtMs = Date.now();
  // One observation per box: several tuples and turns can name the same box.
  const observed = new Map<string, string>();
  const kept: Record<string, number> = {};
  /** The box's status, or null when it is backing off or the budget is spent. */
  async function observe(
    instanceId: string,
    details: Record<string, unknown>,
  ): Promise<string | null> {
    const known = observed.get(instanceId);
    if (known !== undefined) return known;
    const nowMs = Date.now();
    if ((backoff.get(instanceId)?.nextProbeAtMs ?? 0) > nowMs) return null;
    if (nowMs - startedAtMs >= ENDED_EPOCH_BLOCKER_SWEEP_BUDGET_MS) return null;
    let status: string;
    try {
      status = (
        await withRetainedProcessProbeTimeout(
          inspectHistoricalModalSandbox(settings, instanceId, null),
        )
      ).status;
    } catch (error) {
      status = error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "error";
      observability.warn("sandbox reaper: ended-epoch box probe failed", {
        ...details,
        error: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : errorMessage(error),
      });
    }
    observed.set(instanceId, status);
    if (status === "terminated") {
      backoff.delete(instanceId);
    } else {
      deferEndedEpochProbe(backoff, instanceId);
      kept[status] = (kept[status] ?? 0) + 1;
    }
    return status;
  }

  let tuples: Awaited<ReturnType<typeof listEndedEpochWorkspaceBlockers>>;
  try {
    tuples = await listEndedEpochWorkspaceBlockers(db, { limit: ENDED_EPOCH_BLOCKER_LIST_LIMIT });
  } catch (error) {
    observability.warn("sandbox reaper: ended-epoch blocker inventory failed", {
      error: errorMessage(error),
    });
    tuples = [];
  }
  for (const tuple of tuples) {
    const instanceId = tuple.lostInstanceId;
    const details = {
      workspaceId: tuple.workspaceId,
      sandboxGroupId: tuple.sandboxGroupId,
      lostEpoch: tuple.lostEpoch,
      instanceId,
    };
    try {
      const status = await observe(instanceId, details);
      if (status !== "terminated") continue;
      const settled = await settleEndedEpochWorkspaceBlockers(db, tuple);
      if (settled) {
        observability.info("sandbox reaper: settled blockers of an ended lease epoch", {
          ...details,
          ...settled,
        });
      }
    } catch (error) {
      observability.warn("sandbox reaper: ended-epoch blocker settlement failed", {
        ...details,
        error: errorMessage(error),
      });
    }
  }

  let setups: Awaited<ReturnType<typeof listEndedEpochSandboxSetupUncertainties>>;
  try {
    setups = await listEndedEpochSandboxSetupUncertainties(db, {
      limit: ENDED_EPOCH_BLOCKER_LIST_LIMIT,
    });
  } catch (error) {
    observability.warn("sandbox reaper: ended-epoch setup inventory failed", {
      error: errorMessage(error),
    });
    setups = [];
  }
  for (const setup of setups) {
    const instanceId = setup.box.providerInstanceId;
    // A turn whose reconciliation is refused on a terminated box (for example
    // an ancestor is paused) backs off by turn, so it never re-probes per tick.
    const turnKey = `setup:${setup.turnId}:${setup.attemptId}`;
    if ((backoff.get(turnKey)?.nextProbeAtMs ?? 0) > Date.now()) continue;
    const details = {
      workspaceId: setup.workspaceId,
      sessionId: setup.sessionId,
      turnId: setup.turnId,
      sandboxGroupId: setup.sandboxGroupId,
      lostEpoch: setup.box.leaseEpoch,
      instanceId,
    };
    try {
      const status = await observe(instanceId, details);
      if (status !== "terminated") continue;
      const { reconciled } = await reconcileCompletedSandboxSetup(db, {
        accountId: setup.accountId,
        workspaceId: setup.workspaceId,
        sessionId: setup.sessionId,
        turnId: setup.turnId,
        attemptId: setup.attemptId,
        terminatedBox: setup.box,
      });
      if (reconciled) {
        backoff.delete(turnKey);
        observability.info(
          "sandbox reaper: resumed a turn whose unknown setup ran on a terminated box",
          details,
        );
      } else {
        deferEndedEpochProbe(backoff, turnKey);
      }
    } catch (error) {
      deferEndedEpochProbe(backoff, turnKey);
      observability.warn("sandbox reaper: ended-epoch setup reconciliation failed", {
        ...details,
        error: errorMessage(error),
      });
    }
  }
  if (Object.keys(kept).length) {
    observability.info("sandbox reaper: ended-epoch blockers kept without terminal proof", kept);
  }
}

function deferEndedEpochProbe(backoff: EndedEpochProbeBackoff, key: string): void {
  const failures = (backoff.get(key)?.failures ?? 0) + 1;
  backoff.set(key, {
    failures,
    nextProbeAtMs:
      Date.now() +
      Math.min(
        ENDED_EPOCH_BLOCKER_BACKOFF_MAX_MS,
        ENDED_EPOCH_BLOCKER_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16),
      ),
  });
}
