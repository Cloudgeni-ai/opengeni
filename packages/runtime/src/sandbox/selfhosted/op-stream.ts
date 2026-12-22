// The op-stream EXEC client (op-stream protocol v1.1, server half; PROTOCOL.md
// + ENGINE-INTEGRATION.md step 6 in .agent/).
//
// Replaces monolithic exec request/reply with sequenced, acked,
// credit-flowed frames when the runner advertises `Capabilities.op_stream` AND
// the server flag is on. What it buys, in order of importance:
//
//   * ATTACH-NOT-RERUN (B1/B2): the op id is durable (`{tool_call_id}:{ordinal}`)
//     and OpStart is idempotent by it — a re-dispatched turn that re-executes the
//     same function_call COLLECTS the already-running/completed op instead of
//     re-running the command. The at-least-once re-run hazard dies here.
//   * No reply-size wall: output streams in ≤128 KiB frames; the runner retains
//     ring→spool for replay, and a too-big stream fails TYPED (OP_OVERFLOW with
//     exact counters), never silently truncated.
//   * Blip tolerance: a connection loss detaches, never kills; frames resume via
//     OpAttach replay (gap-triggered attach is a ROUTINE heal, incl. seq-0 loss).
//
// ACK POLICY (design delta Δ2, DESIGN-OPSTREAM-CLIENT.md): mid-op acks are
// CREDIT-ONLY — `OpAck{acked_seq: 0, credit_bytes: received_total + window}`.
// The runner FREES retained frames at acked_seq, and a re-dispatched consumer
// must reassemble from seq 0 (its predecessor's buffered bytes died with it),
// so no mid-op acked_seq > 0 is ever durably backed. Credit is an ABSOLUTE
// window replacement on the wire, so growing it keeps the child flowing while
// the runner retains everything (bounded by its ring+spool quotas — the honest
// output ceiling, typed when hit). The acked frontier advances exactly once,
// at the FINAL ack, after the consumed result is durable (the hard gate's
// ordering: result durable → journal persist → wire final ack — see
// `finalizeSettledOps`).
//
// Everything above the transport is unchanged: the caller builds the same
// `ExecRequest`, receives the same `ExecResponse` shape, and every failure is a
// `SelfhostedControlError` in the existing taxonomy so the fault renderer and
// the op observer behave identically across the transport swap.

import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import { currentOpToolCallId } from "../op-correlation";
import { CONTROL_REPLY_RECOVERY_MS } from "./control-replay";
import {
  ControlRequest,
  ErrorCode,
  OpAck,
  OpChannel,
  OpFrame,
  OpLostReason,
  OpState,
  type ExecRequest,
  type ExecResponse,
  type OperationResourcePolicy,
  type OpExit,
  type OpStatus,
} from "@opengeni/agent-proto";
import {
  agentErrorToControlError,
  commandOutcomeUnknownAfterReplacementAgentError,
  isAgentNotAnswered,
  AGENT_UNRESPONSIVE_DETAIL_KEY,
  NEVER_SENT_DETAIL_KEY,
  SelfhostedControlError,
  timeoutAgentError,
  withoutWaking,
  type ControlRpc,
} from "./control-rpc";
import { selfhostedRetryBackoffMs, type SelfhostedRetryClock } from "./retry-policy";
import {
  opAckSubject,
  opFrameSubject,
  OpStreamUnavailableError,
  type OpStreamSubscription,
  type OpStreamTransport,
} from "./op-transport";

/** Initial send-credit window (bytes) when the caller does not size it. Matches
 *  the wire default OpStart advertises (~4 MiB). */
export const OP_STREAM_DEFAULT_WINDOW_BYTES = 4 * 1024 * 1024;
/** Decoded output (UTF-16 code units) a read of a known op holds before it
 *  stores the batch through its capture. No credit is granted while a batch
 *  is being stored, so the runner pauses and the read holds about one batch
 *  plus one window, however much output the runner retained. */
export const OP_STREAM_CAPTURE_BATCH_UNITS = 2 * 1024 * 1024;
/** What one decoded frame costs beyond its text, in UTF-16 units, so a flood
 *  of tiny frames reaches the batch bound by memory, not only by characters. */
const OP_STREAM_FRAME_OVERHEAD_UNITS = 64;
/** Cumulative-ack repetition cadence while an op is live (ruling M1: acks are
 *  best-effort and healed by repetition). */
export const OP_STREAM_ACK_INTERVAL_MS = 5_000;
/** Frame-silence threshold before the client starts probing with OpQuery. The
 *  runner emits Progress every 5s while an op is alive and quiet, so 30s of
 *  TOTAL silence means frames are not reaching us (or the op is gone). */
export const OP_STREAM_SILENCE_TIMEOUT_MS = 30_000;
/** How long a silent op is held open across a machine reconnect window before
 *  the client fails it typed (PROTOCOL liveness rule: hold ≤120s, then only a
 *  definitive answer fails the op). */
export const OP_STREAM_RECONNECT_HOLD_MS = 120_000;
/** How long a command's start may go without any answer from the agent
 *  before the client stops waiting for it and fails it typed
 *  (`AGENT_UNRESPONSIVE_DETAIL_KEY`). Every answer, a DRAINING refusal included,
 *  starts the wait again, so a busy agent is never cut off. It covers a compute
 *  host's 120 s hold of a request to a waking or restarting sandbox, plus a
 *  reply-recovery round, and stops the start's retries long before their
 *  15-minute resend horizon. */
export const OP_START_UNANSWERED_MS = 180_000;
/** A consumer that stops following a retained op detaches it (`OpAck.detach`):
 * the runner stops sending frames nobody receives and keeps draining the child
 * into retention, bounded by its ring/spool quotas, so a noisy command reaches
 * the existing typed OP_OVERFLOW terminal instead of stalling forever merely
 * because the turn that launched it finished. Runners without the field read
 * this complete uint64 credit range instead and keep draining by streaming. */
const OP_STREAM_BACKGROUND_CREDIT_BYTES = "18446744073709551615";
/** The out-of-order stash is a disposable replay optimization, never retained
 *  command output. Bound it in bytes to two live-flow windows per op: a gap that
 *  outgrows that cache drops the cache and heals from the runner's authoritative
 *  retention log. This scales with the negotiated stream window and cannot turn
 *  100 concurrent quiet gaps into a multi-gigabyte frame-count allocation. */
const OP_STREAM_STASH_WINDOW_MULTIPLIER = 2;
/** OpStart DRAINING retry budget (retry-policy.ts): op start is not
 *  latency-critical and a saturated machine should queue, not fail. OpStart
 *  is idempotent by op id, so pre-dispatch timeout blips are also safe to
 *  re-issue with the same small bounded budget. */
const OP_START_DRAINING_MAX_RETRIES = 10;
const OP_START_BLIP_MAX_RETRIES = 3;

/** No OpStart for an op reaches an agent later than this after its first
 *  start attempt: attempts stop early enough that each one's reply recovery
 *  ends within it, and the agent refuses a delivery past its recovery
 *  deadline. An agent keeps the id of every op it started for longer than
 *  this after the op is gone (released, final-acked or evicted), so a late
 *  start answers that op and never runs it again. */
export const OP_START_RESEND_HORIZON_MS = 15 * 60 * 1000;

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
  connectionCurrent?: () => Promise<boolean>;
  /** The runner serves `OpRelease` (`capabilities.op_release`; every compute
   * agent does): a durably stored op is released in one answered exchange.
   * Without it the op is released by a final ACK. */
  outputReleaseSupported?: boolean;
  /** The connection generation of the pinned connection instance, from the
   * same enrollment snapshot. Sent in every OpStart: the runner stores it
   * with the op and reports it in its operation inventory. */
  connectionGeneration?: string;
}

/** A completed op-stream exec: the SDK-facing response plus the healing
 *  telemetry the session folds into its op observation. */
