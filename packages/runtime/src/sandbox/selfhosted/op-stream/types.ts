import type { ExecResponse, OpExit, OperationResourcePolicy } from "@opengeni/agent-proto";
import type { BoundedOutput } from "../../output-truncation";
import type { ConnectionCurrent } from "../control-replay";
import type { ControlRpc } from "../control-rpc";
import type { OpStreamTransport } from "../op-transport";
import type { SelfhostedRetryClock } from "../retry-policy";
import type { OpReadCheckpoints } from "./read-checkpoints";

/**
 * The durable-resume journal the worker adapts onto Temporal (design delta Δ1:
 * the attach generation is `Info.currentAttemptScheduledTimestampMs` — strictly
 * monotonic across worker-death redispatches, which `Info.attempt` is NOT under
 * `maximumAttempts: 1`). `persistSettled` folds the op's settled frontier into
 * the activity heartbeat details and MUST complete before the wire final ack
 * (the durable-before-wire-ack gate); the default no-journal client (tests,
 * non-activity callers) uses generation "1" and skips persistence.
 */
export interface OpStreamJournal {
  /** The consumer's attach generation (u64 decimal string). */
  attachGeneration(): string;
  /** Durably record `opId` as settled at `exitSeq` BEFORE its final ack. */
  persistSettled(opId: string, exitSeq: string): void | Promise<void>;
}

export interface OpStreamExecClientDeps {
  workspaceId: string;
  agentId: string;
  /** Exact live daemon instance pinned at operation admission. */
  connectionInstanceId: string;
  /** The lease/active epoch every ControlRequest is fenced under. */
  epoch: number;
  /** The rpc request/reply seam (OpStart/OpQuery/OpAttach ride here). */
  controlRpc: ControlRpc;
  /** The exact claimed process RPC subject. */
  rpcSubject: string;
  /** The frame/ack seam (subscribe + publish). */
  transport: OpStreamTransport;
  journal?: OpStreamJournal;
  windowBytes?: number;
  /** Control-op round-trip timeout for OpStart/OpQuery/OpAttach (the SHORT
   *  control budget, not the exec deadline). */
  controlTimeoutMs: number;
  /** See `OP_STREAM_CAPTURE_BATCH_UNITS`; overridable for tests. */
  captureBatchUnits?: number;
  /** The retry clock (sleep + jitter), injected for deterministic tests. */
  retryClock: SelfhostedRetryClock;
  ackIntervalMs?: number;
  silenceTimeoutMs?: number;
  reconnectHoldMs?: number;
  /** See `OP_START_UNANSWERED_MS`; overridable for tests. 0 turns it off. */
  startUnansweredMs?: number;
  /** Per-connection policy snapshot attached only to OpStart. Lifecycle controls
   * identify an already-admitted operation and must not imply a policy change. */
  resourcePolicy?: OperationResourcePolicy;
  /** Revalidate the exact live route/authority immediately before every
   * physical OpStart dispatch. An already-accepted or outcome-ambiguous
   * operation never calls this hook again. It returns the connection
   * generation the route holds now, when known: the connection may have
   * changed hands and come back to this same process (A, then B, then A). */
  revalidateBeforeStartRetry?: () => string | undefined | void | Promise<string | undefined | void>;
  /** Whether the pinned connection instance is still the agent's live one;
   * see ControlRpc. Once it is not, another agent process holds the
   * connection, and the op's outcome is unknown to this client. */
  connectionCurrent?: ConnectionCurrent;
  /** Where running reads keep how far they got. A caller that builds a client
   * per read passes one that outlives them (see `OpReadCheckpoints`). */
  readCheckpoints?: OpReadCheckpoints;
  /** The runner serves `OpRelease` (`capabilities.op_release`; every compute
   * agent does): a durably stored op is released in one answered exchange.
   * Without it the op is released by a final ACK. */
  outputReleaseSupported?: boolean;
  /** The connection generation of the pinned connection instance, from the
   * same enrollment snapshot. Sent in every OpStart: the runner stores it
   * with the op and reports it in its operation inventory. */
  connectionGeneration?: string;
}

/** A command's output as its consumer holds it when its caller shows only a
 *  shortened text: the size of this does not grow with what is printed. */
export type OpStreamBoundedOutput = { stdout: BoundedOutput; stderr: BoundedOutput };

/** A completed op-stream exec: the SDK-facing response plus the healing
 *  telemetry the session folds into its op observation. */
export interface OpStreamExecOutcome {
  response: ExecResponse;
  /** Set for an exec with a bounded output, instead of the response's stdout
   *  and stderr, which are then empty. */
  boundedOutput?: OpStreamBoundedOutput;
  /** Verified retained exit, for collectors; never projected into shell output. */
  terminalExit?: OpExit;
  /** Runner transport failure is independent of the process exit code. */
  failure?: Pick<OpExit, "failureCode" | "failureDetail">;
  /** Attach/query heals that occurred after streaming began (gap replays,
   *  silence probes that re-attached). >0 marks the op `healed`. */
  heals: number;
  /** OpStart-level retries (draining/blip) before the op was accepted. */
  startRetries: number;
  /** Total reassembled Data payload bytes (the observer's replyBytes). */
  replyBytes: number;
}

export type OpStreamExecResult =
  | { status: "completed"; outcome: OpStreamExecOutcome }
  | {
      status: "running";
      opId: string;
      stdout: Uint8Array;
      stderr: Uint8Array;
      /** As in `OpStreamExecOutcome`. */
      boundedOutput?: OpStreamBoundedOutput;
      heals: number;
      startRetries: number;
      replyBytes: number;
      /** Terminal proof may race durable adoption. The caller must settle the
       * adopted command but still return only its background receipt. Absent
       * when not all of the output was captured: the command's next read or
       * its collector proves the end then. */
      terminal?: {
        outcome: OpStreamExecOutcome;
        exitSeq: string;
        outputReceipt?: OpStreamOutputReceipt;
      };
    };

/** Produced only after contiguous replay, byte verification and awaited capture.
 * The caller must persist this under its exact command before releasing output. */
export type OpStreamOutputReceipt = { exitSeq: string; attachGeneration: string };

/**
 * The shortest foreground wait before an early yield (`yieldSignal`) returns a
 * background handle, counted from when the op is running: about one model
 * round trip of Steer latency, while a quick command still returns inline.
 */
export const OP_STREAM_EARLY_YIELD_GRACE_MS = 1_000;

export type OpStreamYieldOptions = {
  yieldMs: number;
  /** Ends the yield window early (a Steer is waiting); the op keeps running. */
  yieldSignal?: AbortSignal;
  /** Durable ownership transfer. It runs while the exact consumer is still
   * attached; returning a running result is forbidden until this resolves. */
  onYield: () => void | Promise<void>;
  captureOutput?: (frames: OpStreamOutputFrame[]) => Promise<void>;
  /** Also yield as soon as every frame the runner had retained when this
   * consumer attached has been applied: a look at a running command returns
   * the output produced so far, however long it is, and no more. */
  untilCaughtUp?: boolean;
};

export type OpStreamOutputFrame = { sequence: string; stream: "stdout" | "stderr"; chunk: string };
