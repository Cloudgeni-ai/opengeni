import { AsyncResource } from "node:async_hooks";
import { RUNNING_TURN_CHECK_INTERVAL_MS } from "@opengeni/core";
import { readRunningTurnSignals, type Database } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { safeErrorDiagnostic } from "./agent-turn/errors/diagnostics";
import { forEachWithConcurrency } from "./sandbox-lease/sweep-support";

/** A check older than this no longer vouches for a turn. */
const CURRENT_FOR_MS = RUNNING_TURN_CHECK_INTERVAL_MS * 2.5;
/** Workspaces read side by side, so reads that hang cannot take a worker's connections. */
const MAX_READS = 4;

// The timer serves every turn, so it must not keep the caller context (trace,
// residency, shared reads) of the turn that happened to start it.
const outsideCallerContext = AsyncResource.bind(<T>(operation: () => T): T => operation());

export type RunningTurn = { accountId: string; workspaceId: string; attemptId: string };

export type RunningTurnCheckListener = {
  /** The attempt was interrupted or ended. Called once; the check stops there. */
  onEnded?: () => void;
  /** A Steer may be waiting. Called at every check that sees one. */
  onMayHaveSteer?: () => void;
};

export type RunningTurnCheck = {
  /** Whether a recent check read this turn. False while checks fail or stall. */
  current(): boolean;
  close(): void;
};

type Watched = { attemptId: string; listener: RunningTurnCheckListener; checkedAt: number };

type Workspace = {
  accountId: string;
  workspaceId: string;
  turns: Set<Watched>;
  reading: boolean;
  failing: boolean;
};

/**
 * The safety net under live events for all the turns this worker runs: one
 * small read per workspace every few seconds, however many turns run there.
 * Live events still announce a Stop or a Steer at once. Workspaces are read
 * apart from each other: one whose read hangs or fails delays no other.
 */
export class RunningTurnChecks {
  private readonly workspaces = new Map<string, Workspace>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private reads = 0;

  constructor(
    private readonly db: Database,
    private readonly options: { onError?: (error: unknown) => void; now?: () => number } = {},
  ) {}

  watch(turn: RunningTurn, listener: RunningTurnCheckListener): RunningTurnCheck {
    const key = `${turn.accountId}/${turn.workspaceId}`;
    let workspace = this.workspaces.get(key);
    if (!workspace) {
      workspace = {
        accountId: turn.accountId,
        workspaceId: turn.workspaceId,
        turns: new Set(),
        reading: false,
        failing: false,
      };
      this.workspaces.set(key, workspace);
    }
    const { turns } = workspace;
    const entry = { attemptId: turn.attemptId, listener, checkedAt: Number.NEGATIVE_INFINITY };
    turns.add(entry);
    this.timer ??= outsideCallerContext(() => {
      const timer = setInterval(() => void this.check(), RUNNING_TURN_CHECK_INTERVAL_MS);
      timer.unref?.();
      return timer;
    });
    return {
      current: () => turns.has(entry) && this.now() - entry.checkedAt <= CURRENT_FOR_MS,
      close: () => {
        turns.delete(entry);
        this.stopWhenIdle();
      },
    };
  }

  async check(): Promise<void> {
    // A read that hangs leaves its turns without a current check, which is what
    // their heartbeat acts on; a second read would only wait behind it.
    const due = [...this.workspaces.values()].filter((workspace) => !workspace.reading);
    const free = MAX_READS - this.reads;
    if (free <= 0) return;
    await forEachWithConcurrency(due, free, async (workspace) => {
      if (workspace.reading || workspace.turns.size === 0) return;
      workspace.reading = true;
      this.reads += 1;
      try {
        await this.checkWorkspace(workspace);
      } finally {
        workspace.reading = false;
        this.reads -= 1;
        this.stopWhenIdle();
      }
    });
  }

  private async checkWorkspace(workspace: Workspace): Promise<void> {
    const { accountId, workspaceId, turns } = workspace;
    const asked = [...turns];
    // What commits after this moment may be missing from the answer.
    const startedAt = this.now();
    try {
      const signals = new Map(
        (
          await readRunningTurnSignals(this.db, {
            accountId,
            workspaceId,
            attemptIds: [...new Set(asked.map((turn) => turn.attemptId))],
          })
        ).map((signal) => [signal.attemptId, signal]),
      );
      workspace.failing = false;
      for (const turn of asked) {
        const signal = signals.get(turn.attemptId);
        // Nothing vouches for a turn the answer does not know.
        if (!signal || !turns.has(turn)) continue;
        turn.checkedAt = startedAt;
        if (signal.ended) {
          turns.delete(turn);
          turn.listener.onEnded?.();
        } else if (signal.mayHaveSteer) {
          turn.listener.onMayHaveSteer?.();
        }
      }
    } catch (error) {
      if (!workspace.failing) this.options.onError?.(error);
      workspace.failing = true;
    }
  }

  private stopWhenIdle(): void {
    for (const [key, workspace] of this.workspaces) {
      // One that is being read stays, so it is never read twice at once.
      if (workspace.turns.size === 0 && !workspace.reading) this.workspaces.delete(key);
    }
    if ([...this.workspaces.values()].some((workspace) => workspace.turns.size > 0)) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
  }
}

const checksByDatabase = new WeakMap<Database, RunningTurnChecks>();

/** The one set of checks for the turns that share this worker's database client. */
export function runningTurnChecks(db: Database, observability: Observability): RunningTurnChecks {
  let checks = checksByDatabase.get(db);
  if (!checks) {
    checks = new RunningTurnChecks(db, {
      onError: (error) =>
        observability.warn("running turn check failed", safeErrorDiagnostic(error)),
    });
    checksByDatabase.set(db, checks);
  }
  return checks;
}