export interface OpStreamExecOutcome {
  response: ExecResponse;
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
      heals: number;
      startRetries: number;
      replyBytes: number;
      /** Terminal proof may race durable adoption. The caller must settle the
       * adopted command but still return only its background receipt. */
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

export type ExactSelfhostedOpControlInput = {
  controlRpc: ControlRpc;
  rpcSubject: string;
  opId: string;
  controlTimeoutMs: number;
  /** Stops waiting once the subject's connection was replaced; see ControlRpc. */
  connectionCurrent?: () => Promise<boolean>;
};

async function exactSelfhostedOpControl(
  input: ExactSelfhostedOpControlInput,
  operation: "query" | "cancel" | { release: string },
): Promise<OpStatus> {
  const name = typeof operation === "string" ? operation : "release";
  const requestId = crypto.randomUUID();
  const response = await input.controlRpc.request(
    input.rpcSubject,
    {
      requestId,
      // Exact lifecycle control is pinned by subject + op id. It deliberately
      // bypasses the mutable session-route epoch so a later machine swap cannot
      // fence observation/cancellation of an already-adopted command.
      epoch: 0,
      resourcePolicy: undefined,
      op:
        operation === "query"
          ? { $case: "opQuery", opQuery: { opId: input.opId } }
          : operation === "cancel"
            ? { $case: "opCancel", opCancel: { opId: input.opId } }
            : { $case: "opRelease", opRelease: { opId: input.opId, exitSeq: operation.release } },
    },
    {
      timeoutMs: input.controlTimeoutMs,
      ...(input.connectionCurrent ? { connectionCurrent: input.connectionCurrent } : {}),
    },
  );
  if (response.error || !response.result) {
    throw agentErrorToControlError(
      response.error ?? {
        code: ErrorCode.ERROR_CODE_PROTOCOL,
        message: `op-stream ${name} returned an empty result`,
        retryable: false,
        detail: {},
      },
      requestId,
    );
  }
  if (response.result.$case !== "opStatus") {
    throw protocolError(`op-stream ${name}: unexpected result ${response.result.$case}`);
  }
  if (response.result.opStatus.opId !== input.opId) {
    throw protocolError(`op-stream ${name}: status identity mismatch for ${input.opId}`);
  }
  return response.result.opStatus;
}

/** Query one durably adopted operation at its immutable physical locator. */
export async function querySelfhostedOp(input: ExactSelfhostedOpControlInput): Promise<OpStatus> {
  return await exactSelfhostedOpControl(input, "query");
}

/** Cancel one durably adopted operation at its immutable physical locator. */
export async function cancelSelfhostedOp(input: ExactSelfhostedOpControlInput): Promise<OpStatus> {
  return await exactSelfhostedOpControl(input, "cancel");
}

/** Release one adopted operation's retained output in one answered exchange
 * (`OpRelease`, for runners advertising `capabilities.op_release`), once the
 * caller has durably stored all of it through the terminal frame `exitSeq`.
 * The runner drops the op at once and confirms it in its answer: "released"
 * when it dropped the op (now, or on an earlier duplicate release), and
 * "not_retained" when it no longer kept the op for another reason. Either way
 * nothing is left on the runner for a later pass to observe. Any other answer
 * (still running, or a different terminal frame) released nothing and throws.
 * It is housekeeping, sent without waking (`requestWithoutWaking`):
 * "not_answered" when the agent did not answer, which records nothing; the
 * agent's own operation inventory releases it later, while it is talking.
 * Never starts, cancels or replays anything. */
export async function releaseSelfhostedOpOutput(
  input: ExactSelfhostedOpControlInput & { exitSeq: string },
): Promise<"released" | "not_retained" | "not_answered"> {
  if (!/^[1-9][0-9]{0,19}$/.test(input.exitSeq) || BigInt(input.exitSeq) > 18446744073709551615n)
    throw protocolError("op-stream release: invalid retained frontier");
  let status: OpStatus;
  try {
    status = await exactSelfhostedOpControl(
      { ...input, controlRpc: withoutWaking(input.controlRpc) },
      { release: input.exitSeq },
    );
  } catch (error) {
    if (isAgentNotAnswered(error)) return "not_answered";
    throw error;
  }
  if (status.state !== OpState.OP_STATE_LOST)
    throw protocolError("op-stream release: durable exit frontier disagrees with runner");
  return status.lostReason === OpLostReason.OP_LOST_REASON_RELEASED ? "released" : "not_retained";
}

/** One op settled but not yet final-acked (awaiting its result's durable point). */
interface SettledOp {
  opId: string;
  exitSeq: string;
  generation: string;
  toolCallId: string | null;
}

const OP_CHANNEL_NAMES: Partial<Record<OpChannel, "stdout" | "stderr">> = {
  [OpChannel.OP_CHANNEL_STDOUT]: "stdout",
  [OpChannel.OP_CHANNEL_STDERR]: "stderr",
};

/**
 * The per-session op-stream exec client. One instance per `SelfhostedSession`;
 * `exec()` runs one op end-to-end; `finalizeSettledOps()` is the durability hook
 * that advances the acked frontier durably (journal) and then on the wire.
 */
export class OpStreamExecClient {
  private readonly deps: OpStreamExecClientDeps;
  private readonly settled: SettledOp[] = [];
  private readonly inFlight = new Set<string>();
  private readonly readCheckpoints = new Map<string, OpReadCheckpoint>();
  /** Ops an agent has acknowledged through this client: it accepted the
   *  start, or reported the op's status. Carried into recovery reads so a
   *  replacement during one says what is known about the start. */
  private readonly acknowledgedOps = new Set<string>();
  private finalization: Promise<void> = Promise.resolve();
  private lastReadGeneration = 0n;

  constructor(deps: OpStreamExecClientDeps) {
    this.deps = deps;
  }

  private generation(): string {
    return this.deps.journal?.attachGeneration() ?? "1";
  }

  private acknowledgement(opId: string): OpAcknowledgement {
    return {
      known: this.acknowledgedOps.has(opId),
      record: () => this.acknowledgedOps.add(opId),
    };
  }

  /** Adopted-command reads are new consumers, not recovery of the launching
   * activity. Use the same epoch-millisecond generation domain as reconciliation
   * so a later owning-runtime read can follow a reaper attach. Execution and
   * its recovery continue to use the immutable journal generation. Equal
   * generations are accepted by the runner; never decrease within this client. */
  private readGeneration(): string {
    const journal = BigInt(this.generation());
    const now = BigInt(Date.now());
    this.lastReadGeneration = [this.lastReadGeneration, journal, now].reduce(
      (highest, generation) => (generation > highest ? generation : highest),
      1n,
    );
    return this.lastReadGeneration.toString();
  }

  /**
   * Cancel an exec by its durable op id. OpCancel is idempotent and also acts
   * as a cancel-before-start tombstone, so calling this while OpStart is still
   * racing is safe: the runner either kills the accepted process tree or
   * refuses the later start without spawning it.
   */
  async cancel(opId: string): Promise<void> {
    const response = await this.deps.controlRpc.request(
      this.deps.rpcSubject,
      {
        requestId: crypto.randomUUID(),
        epoch: this.deps.epoch,
        resourcePolicy: undefined,
        op: { $case: "opCancel", opCancel: { opId } },
      },
      {
        timeoutMs: this.deps.controlTimeoutMs,
        ...(this.deps.connectionCurrent ? { connectionCurrent: this.deps.connectionCurrent } : {}),
      },
    );
    if (response.error || !response.result) {
      throw agentErrorToControlError(
        response.error ?? {
          code: ErrorCode.ERROR_CODE_PROTOCOL,
          message: "op-stream cancel returned an empty result",
          retryable: false,
          detail: {},
        },
      );
    }
    if (response.result.$case !== "opStatus") {
      throw protocolError(`op-stream cancel: unexpected result ${response.result.$case}`);
    }
  }

  /** Read terminal custody proof from this operation's pinned runner. */
  async query(opId: string): Promise<OpStatus> {
    return await querySelfhostedOp({
      controlRpc: this.deps.controlRpc,
      rpcSubject: this.deps.rpcSubject,
      opId,
      controlTimeoutMs: this.deps.controlTimeoutMs,
    });
  }

  /**
   * Run one exec over the op stream. `opId` is the durable id (B1) — a re-issue
   * with the same id attaches instead of re-running. `deadlineMs` is the exec
   * process budget (relative); the runner's enforcement is authoritative.
   * `wallMs` is the client-side give-up wall (deadline + reply grace); 0 means
   * no duration wall. Liveness probing and explicit cancellation still apply.
   */
  async exec(
    opId: string,
    exec: ExecRequest,
    deadlineMs: number,
    wallMs: number,
  ): Promise<OpStreamExecOutcome> {
    const result = await this.execWithYield(opId, exec, deadlineMs, wallMs, null);
    if (result.status !== "completed") {
      throw protocolError("op-stream terminal exec unexpectedly yielded");
    }
    return result.outcome;
  }

  /** Run an exec that may transfer to durable session ownership after one
   * bounded model-facing wait. Adoption is inside the live consumer boundary:
   * a failure cancels the exact op and waits for terminal proof before throwing,
   * so an outcome-unknown command is never forgotten or replayed. */
  async execWithYield(
    opId: string,
    exec: ExecRequest,
    deadlineMs: number,
    wallMs: number,
    yieldOptions: OpStreamYieldOptions | null,
  ): Promise<OpStreamExecResult> {
    if (this.inFlight.has(opId)) {
      throw new SelfhostedControlError({
        message: `op-stream exec: duplicate concurrent op id ${opId}`,
        code: ErrorCode.ERROR_CODE_PROTOCOL,
        reason: null,
        retryable: false,
      });
    }
    this.inFlight.add(opId);
    const toolCallId = currentOpToolCallId();
    try {
      const consumer = new OpConsumer(
        this.deps,
        opId,
        this.generation(),
        undefined,
        this.acknowledgement(opId),
      );
      try {
        const result = await consumer.run(exec, deadlineMs, wallMs, yieldOptions);
        if (result.status === "completed") {
          this.acknowledgedOps.delete(opId);
          const settled: SettledOp = {
            opId,
            exitSeq: result.exitSeq,
            generation: consumer.generation,
            toolCallId,
          };
          this.settled.push(settled);
          // An op no tool call owns has a random id that nothing can name
          // again: a re-dispatch mints a new one, and its caller holds the
          // whole result in memory now. Retaining it serves no reader, so it
          // is released at once instead of waiting for a durability hook its
          // caller may never reach.
          if (toolCallId === null) this.releaseUnowned(settled);
          return { status: "completed", outcome: result.outcome };
        }
        return result;
      } finally {
        consumer.teardown();
      }
    } finally {
      this.inFlight.delete(opId);
    }
  }

