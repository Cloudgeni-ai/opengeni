import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import {
  type ControlRequest,
  ErrorCode,
  type ExecRequest,
  OpAck,
  OpChannel,
  type OpExit,
  OpFrame,
  OpState,
  type OpStatus,
} from "@opengeni/agent-proto";
import { CONTROL_REPLY_RECOVERY_MS } from "../control-replay";
import { BoundedOutput } from "../../output-truncation";
import {
  AGENT_UNRESPONSIVE_DETAIL_KEY,
  NEVER_SENT_DETAIL_KEY,
  SelfhostedControlError,
  agentErrorToControlError,
  timeoutAgentError,
} from "../control-rpc";
import {
  type OpStreamSubscription,
  OpStreamUnavailableError,
  opAckSubject,
  opFrameSubject,
} from "../op-transport";
import { selfhostedRetryBackoffMs } from "../retry-policy";
import {
  OP_START_BLIP_MAX_RETRIES,
  OP_START_DRAINING_MAX_RETRIES,
  OP_START_RESEND_HORIZON_MS,
  OP_START_UNANSWERED_MS,
  OP_STREAM_ACK_INTERVAL_MS,
  OP_STREAM_BACKGROUND_CREDIT_BYTES,
  OP_STREAM_CAPTURE_BATCH_UNITS,
  OP_STREAM_DEFAULT_WINDOW_BYTES,
  OP_STREAM_FRAME_OVERHEAD_UNITS,
  OP_STREAM_RECONNECT_HOLD_MS,
  OP_STREAM_SILENCE_TIMEOUT_MS,
  OP_STREAM_STASH_WINDOW_MULTIPLIER,
  OP_STREAM_TICK_ACK_SHARE,
} from "./constants";
import {
  OpTombstonedError,
  agentReplacedOutcomeUnknownError,
  isOpTombstone,
  lostToControlError,
  protocolError,
  runnerFailureToControlError,
  startedOpError,
  withoutNeverSent,
} from "./errors";
import type { OpReadCheckpoint } from "./read-checkpoints";
import {
  OP_STREAM_EARLY_YIELD_GRACE_MS,
  type OpStreamBoundedOutput,
  type OpStreamExecClientDeps,
  type OpStreamExecOutcome,
  type OpStreamExecResult,
  type OpStreamOutputFrame,
  type OpStreamYieldOptions,
} from "./types";

/** One op settled but not yet final-acked (awaiting its result's durable point). */
export interface SettledOp {
  opId: string;
  exitSeq: string;
  generation: string;
  toolCallId: string | null;
}

const OP_CHANNEL_NAMES: Partial<Record<OpChannel, "stdout" | "stderr">> = {
  [OpChannel.OP_CHANNEL_STDOUT]: "stdout",
  [OpChannel.OP_CHANNEL_STDERR]: "stderr",
};

/** What a client knows of an op an agent has acknowledged, and how a
 *  consumer records a new acknowledgement. */
export type OpAcknowledgement = { known: boolean; record: () => void };

