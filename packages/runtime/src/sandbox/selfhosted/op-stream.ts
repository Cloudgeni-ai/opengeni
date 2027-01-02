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
import { ErrorCode, type ExecRequest, OpAck, OpState, type OpStatus } from "@opengeni/agent-proto";
import { currentOpToolCallId, resultCallId } from "../op-correlation";
import { SelfhostedControlError, agentErrorToControlError } from "./control-rpc";
import { type OpAcknowledgement, OpConsumer, type SettledOp } from "./op-stream/consumer";
import { querySelfhostedOp, releaseSelfhostedOpOutput } from "./op-stream/control";
import { OpTombstonedError, protocolError, tombstonedOutcome } from "./op-stream/errors";
import { OpReadCheckpoints } from "./op-stream/read-checkpoints";
import type {
  OpStreamExecClientDeps,
  OpStreamExecOutcome,
  OpStreamExecResult,
  OpStreamOutputFrame,
  OpStreamOutputReceipt,
  OpStreamYieldOptions,
} from "./op-stream/types";
import { opAckSubject } from "./op-transport";

/**
 * The per-session op-stream exec client. One instance per `SelfhostedSession`;
 * `exec()` runs one op end-to-end; `finalizeSettledOps()` is the durability hook
 * that advances the acked frontier durably (journal) and then on the wire.
 */
export class OpStreamExecClient {
  private readonly deps: OpStreamExecClientDeps;
  private readonly settled: SettledOp[] = [];
  private readonly inFlight = new Set<string>();
  private readonly readCheckpoints: OpReadCheckpoints;
  /** Ops an agent has acknowledged through this client: it accepted the
   *  start, or reported the op's status. Carried into recovery reads so a
   *  replacement during one says what is known about the start. */
  private readonly acknowledgedOps = new Set<string>();
  private finalization: Promise<void> = Promise.resolve();
  private lastReadGeneration = 0n;

  constructor(deps: OpStreamExecClientDeps) {
    this.deps = deps;
    this.readCheckpoints = deps.readCheckpoints ?? new OpReadCheckpoints();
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
    keepOutputUnits?: number,
  ): Promise<OpStreamExecOutcome> {
    const result = await this.execWithYield(opId, exec, deadlineMs, wallMs, null, keepOutputUnits);
    if (result.status !== "completed") {
      throw protocolError("op-stream terminal exec unexpectedly yielded");
    }
    return result.outcome;
  }

  /** Run an exec that may transfer to durable session ownership after one
   * bounded model-facing wait. Adoption is inside the live consumer boundary:
   * a failure cancels the exact op and waits for terminal proof before throwing,
   * so an outcome-unknown command is never forgotten or replayed.
   * With `keepOutputUnits` the result carries a `boundedOutput` that holds that
   * much of each end of the output, instead of all its bytes. */
  async execWithYield(
    opId: string,
    exec: ExecRequest,
    deadlineMs: number,
    wallMs: number,
    yieldOptions: OpStreamYieldOptions | null,
    keepOutputUnits?: number,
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
        keepOutputUnits,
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
   * running reads reuse local integrity state; a client without a checkpoint of
   * the op (see `OpReadCheckpoints`) replays from zero.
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
      this.readCheckpoints.take(this.deps.rpcSubject, opId),
      this.acknowledgement(opId),
    );
    this.inFlight.add(opId);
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
      // Without a checkpoint, or after failed persistence, a read always
      // replays retained truth.
      consumer.teardown();
      if (result.status === "running" && !result.terminal) {
        this.readCheckpoints.keep(this.deps.rpcSubject, opId, consumer.readCheckpoint());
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
      (op) =>
        selected === null || (op.toolCallId !== null && selected.has(resultCallId(op.toolCallId))),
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