  /** Observe an already-adopted operation. Never issues OpStart, cancellation,
   * final ACK, or terminal model-observation acknowledgment. Output is delivered
   * through captureOutput, not accumulated in response stdout/stderr. Successful
   * running reads reuse local integrity state; a new client replays from zero.
   * `untilCaughtUp` ends a running read once it holds everything the runner had
   * retained when it attached, rather than only at `yieldMs`. */
  async readExisting(
    opId: string,
    yieldMs: number,
    captureOutput: (frames: OpStreamOutputFrame[]) => Promise<void>,
    options: { untilCaughtUp?: boolean } = {},
  ): Promise<
    OpStreamExecResult & { replaySequence: string; outputReceipt?: OpStreamOutputReceipt }
  > {
    if (this.inFlight.has(opId)) throw protocolError("op-stream read: duplicate concurrent op id");
    const consumer = new OpConsumer(
      this.deps,
      opId,
      this.readGeneration(),
      this.readCheckpoints.get(opId),
      this.acknowledgement(opId),
    );
    this.inFlight.add(opId);
    this.readCheckpoints.delete(opId);
    try {
      let result: Awaited<ReturnType<OpConsumer["run"]>>;
      try {
        result = await consumer.run(null, 0, Math.max(yieldMs + this.deps.controlTimeoutMs, 1000), {
          yieldMs: Math.max(1, yieldMs),
          onYield: () => {},
          captureOutput,
          ...(options.untilCaughtUp ? { untilCaughtUp: true } : {}),
        });
      } catch (error) {
        // A batch may still be writing; the read ends only once it is not.
        // Tear down first so its completion grants no credit and fires no
        // deferred heal for a read that has already failed.
        consumer.teardown();
        await consumer.settleCapture();
        // The runner's own terminal record: the op was cancelled before it
        // ever began on this connection, so there is no output to read.
        if (error instanceof OpTombstonedError) {
          return {
            status: "completed",
            outcome: tombstonedOutcome(error.exit),
            replaySequence: "0",
          };
        }
        throw error;
      }
      // Only a successful capture may advance this local replay optimization.
      // A fresh client or failed persistence always replays retained truth.
      consumer.teardown();
      if (result.status === "running" && !result.terminal) {
        this.readCheckpoints.set(opId, consumer.readCheckpoint());
      }
      // Progress/partial UTF-8 frames can advance verified replay without
      // producing a decoded output chunk. Expose the contiguous protocol
      // frontier only after capture succeeds, never the provider high watermark.
      const replaySequence = consumer.readCheckpoint().lastApplied.toString();
      return result.status === "completed"
        ? {
            status: "completed",
            outcome: result.outcome,
            replaySequence,
            outputReceipt: { exitSeq: result.exitSeq, attachGeneration: consumer.generation },
          }
        : { ...result, replaySequence };
    } finally {
      consumer.teardown();
      this.inFlight.delete(opId);
    }
  }

  /** Release only an independently persisted, fully captured background exit,
   * on a runner without `OpRelease` (see `releaseSelfhostedOpOutput`).
   * Re-attach under a fresh generation before ACK so an intervening reader cannot
   * strand a stale ACK. Never starts, cancels, replays output or observes a model
   * result. A publish is not native delivery proof: retry until an exact control
   * observation establishes that the operation is no longer retained. */
  async releaseCapturedOutput(
    opId: string,
    receipt: OpStreamOutputReceipt,
  ): Promise<"published" | "not_retained"> {
    const u64 = (value: string): bigint => {
      if (!/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n)
        throw protocolError("op-stream output release: invalid retained frontier");
      return BigInt(value);
    };
    const exitSeq = u64(receipt.exitSeq);
    const previousGeneration = u64(receipt.attachGeneration);
    const currentGeneration = u64(this.readGeneration());
    const generation = (
      currentGeneration > previousGeneration ? currentGeneration : previousGeneration + 1n
    ).toString();
    u64(generation);
    const requestId = crypto.randomUUID();
    const response = await this.deps.controlRpc.request(
      this.deps.rpcSubject,
      {
        requestId,
        epoch: 0,
        resourcePolicy: undefined,
        op: {
          $case: "opAttach",
          opAttach: {
            opId,
            fromSeq: receipt.exitSeq,
            attachGeneration: generation,
            windowBytes: "1",
          },
        },
      },
      { timeoutMs: this.deps.controlTimeoutMs },
    );
    if (response.error || !response.result)
      throw agentErrorToControlError(
        response.error ?? {
          code: ErrorCode.ERROR_CODE_PROTOCOL,
          message: "op-stream output release returned an empty result",
          retryable: false,
          detail: {},
        },
      );
    if (response.result.$case !== "opStatus" || response.result.opStatus.opId !== opId)
      throw protocolError("op-stream output release: status identity mismatch");
    const status = response.result.opStatus;
    if (status.state === OpState.OP_STATE_LOST) return "not_retained";
    if (
      status.state !== OpState.OP_STATE_COMPLETE ||
      !status.exit ||
      !/^[0-9]+$/.test(status.nextSeq) ||
      BigInt(status.nextSeq) !== exitSeq + 1n
    )
      throw protocolError("op-stream output release: durable exit frontier disagrees with runner");
    await this.deps.transport.publish(
      opAckSubject(this.deps.workspaceId, this.deps.agentId, this.deps.connectionInstanceId),
      OpAck.encode({
        opId,
        ackedSeq: receipt.exitSeq,
        creditBytes: "0",
        final: true,
        attachGeneration: generation,
        detach: false,
      }).finish(),
    );
    return "published";
  }

  /**
   * The result durability hook (the hard gate's ordering): for every op whose
   * result the caller has durably consumed — (1) already true when this runs —
   * (2) persist the settled frontier to the journal, then (3) publish the wire
   * final ack (`acked_seq = exit_seq, final = true`), which licenses the runner
   * to GC the op. A kill between (2) and (3) is safe: the re-dispatched turn
   * does not re-execute a durably-recorded call, and the runner's retention TTL
   * reaps the never-final-acked op — no loss, bounded residue. A supplied call
   * list selects only those exact result owners; omitted means the complete
   * turn/API boundary. Snapshot before I/O so later completions cannot become
   * eligible accidentally. Failed persistence/publish leaves the op retryable.
   */
  async finalizeSettledOps(toolCallIds?: readonly string[]): Promise<void> {
    const selected = toolCallIds === undefined ? null : new Set(toolCallIds);
    const eligible = this.settled.filter(
      (op) => selected === null || (op.toolCallId !== null && selected.has(op.toolCallId)),
    );
    await this.queueFinalization(eligible);
  }

  /** Release one completed op that no tool result owns, in the background of
   *  its caller. A failure keeps it settled for the next durability hook. */
  private releaseUnowned(op: SettledOp): void {
    this.queueFinalization([op]).catch(() => undefined);
  }

  private queueFinalization(eligible: readonly SettledOp[]): Promise<void> {
    const finalization = this.finalization.then(() => this.finalizeOps(eligible));
    // Serialize overlapping durability hooks without letting one failed
    // journal poison later attempts to finalize the same retained frontier.
    this.finalization = finalization.catch(() => undefined);
    return finalization;
  }

  private async finalizeOps(eligible: readonly SettledOp[]): Promise<void> {
    const ackSubject = opAckSubject(
      this.deps.workspaceId,
      this.deps.agentId,
      this.deps.connectionInstanceId,
    );
    const releasing: Promise<void>[] = [];
    for (const op of eligible) {
      // A preceding queued hook may already have acknowledged this object.
      if (!this.settled.includes(op)) continue;
      // The journal records frontiers a re-dispatched turn can resume by
      // their durable ids; an unowned op's random id is never resumed.
      if (op.toolCallId !== null) await this.deps.journal?.persistSettled(op.opId, op.exitSeq);
      if (this.deps.outputReleaseSupported === true) {
        // One answered exchange: the runner drops the op and confirms it.
        releasing.push(this.releaseSettled(op));
        continue;
      }
      const ack = OpAck.encode({
        opId: op.opId,
        ackedSeq: op.exitSeq,
        creditBytes: "0",
        final: true,
        attachGeneration: op.generation,
        detach: false,
      }).finish();
      try {
        await this.deps.transport.publish(ackSubject, ack);
      } catch {
        // Retry at a later durability hook; the runner's TTL is the backstop.
        continue;
      }
      this.settled.splice(this.settled.indexOf(op), 1);
    }
    await Promise.all(releasing);
  }

  /** Release one durably stored op on its runner (`OpRelease`, sent without
   *  waking). An unanswered, failed or disagreeing release keeps it for this
   *  client's next durability hook, which only real work reaches; the
   *  runner's own inventory covers it otherwise. */
  private async releaseSettled(op: SettledOp): Promise<void> {
    try {
      const outcome = await releaseSelfhostedOpOutput({
        controlRpc: this.deps.controlRpc,
        rpcSubject: this.deps.rpcSubject,
        opId: op.opId,
        exitSeq: op.exitSeq,
        controlTimeoutMs: this.deps.controlTimeoutMs,
        ...(this.deps.connectionCurrent ? { connectionCurrent: this.deps.connectionCurrent } : {}),
      });
      if (outcome === "not_answered") return;
    } catch {
      return;
    }
    const index = this.settled.indexOf(op);
    if (index >= 0) this.settled.splice(index, 1);
  }
}

/** In-memory only: never licenses runner GC or substitutes for durable output. */
/** What a client knows of an op an agent has acknowledged, and how a
 *  consumer records a new acknowledgement. */
type OpAcknowledgement = { known: boolean; record: () => void };

type OpReadCheckpoint = {
  lastApplied: bigint;
  hashes: { stdout: ReturnType<typeof blake3.create>; stderr: ReturnType<typeof blake3.create> };
  totals: { stdout: bigint; stderr: bigint };
  decoders: { stdout: TextDecoder; stderr: TextDecoder };
};

/** Internal per-op consumer: subscription, reassembly, flow, liveness. */
class OpConsumer {
  private readonly deps: OpStreamExecClientDeps;
  private readonly opId: string;
  readonly generation: string;
  private readonly windowBytes: number;

