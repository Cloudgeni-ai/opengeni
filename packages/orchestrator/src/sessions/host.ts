import type { OrchestratorQuiescenceProof, OrchestratorSessionCounters } from "../sql/sessions";

/**
 * The contract between the session coordinator and a session workflow
 * (docs/postgres-orchestrator.md, "Interface"). The worker defines the
 * workflow (`runSessionLoop`); the coordinator runs one instance per claimed
 * session and gives it this host: durable signal counters, waits that may
 * park, fenced control activities and turn dispatch.
 *
 * The type parameters carry the workflow's own payloads; the engine treats
 * them as opaque JSON.
 */
export type SessionWorkflowTypes = {
  /** What one turn dispatch stores (`orchestrator_turn_dispatches.input`). */
  start: TurnDispatchStart;
  turnResult: unknown;
  peekInput: unknown;
  peekResult: unknown;
  goalResult: unknown;
};

export type SessionLoopInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  capacityWakeJitterMaxMs?: number;
};

/** The engine reads `attemptId` and hands `turn` to the turn activity. */
export type TurnDispatchStart = { attemptId: string; turn: unknown };

export type TurnOutcome<Result = unknown> =
  | { kind: "result"; result: Result }
  | { kind: "failure"; error: unknown };

export type AttachedTurn<Start extends TurnDispatchStart = TurnDispatchStart> = Start & {
  dispatchId: string;
};

export type WaitOptions = {
  /**
   * The deadline is durable (re-derived by the next peek, or recorded as
   * the hold): the host may park the loop instead of waiting in memory.
   */
  park?: { holdUntilMs?: number };
  /**
   * The loop only waits for this turn's outcome (or a control signal): the
   * host may park the loop while the turn runs, releasing its lease and
   * slot. The turn's settlement or a signal wakes the session, and the next
   * claim re-attaches to the turn.
   */
  parkTurn?: { dispatchId: string };
  signal?: AbortSignal;
};

export type SessionLoopHost<T extends SessionWorkflowTypes = SessionWorkflowTypes> = {
  input: SessionLoopInput;
  workflowId: string;
  /** `pg:` run id of this claim. */
  runId: string;
  counters(): OrchestratorSessionCounters;
  pendingProofs(): OrchestratorQuiescenceProof[];
  /** Resolve true when `predicate` holds, false at the timeout. */
  wait(
    predicate: () => boolean,
    timeoutMs: number | undefined,
    options?: WaitOptions,
  ): Promise<boolean>;
  /** Run a control activity under the session's lease. */
  control<R>(name: string, input: unknown): Promise<R>;
  /** Fenced peek: `{ kind: "deleted" }` once this loop no longer owns the session. */
  peek(input: T["peekInput"]): Promise<T["peekResult"]>;
  maybeContinueGoal(input: unknown): Promise<T["goalResult"]>;
  turn: {
    dispatch(start: T["start"]): Promise<string>;
    outcome(dispatchId: string): Promise<TurnOutcome<T["turnResult"]>>;
    cancel(dispatchId: string): Promise<void>;
    processed(dispatchId: string): Promise<void>;
  };
  /** Compare-and-set close; false when a signal landed and the loop must go on. */
  close(options?: { remove?: boolean }): Promise<boolean>;
  /** True when the last peek's `deleted` came from the ownership fence. */
  fenced(): boolean;
  removeProof(key: string): Promise<void>;
  /**
   * The decision a settlement already applied for this exact attempt, read
   * when this loop's settlement answers `stale`: the loop that settled it may
   * have stopped before it cancelled the turn.
   */
  appliedSettlement?(attemptId: string): Promise<"paused" | "continue" | null>;
  /** A turn this session dispatched whose outcome no loop processed yet. */
  attached?: AttachedTurn<T["start"]>;
  /** A recorded post-turn hold still running at claim time. */
  holdUntilMs?: number | null;
  /**
   * This claim was made due by the row's durable timer (no signal since it
   * was set): the deadline it fired at.
   */
  resumedByTimerAtMs?: number;
  /** Now on the database clock (durable deadlines are compared with its now()). */
  now(): number;
  random(): number;
  /** Fields are ids and counts; they go into the message text (orchestratorLogMessage). */
  warn(
    message: string,
    fields?: Record<string, string | number | boolean | null | undefined>,
  ): void;
};

/** A session workflow: runs until the session closes or the host stops it. */
export type SessionWorkflow = (host: SessionLoopHost) => Promise<void>;