/** Internal per-op consumer: subscription, reassembly, flow, liveness. */
export class OpConsumer {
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
  /** Set when the caller shows a shortened output: only that much is held,
   *  and `chunks` stays empty. */
  private readonly bounded: OpStreamBoundedOutput | undefined;
  private readonly boundedDecoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  private boundedFinished = false;
  /** Decoded frames are kept only when a capture can receive them. */
  private keepOutputFrames = false;
  /** A new command printed more than its adoption stores: `outputFrames` is
   *  only the start of its output, so it proves nothing about the rest. */
  private outputFramesCut = false;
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
  private lastAckAt = Number.NEGATIVE_INFINITY;
  /** This consumer attached again to heal a gap. Such an attach grants no
   *  window and can overtake an ack, so every tick is answered from then on. */
  private reattached = false;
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
    /** Hold only this many UTF-16 units at each end of the output. */
    keepOutputUnits?: number,
  ) {
    this.deps = deps;
    this.opId = opId;
    this.generation = generation;
    this.acknowledgement = acknowledgement;
    this.startConfirmed = acknowledgement?.known ?? false;
    this.windowBytes = deps.windowBytes ?? OP_STREAM_DEFAULT_WINDOW_BYTES;
    this.lastFrameAt = Date.now();
    if (keepOutputUnits !== undefined) {
      this.bounded = {
        stdout: new BoundedOutput(keepOutputUnits),
        stderr: new BoundedOutput(keepOutputUnits),
      };
    }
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
    // only once the command is adopted, so its start is kept until then.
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
            // The cancel is repeated for only as long as the command's own
            // liveness bound allows, so an agent that stays away ends the call.
            const cancelling = { stopped: false };
            try {
              await Promise.race([this.cancelAfterFailedAdoption(cancelling), liveness.wall]);
            } finally {
              cancelling.stopped = true;
            }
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
              ...this.finishBoundedOutput(),
              heals: this.heals,
              startRetries,
              replyBytes: this.replyBytes(partial),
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
      ...this.finishBoundedOutput(),
      heals: this.heals,
      startRetries,
      replyBytes: this.replyBytes({ stdout, stderr }),
    };
    if (adopted) {
      return {
        status: "running",
        opId: this.opId,
        stdout,
        stderr,
        ...(outcome.boundedOutput ? { boundedOutput: outcome.boundedOutput } : {}),
        heals: this.heals,
        startRetries,
        replyBytes: outcome.replyBytes,
        // With only the start of the output captured the command is not
        // reported ended: a reader would take that for all of it. As for an
        // exit just after the yield, its next read or its collector stores the
        // output to the end and settles it.
        ...(this.outputFramesCut
          ? {}
          : {
              terminal: {
                outcome,
                exitSeq: exitSeq.toString(),
                ...(yieldOptions?.captureOutput
                  ? {
                      outputReceipt: {
                        exitSeq: exitSeq.toString(),
                        attachGeneration: this.generation,
                      },
                    }
                  : {}),
              },
            }),
      };
    }
    return {
      status: "completed",
      outcome,
      exitSeq: exitSeq.toString(),
    };
  }

  private async cancelAfterFailedAdoption(cancelling: { stopped: boolean }): Promise<void> {
    while (!cancelling.stopped) {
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

  /** The bounded output so far, ended as decoding all its bytes at once would. */
  private finishBoundedOutput(): { boundedOutput?: OpStreamBoundedOutput } {
    if (!this.bounded) return {};
    if (!this.boundedFinished) {
      this.boundedFinished = true;
      for (const stream of ["stdout", "stderr"] as const) {
        this.bounded[stream].append(this.boundedDecoders[stream].decode());
      }
    }
    return { boundedOutput: this.bounded };
  }

  private replyBytes(output: { stdout: Uint8Array; stderr: Uint8Array }): number {
    return this.bounded
      ? Number(this.totals.stdout + this.totals.stderr)
      : output.stdout.byteLength + output.stderr.byteLength;
  }

  /** Keep one decoded frame for the capture. A new command keeps only its
   *  first ones, without a gap; a read stores and empties them as it goes. */
  private keepOutputFrame(frame: OpStreamOutputFrame): void {
    if (!frame.chunk || this.outputFramesCut) return;
    if (!this.captureSink && this.pendingOutputUnits >= this.captureBatchUnits) {
      this.outputFramesCut = true;
      return;
    }
    this.outputFrames.push(frame);
    this.pendingOutputUnits += frame.chunk.length + OP_STREAM_FRAME_OVERHEAD_UNITS;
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
        connectionCurrent: async (options) =>
          !this.startAbandoned && ((await this.deps.connectionCurrent?.(options)) ?? true),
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
    if (windowBytes === 0) this.reattached = true;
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
          if (this.captureOnly || this.bounded) {
            this.hashes[channel].update(body.data.bytes);
            this.totals[channel] += BigInt(body.data.bytes.byteLength);
          } else {
            this.chunks[channel].push(body.data.bytes);
          }
          if (this.bounded && !this.boundedFinished) {
            this.bounded[channel].append(
              this.boundedDecoders[channel].decode(body.data.bytes, { stream: true }),
            );
          }
          if (this.keepOutputFrames && !this.outputFramesCut) {
            const chunk = this.outputDecoders[channel].decode(body.data.bytes, { stream: true });
            this.keepOutputFrame({ sequence: frame.seq, stream: channel, chunk });
          }
        }
        this.receivedPayloadBytes += BigInt(body.data.bytes.byteLength);
        break;
      }
      case "progress":
        // A liveness tick; echo our cumulative ack (M1's on-progress leg). A
        // replay hands over every tick since the op began at once: one ack
        // says as much as thousands, and the periodic leg still repeats it.
        if (
          this.reattached ||
          performance.now() - this.lastAckAt >= this.ackIntervalMs / OP_STREAM_TICK_ACK_SHARE
        )
          void this.sendAck();
        break;
      case "exit":
        if (this.keepOutputFrames) {
          for (const stream of ["stdout", "stderr"] as const) {
            const chunk = this.outputDecoders[stream].decode();
            this.keepOutputFrame({ sequence: frame.seq, stream, chunk });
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
    this.lastAckAt = performance.now();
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
      const streamed = this.captureOnly || this.bounded !== undefined;
      const total = streamed ? this.totals[channel] : BigInt(bytes.byteLength);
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
      const digest = bytesToHex(streamed ? this.hashes[channel].clone().digest() : blake3(bytes));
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