  /** Highest contiguously APPLIED seq (frames start at 1; 0 = none yet). */
  private lastApplied = 0n;
  private readonly stash = new Map<bigint, { frame: OpFrame; wireBytes: number }>();
  private stashedWireBytes = 0;
  private readonly chunks: { stdout: Uint8Array[]; stderr: Uint8Array[] } = {
    stdout: [],
    stderr: [],
  };
  private readonly outputFrames: OpStreamOutputFrame[] = [];
  /** Decoded frames are kept only when a capture can receive them. */
  private keepOutputFrames = false;
  /** UTF-16 code units in `outputFrames`. */
  private pendingOutputUnits = 0;
  /** A read of a known op stores its output in batches as it reads. */
  private captureSink: ((frames: OpStreamOutputFrame[]) => Promise<void>) | undefined;
  /** The batch being stored; no credit is granted until it is. */
  private capturing: Promise<void> | undefined;
  private captureFailure: { error: unknown } | undefined;
  private readonly outputDecoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  private readonly hashes = { stdout: blake3.create(), stderr: blake3.create() };
  private readonly totals = { stdout: 0n, stderr: 0n };
  private captureOnly = false;
  private receivedPayloadBytes = 0n;
  private creditAtLastAck = 0n;
  private exit: OpExit | undefined;
  private exitSeq: bigint | undefined;
  /** The last seq the runner had retained when this consumer attached. */
  private attachFrontier: bigint | undefined;
  private caughtUpResolve: (() => void) | undefined;
  private heals = 0;
  private lastFrameAt: number;
  private silenceSince: number | undefined;
  private attachInFlight = false;
  private attachHealRequested = false;
  private subscription: OpStreamSubscription | undefined;
  private ackTimer: ReturnType<typeof setInterval> | undefined;
  private settleResolve: (() => void) | undefined;
  private settleReject: ((error: unknown) => void) | undefined;
  private torn = false;
  /** The command's wall passed before its start was answered: send no more. */
  private startAbandoned = false;
  /** An OpStart is awaiting its answer. */
  private startInFlight = false;
  /** An OpStart may have reached an agent (an attempt was answered, or failed
   *  in a way that does not prove it undelivered), or the op is already
   *  known. Until then, every failure proves no OpStart reached any agent. */
  private startMaybeDelivered = false;
  /** An agent acknowledged this op: it accepted the start or reported the
   *  op's status, through this consumer or an earlier one of its client. */
  private startConfirmed: boolean;
  /** When the agent last answered this run's start, or refused it as
   *  DRAINING (or the run began): the start's unanswered wait counts from
   *  here. */
  private lastStartAnswerAt = Date.now();
  private readonly acknowledgement: OpAcknowledgement | undefined;

  constructor(
    deps: OpStreamExecClientDeps,
    opId: string,
    generation: string,
    checkpoint?: OpReadCheckpoint,
    acknowledgement?: OpAcknowledgement,
  ) {
    this.deps = deps;
    this.opId = opId;
    this.generation = generation;
    this.acknowledgement = acknowledgement;
    this.startConfirmed = acknowledgement?.known ?? false;
    this.windowBytes = deps.windowBytes ?? OP_STREAM_DEFAULT_WINDOW_BYTES;
    this.lastFrameAt = Date.now();
    if (checkpoint) {
      this.lastApplied = checkpoint.lastApplied;
      this.hashes = checkpoint.hashes;
      this.totals = checkpoint.totals;
      this.outputDecoders = checkpoint.decoders;
    }
  }

  private markAcknowledged(): void {
    this.startConfirmed = true;
    this.acknowledgement?.record();
  }

  /** The timeout for a start the wall or the deadline ended. It is never-sent
   *  when no OpStart can have reached an agent, so nothing needs custody. */
  private startTimeoutError(): SelfhostedControlError {
    const timeout = agentErrorToControlError(timeoutAgentError());
    if (this.startInFlight || this.startMaybeDelivered) return timeout;
    return new SelfhostedControlError({
      message: timeout.message,
      code: timeout.code,
      reason: timeout.reason,
      retryable: timeout.retryable,
      neverSent: true,
      detail: { ...timeout.detail, [NEVER_SENT_DETAIL_KEY]: "1" },
    });
  }

  /** The error of a start the agent left unanswered for `waitedMs`: the agent
   *  is offline. Never-sent only when no OpStart can have reached an agent. */
  private startUnansweredError(waitedMs: number): SelfhostedControlError {
    const neverSent = !(this.startInFlight || this.startMaybeDelivered);
    return new SelfhostedControlError({
      message: `the agent did not answer for ${Math.round(waitedMs / 1000)}s`,
      code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
      reason: "agent_offline",
      retryable: false,
      agentOffline: true,
      neverSent,
      detail: {
        [AGENT_UNRESPONSIVE_DETAIL_KEY]: String(waitedMs),
        ...(neverSent ? { [NEVER_SENT_DETAIL_KEY]: "1" } : {}),
      },
    });
  }

  readCheckpoint(): OpReadCheckpoint {
    return {
      lastApplied: this.lastApplied,
      hashes: this.hashes,
      totals: this.totals,
      decoders: this.outputDecoders,
    };
  }

  private get ackIntervalMs(): number {
    return this.deps.ackIntervalMs ?? OP_STREAM_ACK_INTERVAL_MS;
  }
  private get silenceTimeoutMs(): number {
    return this.deps.silenceTimeoutMs ?? OP_STREAM_SILENCE_TIMEOUT_MS;
  }
  private get reconnectHoldMs(): number {
    return this.deps.reconnectHoldMs ?? OP_STREAM_RECONNECT_HOLD_MS;
  }
  private get startUnansweredMs(): number {
    return this.deps.startUnansweredMs ?? OP_START_UNANSWERED_MS;
  }
  private get captureBatchUnits(): number {
    return Math.max(1, this.deps.captureBatchUnits ?? OP_STREAM_CAPTURE_BATCH_UNITS);
  }

  /** Store the frames read so far through the read's capture. Credit resumes
   *  only once they are stored, so output waits in the runner's retention
   *  rather than in this process. */
  private startCapture(): void {
    const sink = this.captureSink;
    if (!sink || this.capturing || this.captureFailure || this.outputFrames.length === 0) return;
    const frames = this.outputFrames.splice(0);
    this.pendingOutputUnits = 0;
    this.capturing = sink(frames).then(
      () => {
        this.capturing = undefined;
        // Storing was the wait, not silence from the runner.
        this.lastFrameAt = Date.now();
        if (this.torn) return;
        if (this.attachHealRequested && !this.attachInFlight) {
          this.attachHealRequested = false;
          this.requestAttachHeal();
        }
        this.maybeGrantCredit();
      },
      (error: unknown) => {
        this.capturing = undefined;
        this.captureFailure ??= { error };
        this.settleReject?.(error);
      },
    );
  }

  /** The frames not yet captured, after any batch being stored is stored. */
  private async takeOutputFrames(): Promise<OpStreamOutputFrame[]> {
    while (this.capturing) await this.capturing;
    if (this.captureFailure) throw this.captureFailure.error;
    this.pendingOutputUnits = 0;
    return this.outputFrames.splice(0);
  }

  /** Wait for a batch still being stored, so a failed read returns only once
   *  nothing of it is still writing. Its failure is the read's, not this. */
  async settleCapture(): Promise<void> {
    while (this.capturing) await this.capturing;
  }

  teardown(): void {
    this.torn = true;
    if (this.ackTimer) {
      clearInterval(this.ackTimer);
      this.ackTimer = undefined;
    }
    this.subscription?.unsubscribe();
    this.subscription = undefined;
  }

