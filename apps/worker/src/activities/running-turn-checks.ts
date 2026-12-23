import { AsyncResource } from "node:async_hooks";
import { RUNNING_TURN_CHECK_INTERVAL_MS } from "@opengeni/core";
import { readRunningTurnSignals, type Database } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { safeErrorDiagnostic } from "./agent-turn/errors/diagnostics";

/** A check older than this no longer vouches for a turn. */
const CURRENT_FOR_MS = RUNNING_TURN_CHECK_INTERVAL_MS * 2.5;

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

type Watched = RunningTurn & {
  listener: RunningTurnCheckListener;
  checkedAt: number;
};

/**
 * The safety net under live events for all the turns this worker runs: one
 * small read per workspace every few seconds, however many turns run there.
 * Live events still announce a Stop or a Steer at once.
 */
export class RunningTurnChecks {
  private readonly watched = new Set<Watched>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private checking = false;
  private failing = false;

  constructor(
    private readonly db: Database,
    private readonly options: { onError?: (error: unknown) => void; now?: () => number } = {},
  ) {}

  watch(turn: RunningTurn, listener: RunningTurnCheckListener): RunningTurnCheck {
    const entry: Watched = {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      attemptId: turn.attemptId,
      listener,
      checkedAt: Number.NEGATIVE_INFINITY,
    };
    this.watched.add(entry);
    this.timer ??= outsideCallerContext(() => {
      const timer = setInterval(() => void this.check(), RUNNING_TURN_CHECK_INTERVAL_MS);
      timer.unref?.();
      return timer;
    });
    return {
      current: () => this.watched.has(entry) && this.now() - entry.checkedAt <= CURRENT_FOR_MS,
      close: () => this.remove(entry),
    };
  }

  async check(): Promise<void> {
    // A stalled read leaves every turn without a current check, which is what
    // its heartbeat acts on; a second read would only wait behind it.
    if (this.checking) return;
    this.checking = true;
    try {
      const workspaces = new Map<string, Watched[]>();
      for (const turn of this.watched) {
        const key = `${turn.accountId}/${turn.workspaceId}`;
        const turns = workspaces.get(key);
        if (turns) turns.push(turn);
        else workspaces.set(key, [turn]);
      }
      for (const turns of workspaces.values()) await this.checkWorkspace(turns);
    } finally {
      this.checking = false;
    }
  }

  private async checkWorkspace(turns: Watched[]): Promise<void> {
    const { accountId, workspaceId } = turns[0]!;
    // What commits after this moment may be missing from the answer.
    const startedAt = this.now();
    try {
      const signals = new Map(
        (
          await readRunningTurnSignals(this.db, {
            accountId,
            workspaceId,
            attemptIds: [...new Set(turns.map((turn) => turn.attemptId))],
          })
        ).map((signal) => [signal.attemptId, signal]),
      );
      this.failing = false;
      for (const turn of turns) {
        if (!this.watched.has(turn)) continue;
        turn.checkedAt = startedAt;
        const signal = signals.get(turn.attemptId);
        if (signal?.ended) {
          this.remove(turn);
          turn.listener.onEnded?.();
        } else if (signal?.mayHaveSteer) {
          turn.listener.onMayHaveSteer?.();
        }
      }
    } catch (error) {
      if (!this.failing) this.options.onError?.(error);
      this.failing = true;
    }
  }

  private remove(entry: Watched): void {
    this.watched.delete(entry);
    if (this.watched.size > 0) return;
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