  async run(
    exec: ExecRequest | null,
    deadlineMs: number,
    wallMs: number,
    yieldOptions: OpStreamYieldOptions | null,
  ): Promise<
    | {
        status: "completed";
        outcome: OpStreamExecOutcome;
        exitSeq: string;
      }
    | Extract<OpStreamExecResult, { status: "running" }>
  > {
    this.captureOnly = exec === null;
    this.keepOutputFrames = yieldOptions?.captureOutput !== undefined;
    // A read of a known op owns its output from the first frame, so it stores
    // it in bounded batches as it reads. A new command's output can be stored
    // only once the command is adopted, so it is kept until then.
    this.captureSink = exec === null ? yieldOptions?.captureOutput : undefined;
    // Reading a known op: it may exist, so no failure proves it never started.
    if (exec === null) this.startMaybeDelivered = true;
    // Arm the settle promise FIRST: frames can start applying the moment the
    // attach below returns (replay is asynchronous), and a completion that
    // fires before the resolver exists would strand the op on its wall.
    const settled = new Promise<void>((resolve, reject) => {
      this.settleResolve = resolve;
      this.settleReject = reject;
    });
    // Replay frames can trigger a gap-heal attach before the initial attach
    // answers. Observe an early rejection now, while keeping it on the same
    // promise for the caller's settlement race once startup completes.
    void settled.catch(() => undefined);

    // The op's one absolute deadline and its wall start here, before
    // subscription setup, so no setup time extends either. The wall covers the
    // start too: a start whose agent cannot be reached ends with the op's
    // timeout, never after it.
    const runStartedAt = Date.now();
    const deadlineAt = deadlineMs > 0 ? runStartedAt + deadlineMs : 0;
    // A new command's start, and its first attach, also end once its agent has
    // answered nothing for the unanswered bound since the start's last answer,
    // however long its own wall (none by default). Attach answers do not reset
    // it: an agent that accepts a start and then answers nothing for the bound
    // is unresponsive.
    this.lastStartAnswerAt = runStartedAt;
    const startWall = this.startWall(wallMs, exec === null ? 0 : this.startUnansweredMs);
    let startRetries: number;
    try {
      // Subscription BEFORE OpStart (protocol invariant): no frame can be
      // published before the consumer exists on a healthy path.
      let attached = false;
      let readyDuringStart = false;
      const subscribing = this.deps.transport.subscribe(
        opFrameSubject(
          this.deps.workspaceId,
          this.deps.agentId,
          this.opId,
          this.deps.connectionInstanceId,
        ),
        (payload) => this.onFramePayload(payload),
        () => {
          if (attached) this.requestAttachHeal();
          else readyDuringStart = true;
        },
      );
      try {
        this.subscription = await startWall.race(subscribing);
      } catch (error) {
        void subscribing.then(
          (subscription) => subscription.unsubscribe(),
          () => {},
        );
        throw error;
      }
      startRetries = exec === null ? 0 : await startWall.race(this.startOp(exec, deadlineAt));

      // The universal begin (B2): attach from our contiguous frontier under the
      // initial window — for a FRESH op that is seq 0 (replay nothing, start live
      // flow); for a KNOWN op (re-dispatch) it replays everything we do not hold.
      // The op exists from here on, so no failure may say it did not run.
      const attachedStatus = await startWall
        .race(this.attach(this.windowBytes))
        .catch((error: unknown) => {
          throw startedOpError(error, this.startConfirmed);
        });
      if (/^[0-9]+$/.test(attachedStatus.nextSeq)) {
        const nextSeq = BigInt(attachedStatus.nextSeq);
        this.attachFrontier = nextSeq > 0n ? nextSeq - 1n : 0n;
      }
      attached = true;
      if (readyDuringStart) this.requestAttachHeal();
    } finally {
      startWall.clear();
    }

    // Cumulative-ack repetition (M1) — the periodic leg.
    this.ackTimer = setInterval(() => {
      void this.sendAck();
    }, this.ackIntervalMs);
    const liveness = this.watchLiveness(wallMs, runStartedAt);
    let yieldTimer: ReturnType<typeof setTimeout> | undefined;
    let stopYieldSignal: (() => void) | undefined;
    let adopted = false;
    try {
      if (yieldOptions && yieldOptions.yieldMs > 0) {
        const phase = await Promise.race([
          settled.then(() => "settled" as const),
          liveness.wall,
          ...(yieldOptions.untilCaughtUp && this.attachFrontier !== undefined
            ? [
                new Promise<"yield">((resolve) => {
                  this.caughtUpResolve = () => resolve("yield");
                  this.maybeCaughtUp();
                }),
              ]
            : []),
          new Promise<"yield">((resolve) => {
            yieldTimer = setTimeout(() => resolve("yield"), yieldOptions.yieldMs);
            // An early yield takes the same path as the window ending. It waits
            // out a short grace first, so a quick command started while a
            // Steer waits still returns its result instead of a handle.
            const signal = yieldOptions.yieldSignal;
            if (!signal) return;
            const raceStartedAt = Date.now();
            let graceTimer: ReturnType<typeof setTimeout> | undefined;
            const onYield = () => {
              const remainingMs = OP_STREAM_EARLY_YIELD_GRACE_MS - (Date.now() - raceStartedAt);
              if (remainingMs <= 0) return resolve("yield");
              graceTimer = setTimeout(() => resolve("yield"), remainingMs);
            };
            stopYieldSignal = () => {
              signal.removeEventListener("abort", onYield);
              if (graceTimer) clearTimeout(graceTimer);
            };
            if (signal.aborted) onYield();
            else signal.addEventListener("abort", onYield, { once: true });
          }),
        ]);
        if (phase === "yield" && this.exitSeq === undefined) {
          try {
            await yieldOptions.onYield();
            adopted = true;
          } catch (adoptionError) {
            // The command has started, so the failed durable transfer is an
            // outcome-unknown mutation. Cancel only this exact idempotent op and
            // retain the consumer until its terminal frame is physically proven;
            // never return a live locator and never replay the start.
            await this.cancelAfterFailedAdoption();
            await Promise.race([settled, liveness.wall]);
            throw adoptionError;
          }
          // Once adoption commits, this invocation owns only the background
          // receipt. A completion racing the transaction is handled below as
          // terminal proof for the adopted command, never returned inline too.
          if (this.exitSeq === undefined) {
            // Freeze a read's exact local frontier before persistence can block.
            // The runner retains later output; do not accumulate it while the
            // database is slow. Foreground/adoption receipt behavior is unchanged.
            if (this.captureOnly) this.teardown();
            await this.sendDetach();
            const partial = this.snapshotOutput();
            await yieldOptions.captureOutput?.(await this.takeOutputFrames());
            return {
              status: "running",
              opId: this.opId,
              stdout: partial.stdout,
              stderr: partial.stderr,
              heals: this.heals,
              startRetries,
              replyBytes: partial.stdout.byteLength + partial.stderr.byteLength,
            };
          }
        }
      } else {
        await Promise.race([settled, liveness.wall]);
      }
    } finally {
      if (yieldTimer) {
        clearTimeout(yieldTimer);
      }
      stopYieldSignal?.();
      liveness.stop();
    }

    // Settled: the exit frame and every frame before it are applied.
    const exit = this.exit as OpExit;
    const exitSeq = this.exitSeq as bigint;
    if (exit.failureCode && exec !== null && !adopted) {
      throw runnerFailureToControlError(exit);
    }
    const { stdout, stderr } = this.assembleAndVerify(exit);
    if (adopted || exec === null) {
      await yieldOptions?.captureOutput?.(await this.takeOutputFrames());
    }
    const outcome: OpStreamExecOutcome = {
      terminalExit: exit,
      ...(exit.failureCode
        ? { failure: { failureCode: exit.failureCode, failureDetail: exit.failureDetail } }
        : {}),
      response: {
        exitCode: exit.exitCode,
        stdout,
        stderr,
        timedOut: exit.timedOut,
        durationMs: exit.durationMs,
        backgroundChildrenStopped: exit.backgroundChildrenStopped,
      },
      heals: this.heals,
      startRetries,
      replyBytes: stdout.byteLength + stderr.byteLength,
    };
    if (adopted) {
      return {
        status: "running",
        opId: this.opId,
        stdout,
        stderr,
        heals: this.heals,
        startRetries,
        replyBytes: outcome.replyBytes,
        terminal: {
          outcome,
          exitSeq: exitSeq.toString(),
          ...(yieldOptions?.captureOutput
            ? {
                outputReceipt: { exitSeq: exitSeq.toString(), attachGeneration: this.generation },
              }
            : {}),
        },
      };
    }
    return {
      status: "completed",
      outcome,
      exitSeq: exitSeq.toString(),
    };
  }

  private async cancelAfterFailedAdoption(): Promise<void> {
    for (;;) {
      try {
        const result = await this.controlOp({
          $case: "opCancel",
          opCancel: { opId: this.opId },
        });
        if (result.$case !== "opStatus") {
          throw protocolError(`op-stream cancel: unexpected result ${result.$case}`);
        }
        if (result.opStatus.state === OpState.OP_STATE_LOST) {
          throw lostToControlError(result.opStatus);
        }
        await this.attach(0);
        return;
      } catch (error) {
        // Another agent process holds the connection: this client stops
        // waiting, and the op's outcome is unknown.
        if (error instanceof SelfhostedControlError && error.connectionReplaced) {
          throw agentReplacedOutcomeUnknownError(this.startConfirmed);
        }
        if (
          error instanceof SelfhostedControlError &&
          (error.retryable || error.agentOffline || error.reason === "agent_reconnecting")
        ) {
          await this.deps.retryClock.sleep(
            selfhostedRetryBackoffMs(0, this.deps.retryClock.jitter()),
          );
          continue;
        }
        throw error;
      }
    }
  }

  /** Leave the op retained without a follower: nothing is listening on its
   * frame subject once this consumer returns, so the runner must not spend the
   * machine's shared bulk connection replaying or streaming output to nobody
   * (that backlog delays every other command's frames and completion). */
  private async sendDetach(): Promise<void> {
    const ack = OpAck.encode({
      opId: this.opId,
      ackedSeq: "0",
      creditBytes: OP_STREAM_BACKGROUND_CREDIT_BYTES,
      final: false,
      attachGeneration: this.generation,
      detach: true,
    }).finish();
    try {
      await this.deps.transport.publish(
        opAckSubject(this.deps.workspaceId, this.deps.agentId, this.deps.connectionInstanceId),
        ack,
      );
    } catch {
      // Ownership is already durable. Credit is an optimization repeated by a
      // later attach/query path; a publish blip must not turn an adopted command
      // back into an outcome-unknown turn failure.
    }
  }

  private snapshotOutput(): { stdout: Uint8Array; stderr: Uint8Array } {
    return {
      stdout: concatChunks(this.chunks.stdout),
      stderr: concatChunks(this.chunks.stderr),
    };
  }

  /** OpStart with the patient DRAINING budget and a small blip budget. OpStart
   *  is IDEMPOTENT BY OP ID (the request id), so a timed-out/never-sent start
   *  is safe to re-issue even though exec mutates — the runner either never saw
   *  it or answers the SAME op. The stable request id is what makes that true. */
  private async startOp(exec: ExecRequest, deadlineAt: number): Promise<number> {
    let drainingRetries = 0;
    let blipRetries = 0;
    // One absolute deadline (epoch ms, 0: none), fixed when the run began, for
    // every attempt: neither subscription setup nor a retry extends it.
    const absoluteDeadline = deadlineAt > 0 ? String(deadlineAt) : "0";
    // Every attempt, reply recovery included, ends within the resend horizon
    // of the first one.
    const lastAttemptAt =
      Date.now() +
      OP_START_RESEND_HORIZON_MS -
      this.deps.controlTimeoutMs -
      CONTROL_REPLY_RECOVERY_MS;
    // A start is never sent once the op's wall has ended the call, its
    // deadline has passed, or the horizon would be exceeded.
    const refused = () =>
      this.startAbandoned ||
      (deadlineAt > 0 && Date.now() >= deadlineAt) ||
      Date.now() > lastAttemptAt;
    // The generation this op is started under, sent in every attempt.
    let startGeneration = this.deps.connectionGeneration ?? "0";
    for (;;) {
      if (refused()) throw this.startTimeoutError();
      // Subscription setup can yield after the caller's initial admission.
      // Close that window, and the equivalent proven-unstarted retry windows,
      // at the last boundary before bytes can reach the provider.
      let generation: string | undefined | void;
      try {
        generation = await this.deps.revalidateBeforeStartRetry?.();
      } catch (error) {
        // The agent was replaced on a new connection before this attempt.
        // A start no attempt delivered did not run; one an earlier attempt
        // may have delivered has an unknown outcome.
        if (
          error instanceof SelfhostedControlError &&
          error.connectionReplaced &&
          this.startMaybeDelivered
        ) {
          throw agentReplacedOutcomeUnknownError(this.startConfirmed);
        }
        throw error;
      }
      if (typeof generation === "string" && generation !== startGeneration) {
        // The connection changed hands since admission and this process holds
        // it again under a new generation. A start no attempt delivered is
        // admitted again under it. One an attempt may have delivered went out
        // under the old generation and its outcome is unknown: it is not sent
        // again under another.
        if (this.startMaybeDelivered) throw agentReplacedOutcomeUnknownError(this.startConfirmed);
        startGeneration = generation;
      }
      // The wall or the deadline may have ended the call meanwhile: a caller
      // told that it timed out never has its command started afterwards.
      if (refused()) throw this.startTimeoutError();
      this.startInFlight = true;
      try {
        const result = await this.controlOp(
          {
            $case: "opStart",
            opStart: {
              // The remaining budget to the run's one fixed deadline, measured on
              // this process's own clock: a retry never extends it.
              op: {
                $case: "exec",
                exec: {
                  ...exec,
                  timeoutMs: deadlineAt > 0 ? Math.max(1, deadlineAt - Date.now()) : 0,
                },
              },
              windowBytes: String(this.windowBytes),
              // Legacy peers use the absolute field. A v2 delivery uses the
              // relative exec budget from receiver token issuance instead.
              deadlineMs: absoluteDeadline,
              originId: this.deps.rpcSubject,
              connectionGeneration: startGeneration,
            },
          },
          this.opId,
        );
        this.startInFlight = false;
        this.startMaybeDelivered = true;
        this.lastStartAnswerAt = Date.now();
        if (result.$case !== "opStart") {
          throw protocolError(`op-stream start: unexpected result ${result.$case}`);
        }
        const status = result.opStart.status;
        if (!result.opStart.accepted) {
          throw this.refusedStart(status);
        }
        if (status?.state === OpState.OP_STATE_LOST) {
          throw lostToControlError(status);
        }
        this.markAcknowledged();
        return drainingRetries + blipRetries;
      } catch (error) {
        // Whether any earlier attempt may have reached an agent.
        const earlierMaybeDelivered = this.startMaybeDelivered;
        if (this.startInFlight) {
          this.startInFlight = false;
          if (!(error instanceof SelfhostedControlError && error.neverSent)) {
            this.startMaybeDelivered = true;
          }
        }
        if (!(error instanceof SelfhostedControlError)) {
          throw error;
        }
        if (error.detail.outcome_unknown === "true") throw error;
        // A PROTOCOL/UNSUPPORTED refusal of the START ITSELF means the runner
        // does not speak the required op-stream protocol. The op provably
        // never started, so surface a typed availability error without trying
        // another wire form.
        if (
          error.code === ErrorCode.ERROR_CODE_PROTOCOL ||
          error.code === ErrorCode.ERROR_CODE_UNSUPPORTED
        ) {
          throw new OpStreamUnavailableError(
            `the runner refused OpStart (${error.message})`,
            "runner",
          );
        }
        // The connection it was admitted to was replaced. A start no attempt
        // delivered did not run; one any attempt may have delivered has an
        // unknown outcome.
        if (error.connectionReplaced) {
          throw error.neverSent && !earlierMaybeDelivered
            ? error
            : agentReplacedOutcomeUnknownError(this.startConfirmed);
        }
        const blip = error.reason === "agent_reconnecting" || error.neverSent;
        // A DRAINING refusal is the agent's answer: it is there, only busy.
        if (error.draining) this.lastStartAnswerAt = Date.now();
        if (error.draining && drainingRetries < OP_START_DRAINING_MAX_RETRIES) {
          await this.deps.retryClock.sleep(
            selfhostedRetryBackoffMs(drainingRetries, this.deps.retryClock.jitter()),
          );
          drainingRetries += 1;
          continue;
        }
        if (blip && blipRetries < OP_START_BLIP_MAX_RETRIES) {
          await this.deps.retryClock.sleep(
            selfhostedRetryBackoffMs(blipRetries, this.deps.retryClock.jitter()),
          );
          blipRetries += 1;
          continue;
        }
        // A never-sent failure of this attempt proves nothing once an earlier
        // one may have reached an agent.
        throw this.startMaybeDelivered ? withoutNeverSent(error) : error;
      }
    }
  }

  private refusedStart(status: OpStatus | undefined): SelfhostedControlError {
    // The runner's tombstone: this op was cancelled before it ever began.
    if (status && isOpTombstone(status, this.opId)) return new OpTombstonedError(status.exit!);
    if (status?.exit?.cancelled) {
      return new SelfhostedControlError({
        message: "The command was cancelled before the machine admitted it.",
        code: ErrorCode.ERROR_CODE_TIMEOUT,
        reason: null,
        retryable: false,
        detail: { cancelled: "true" },
      });
    }
    if (status?.state === OpState.OP_STATE_LOST) {
      return lostToControlError(status);
    }
    return protocolError("op-stream start: the runner refused the op without a typed reason");
  }

  /** One control op on the rpc subject; throws the mapped
   *  `SelfhostedControlError` on any AgentError. `requestId` is overridable
   *  because OpStart's REQUEST ID IS THE OP ID (its idempotency key) and must
   *  be STABLE across retries — every other op uses a fresh UUID per attempt. */
  private async controlOp(
    op: NonNullable<ControlRequest["op"]>,
    requestId: string = crypto.randomUUID(),
  ) {
    const resourcePolicy = op.$case === "opStart" ? this.deps.resourcePolicy : undefined;
    const res = await this.deps.controlRpc.request(
      this.deps.rpcSubject,
      {
        requestId,
        epoch: this.deps.epoch,
        resourcePolicy,
        op,
      },
      {
        timeoutMs: this.deps.controlTimeoutMs,
        // A start the op's wall abandoned stops retrying in the background.
        connectionCurrent: async () =>
          !this.startAbandoned && ((await this.deps.connectionCurrent?.()) ?? true),
      },
    );
    if (res.error || !res.result) {
      throw agentErrorToControlError(
        res.error ?? {
          code: ErrorCode.ERROR_CODE_PROTOCOL,
          message: "agent returned an empty control response",
          retryable: false,
          detail: {},
        },
      );
    }
    return res.result;
  }

  /** OpAttach from the contiguous frontier. `windowBytes` sizes the fresh
   *  replay window; 0 = reuse the OpStart grant (the gap-heal path). */
  private async attach(windowBytes: number): Promise<OpStatus> {
    const result = await this.controlOp({
      $case: "opAttach",
      opAttach: {
        opId: this.opId,
        fromSeq: this.lastApplied.toString(),
        attachGeneration: this.generation,
        windowBytes: String(windowBytes),
      },
    });
    if (result.$case !== "opStatus") {
      throw protocolError(`op-stream attach: unexpected result ${result.$case}`);
    }
    if (result.opStatus.state === OpState.OP_STATE_LOST) {
      throw lostToControlError(result.opStatus);
    }
    // Cancelled before it ever began: no frames will come, and it never ran.
    if (isOpTombstone(result.opStatus, this.opId)) {
      throw new OpTombstonedError(result.opStatus.exit!);
    }
    this.markAcknowledged();
    return result.opStatus;
  }

  /** Gap/silence heal: one re-attach in flight at a time; each success counts
   *  as a heal (the observer's `healed` breadcrumb). Failures are left to the
   *  liveness watcher — a dead link fails typed there, not here. */
  private requestAttachHeal(): void {
    if (this.torn) {
      return;
    }
    // An attach grants a fresh window, so one requested while a batch is
    // being stored waits for the batch like any other credit.
    if (this.attachInFlight || this.capturing) {
      this.attachHealRequested = true;
      return;
    }
    this.attachInFlight = true;
    void this.attach(0)
      .then(() => {
        this.heals += 1;
      })
      .catch((error) => {
        if (error instanceof SelfhostedControlError && error.connectionReplaced) {
          this.settleReject?.(agentReplacedOutcomeUnknownError(this.startConfirmed));
        } else if (
          error instanceof SelfhostedControlError &&
          !error.retryable &&
          !error.agentOffline
        ) {
          this.settleReject?.(error);
        }
      })
      .finally(() => {
        this.attachInFlight = false;
        if (this.attachHealRequested) {
          this.attachHealRequested = false;
          this.requestAttachHeal();
        }
      });
  }

  private onFramePayload(payload: Uint8Array): void {
    if (this.torn) return;
    let frame: OpFrame;
    try {
      frame = OpFrame.decode(payload);
    } catch {
      // A torn frame never kills the subscription; the seq gap it leaves is
      // healed by attach-replay.
      return;
    }
    if (frame.opId !== this.opId) {
      return;
    }
    this.lastFrameAt = Date.now();
    this.silenceSince = undefined;
    const seq = BigInt(frame.seq);
    if (seq <= this.lastApplied) {
      return; // Duplicate (re-delivery / replay overlap) — reassembly is seq-idempotent.
    }
    if (seq !== this.lastApplied + 1n) {
      // Out of order: stash and ask for the gap. Replay heals from the frontier,
      // so an overgrown stash is dropped, not grown without bound.
      const wireBytes = payload.byteLength;
      const stashMaxBytes = this.windowBytes * OP_STREAM_STASH_WINDOW_MULTIPLIER;
      if (!this.stash.has(seq)) {
        if (this.stashedWireBytes + wireBytes <= stashMaxBytes) {
          this.stash.set(seq, { frame, wireBytes });
          this.stashedWireBytes += wireBytes;
        } else {
          this.stash.clear();
          this.stashedWireBytes = 0;
        }
      }
      this.requestAttachHeal();
      return;
    }
    this.applyFrame(frame);
    // Drain any stashed continuation.
    for (;;) {
      const stashed = this.stash.get(this.lastApplied + 1n);
      if (!stashed) {
        break;
      }
      this.stash.delete(this.lastApplied + 1n);
      this.stashedWireBytes -= stashed.wireBytes;
      this.applyFrame(stashed.frame);
    }
    this.maybeSettle();
    this.maybeCaughtUp();
    this.maybeGrantCredit();
  }

  private applyFrame(frame: OpFrame): void {
    this.lastApplied = BigInt(frame.seq);
    const body = frame.body;
    if (!body) {
      return;
    }
    switch (body.$case) {
      case "data": {
        const channel = OP_CHANNEL_NAMES[body.data.channel];
        if (channel) {
          if (this.captureOnly) {
            this.hashes[channel].update(body.data.bytes);
            this.totals[channel] += BigInt(body.data.bytes.byteLength);
          } else {
            this.chunks[channel].push(body.data.bytes);
          }
          if (this.keepOutputFrames) {
            const chunk = this.outputDecoders[channel].decode(body.data.bytes, { stream: true });
            if (chunk) {
              this.outputFrames.push({ sequence: frame.seq, stream: channel, chunk });
              this.pendingOutputUnits += chunk.length + OP_STREAM_FRAME_OVERHEAD_UNITS;
            }
          }
        }
        this.receivedPayloadBytes += BigInt(body.data.bytes.byteLength);
        break;
      }
      case "progress":
        // A liveness tick; echo our cumulative ack (M1's on-progress leg).
        void this.sendAck();
        break;
      case "exit":
        if (this.keepOutputFrames) {
          for (const stream of ["stdout", "stderr"] as const) {
            const chunk = this.outputDecoders[stream].decode();
            if (chunk) this.outputFrames.push({ sequence: frame.seq, stream, chunk });
          }
        }
        this.exit = body.exit;
        this.exitSeq = BigInt(frame.seq);
        break;
    }
  }

  private maybeSettle(): void {
    if (this.exitSeq !== undefined && this.lastApplied >= this.exitSeq) {
      this.settleResolve?.();
    }
  }

  private maybeCaughtUp(): void {
    if (this.attachFrontier !== undefined && this.lastApplied >= this.attachFrontier) {
      this.caughtUpResolve?.();
    }
  }

  /** Prompt credit replenishment: the periodic ack alone would stall a fast
   *  child for up to the ack interval each window; grant as soon as half the
   *  window has been consumed since the last grant. */
  private maybeGrantCredit(): void {
    if (this.captureSink) {
      // No credit while a batch is being stored (or after storing failed);
      // the batch's completion grants it.
      if (this.capturing || this.captureFailure) return;
      if (this.pendingOutputUnits >= this.captureBatchUnits) {
        this.startCapture();
        return;
      }
    }
    if (this.receivedPayloadBytes - this.creditAtLastAck >= BigInt(this.windowBytes) / 2n) {
      void this.sendAck();
    }
  }

  /** The mid-op cumulative ack: CREDIT-ONLY (Δ2 — acked_seq stays 0 so the
   *  runner retains every frame for a possible successor consumer; the credit
   *  is an absolute replacement sized to keep ~one window of live headroom). */
  private async sendAck(): Promise<void> {
    // Holding credit while a batch is stored is the read's backpressure.
    if (this.torn || this.capturing || this.captureFailure) {
      return;
    }
    this.creditAtLastAck = this.receivedPayloadBytes;
    const ack = OpAck.encode({
      opId: this.opId,
      ackedSeq: "0",
      creditBytes: (this.receivedPayloadBytes + BigInt(this.windowBytes)).toString(),
      final: false,
      attachGeneration: this.generation,
      detach: false,
    }).finish();
    try {
      await this.deps.transport.publish(
        opAckSubject(this.deps.workspaceId, this.deps.agentId, this.deps.connectionInstanceId),
        ack,
      );
    } catch {
      // Acks are best-effort and healed by repetition (M1).
    }
  }

  /**
   * The liveness watcher: probes a silent op with OpQuery, re-attaches when the
   * runner is ahead of us (frames lost in flight), holds a quiet-but-alive op
   * open through the reconnect window, and enforces an explicit client-side wall.
   * Resolves only by rejection (typed failure) or by `stop()` at settle.
   */
  private watchLiveness(
    wallMs: number,
    startedAt: number,
  ): { wall: Promise<never>; stop: () => void } {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    const wall = new Promise<never>((_, reject) => {
      // The wall holds whatever a probe is waiting on.
      if (wallMs > 0) {
        wallTimer = setTimeout(
          () => {
            if (!stopped) reject(agentErrorToControlError(timeoutAgentError()));
          },
          Math.max(0, startedAt + wallMs - Date.now()),
        );
      }
      const tick = async () => {
        if (stopped) {
          return;
        }
        try {
          if (wallMs > 0 && Date.now() - startedAt >= wallMs) {
            // The runner enforces the exec deadline and emits Exit{timed_out};
            // reaching OUR wall means even that terminal frame never arrived —
            // the same ambiguity as a legacy reply timeout, surfaced the same.
            reject(agentErrorToControlError(timeoutAgentError()));
            return;
          }
          // A read storing a batch withholds credit, so the runner is quiet
          // because of us; that is not silence to probe.
          if (!this.capturing && Date.now() - this.lastFrameAt >= this.silenceTimeoutMs) {
            await this.probeSilence(reject);
          }
        } catch (error) {
          reject(error);
          return;
        }
        timer = setTimeout(tick, Math.min(this.silenceTimeoutMs / 3, 2_500));
      };
      timer = setTimeout(tick, Math.min(this.silenceTimeoutMs / 3, 2_500));
    });
    return {
      wall,
      stop: () => {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
        }
        if (wallTimer) {
          clearTimeout(wallTimer);
        }
      },
    };
  }

  /** The op's wall while its start and first attach are in flight, and the
   *  start's unanswered bound (`unansweredMs`, 0: none): once the agent has
   *  answered nothing for that long, the start is abandoned as the wall
   *  abandons it, and the call fails with the agent offline. */
  private startWall(
    wallMs: number,
    unansweredMs: number,
  ): {
    race: <T>(work: Promise<T>) => Promise<T>;
    clear: () => void;
  } {
    if (wallMs <= 0 && unansweredMs <= 0) return { race: (work) => work, clear: () => {} };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unansweredTimer: ReturnType<typeof setTimeout> | undefined;
    const wall = new Promise<never>((_, reject) => {
      if (wallMs > 0) {
        timer = setTimeout(() => {
          this.startAbandoned = true;
          reject(this.startTimeoutError());
        }, wallMs);
      }
      if (unansweredMs > 0) {
        const check = () => {
          const waitedMs = Date.now() - this.lastStartAnswerAt;
          if (waitedMs < unansweredMs) {
            unansweredTimer = setTimeout(check, unansweredMs - waitedMs);
            return;
          }
          this.startAbandoned = true;
          reject(this.startUnansweredError(waitedMs));
        };
        unansweredTimer = setTimeout(check, unansweredMs);
      }
    });
    void wall.catch(() => {});
    return {
      race: async (work) => await Promise.race([work, wall]),
      clear: () => {
        clearTimeout(timer);
        clearTimeout(unansweredTimer);
      },
    };
  }

  /** One silence probe: OpQuery the op; a definitive answer acts, an offline /
   *  blip answer holds through the reconnect window, then fails typed. */
  private async probeSilence(reject: (error: unknown) => void): Promise<void> {
    this.silenceSince ??= Date.now();
    try {
      const result = await this.controlOp({ $case: "opQuery", opQuery: { opId: this.opId } });
      if (result.$case !== "opStatus") {
        throw protocolError(`op-stream query: unexpected result ${result.$case}`);
      }
      const status = result.opStatus;
      if (status.state === OpState.OP_STATE_LOST) {
        reject(lostToControlError(status));
        return;
      }
      if (isOpTombstone(status, this.opId)) {
        reject(new OpTombstonedError(status.exit!));
        return;
      }
      this.markAcknowledged();
      // Alive on the runner. If it is ahead of our frontier, frames were lost
      // in flight — re-attach to replay them (this also restores live flow
      // after a reconnect). A quiet-but-current op just keeps holding.
      if (BigInt(status.nextSeq) > this.lastApplied + 1n) {
        this.requestAttachHeal();
      }
    } catch (error) {
      if (!(error instanceof SelfhostedControlError)) {
        throw error;
      }
      // Another agent process holds the connection: stop waiting here; the
      // op's outcome is unknown and its stop is handed over.
      if (error.connectionReplaced) {
        reject(agentReplacedOutcomeUnknownError(this.startConfirmed));
        return;
      }
      const transient =
        error.agentOffline || error.reason === "agent_reconnecting" || error.draining;
      if (!transient) {
        throw error;
      }
      const heldFor = Date.now() - (this.silenceSince ?? Date.now());
      if (heldFor >= this.reconnectHoldMs) {
        // The hold window expired without the machine coming back — surface
        // the LAST probe's typed error (offline/reconnecting), same taxonomy
        // as the legacy path.
        reject(error);
      }
      // Otherwise: keep holding — op ⊥ connection (the runner keeps the child
      // running and retains its output through the blip).
    }
  }

  /** Assemble each channel once and prove byte exactness. Clearing the chunk
   *  arrays after assembly avoids keeping both every source frame and the final
   *  contiguous result live while a large response crosses the caller boundary. */
  private assembleAndVerify(exit: OpExit): { stdout: Uint8Array; stderr: Uint8Array } {
    const assembled = {
      stdout: concatChunks(this.chunks.stdout),
      stderr: concatChunks(this.chunks.stderr),
    };
    for (const channel of ["stdout", "stderr"] as const) {
      const bytes = assembled[channel];
      // A terminal result can license collection of retained native output.
      // Both channels, including empty ones, must carry verifiable metadata.
      const declaredTotal = exit.totals?.[channel];
      if (typeof declaredTotal !== "string" || !/^[0-9]+$/.test(declaredTotal)) {
        throw protocolError(`op-stream reassembly: ${channel} total missing or invalid`);
      }
      const total = this.captureOnly ? this.totals[channel] : BigInt(bytes.byteLength);
      if (BigInt(declaredTotal) !== total) {
        throw protocolError(
          `op-stream reassembly: ${channel} total mismatch (got ${total}, ` +
            `runner declared ${declaredTotal})`,
        );
      }
      const declaredDigest = exit.digests?.[channel];
      if (typeof declaredDigest !== "string" || declaredDigest.length === 0) {
        throw protocolError(`op-stream reassembly: ${channel} digest missing`);
      }
      const digest = bytesToHex(
        this.captureOnly ? this.hashes[channel].clone().digest() : blake3(bytes),
      );
      if (digest !== declaredDigest) {
        throw protocolError(
          `op-stream reassembly: ${channel} digest mismatch (got ${digest}, ` +
            `runner declared ${declaredDigest})`,
        );
      }
      this.chunks[channel].length = 0;
    }
    return assembled;
  }
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function protocolError(message: string): SelfhostedControlError {
  return new SelfhostedControlError({
    message,
    code: ErrorCode.ERROR_CODE_PROTOCOL,
    reason: null,
    retryable: false,
  });
}

/** A definitive `lost` status → a typed op-level failure. The result was
 *  bounded-retention collateral (LRU eviction / a runner restart predating the
 *  persistence milestone) — honest, never silent. */
function lostToControlError(status: Pick<OpStatus, "lostReason">): SelfhostedControlError {
  const reason =
    status.lostReason === OpLostReason.OP_LOST_REASON_EVICTED
      ? "its retained result was evicted before collection"
      : status.lostReason === OpLostReason.OP_LOST_REASON_AGENT_RESTARTED
        ? "the machine agent restarted and the op did not survive"
        : status.lostReason === OpLostReason.OP_LOST_REASON_MACHINE_RESTARTED
          ? "the machine or sandbox restarted, and the op's process ended with it"
          : "the runner reported it lost";
  return new SelfhostedControlError({
    message:
      `The command's result is no longer available on the machine (${reason}). ` +
      "Check whether its effects already took place before re-running it.",
    code: ErrorCode.ERROR_CODE_STREAM,
    reason: null,
    retryable: false,
    detail: { lost_reason: String(status.lostReason) },
  });
}

/** Whether a read failed only because Opengeni already released the op's
 *  output. A runner releases output only after Opengeni durably stored all of
 *  it, so the stored command record holds the result, not the runner. */
export function isReleasedOpError(error: unknown): boolean {
  return (
    error instanceof SelfhostedControlError &&
    error.detail.lost_reason === String(OpLostReason.OP_LOST_REASON_RELEASED)
  );
}

/** The runner's answer for op `opId` cancelled before it ever began (its
 *  tombstone): complete and cancelled, with no frame ever sent and no output
 *  record. A real exit always declares its output totals and digests and
 *  follows at least one frame, so nothing else matches. It proves the op never
 *  ran on that connection and never can, so a status for any other op (or
 *  with no identity) is never taken as this proof. */
export function isOpTombstone(status: OpStatus, opId: string): boolean {
  const exit = status.exit;
  return (
    opId !== "" &&
    status.opId === opId &&
    status.state === OpState.OP_STATE_COMPLETE &&
    status.lostReason === OpLostReason.OP_LOST_REASON_UNSPECIFIED &&
    exit?.cancelled === true &&
    !exit.failureCode &&
    !exit.timedOut &&
    BigInt(status.nextSeq || "0") === 0n &&
    Object.keys(exit.totals ?? {}).length === 0 &&
    Object.keys(exit.digests ?? {}).length === 0
  );
}

/** A start, attach or read met the op's tombstone (see isOpTombstone). For a
 *  caller that ran the command it reads as the start refusal it is. */
export class OpTombstonedError extends SelfhostedControlError {
  constructor(readonly exit: OpExit) {
    super({
      message: "The command was cancelled before the machine admitted it.",
      code: ErrorCode.ERROR_CODE_TIMEOUT,
      reason: null,
      retryable: false,
      detail: { cancelled: "true" },
    });
  }
}

/** The outcome a read reports for a tombstoned op: the runner's own record,
 *  with no output. */
function tombstonedOutcome(exit: OpExit): OpStreamExecOutcome {
  return {
    terminalExit: exit,
    response: {
      exitCode: exit.exitCode,
      stdout: new Uint8Array(0),
      stderr: new Uint8Array(0),
      timedOut: exit.timedOut,
      durationMs: exit.durationMs,
      backgroundChildrenStopped: exit.backgroundChildrenStopped,
    },
    heals: 0,
    startRetries: 0,
    replyBytes: 0,
  };
}

/** The op's agent connection was replaced by a new one while the op existed
 *  or may have. That does not prove the old process is gone (an expired claim
 *  can be taken over while it still runs), so the outcome is unknown.
 *  `startConfirmed`: the agent had accepted the start. Marked
 *  connection-replaced so the session hands the op to its command ledger with
 *  a stop request bound to the old connection; the session adds that a stop
 *  was requested only once one is recorded. */
function agentReplacedOutcomeUnknownError(startConfirmed: boolean): SelfhostedControlError {
  return agentErrorToControlError(
    commandOutcomeUnknownAfterReplacementAgentError({ startConfirmed, stopRequested: false }),
  );
}

/** A failure once the op exists (its start was accepted, may have been, or it
 *  was already known) never says it did not run: after a replaced connection
 *  its outcome is unknown, and any other never-sent failure proves only that this one request was
 *  not delivered. */
function startedOpError(error: unknown, startConfirmed: boolean): unknown {
  if (!(error instanceof SelfhostedControlError)) return error;
  if (error.connectionReplaced) return agentReplacedOutcomeUnknownError(startConfirmed);
  return withoutNeverSent(error);
}

/** The same error without its never-sent mark. */
function withoutNeverSent(error: SelfhostedControlError): SelfhostedControlError {
  if (!error.neverSent) return error;
  return new SelfhostedControlError({
    message: error.message,
    code: error.code,
    reason: error.reason,
    retryable: error.retryable,
    fenced: error.fenced,
    draining: error.draining,
    agentOffline: error.agentOffline,
    osNotFound: error.osNotFound,
    payloadTooLarge: error.payloadTooLarge,
    controlRequestId: error.controlRequestId,
    detail: Object.fromEntries(
      Object.entries(error.detail).filter(([key]) => key !== NEVER_SENT_DETAIL_KEY),
    ),
  });
}

/**
 * A runner-typed terminal failure (OpExit.failure_code — OP_OVERFLOW /
 * OP_SPOOL_IO / OP_PIPE_IO; never an exit-code sentinel). OP_OVERFLOW maps to
 * the PAYLOAD_TOO_LARGE taxonomy: the semantics differ (retention quota vs
 * reply size) but the model's correct next action is identical — bound the
 * output, redirect to a file, read it back in ranges — so it gets the same
 * actionable rendering, with the runner's exact counters in the detail.
 */
export function runnerFailureToControlError(
  exit: Pick<OpExit, "failureCode" | "failureDetail">,
): SelfhostedControlError {
  if (exit.failureCode === "OP_OVERFLOW") {
    return new SelfhostedControlError({
      message:
        "The command produced more output than the machine link can retain for delivery. " +
        "Redirect the command's output to a file (for example `<command> > /tmp/out.log 2>&1`) " +
        "and then read that file back in ranges or chunks instead of returning it all at once.",
      code: ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE,
      reason: null,
      retryable: false,
      payloadTooLarge: true,
      // failure_code lets the fault renderer distinguish the retention-ceiling
      // overflow (command TERMINATED at the ceiling) from the legacy reply-size
      // wall (command ran to completion) — the four fields must tell the truth.
      detail: { ...exit.failureDetail, failure_code: exit.failureCode },
    });
  }
  return new SelfhostedControlError({
    message:
      `The command failed on the machine's streaming transport (${exit.failureCode}). ` +
      "The machine kept running it, but its output could not be captured intact.",
    code: ErrorCode.ERROR_CODE_STREAM,
    reason: null,
    retryable: false,
    detail: { ...exit.failureDetail, failure_code: exit.failureCode },
  });
}
