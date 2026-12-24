import { MaxTurnsExceededError, type Agent, type CallModelInputFilter } from "@openai/agents";
import type { RunErrorHandlers } from "./agent-loop/error-handlers";
import { asSdkRunState } from "./agent-loop/run-state";
import type { ToolFailureStop } from "./tool-failure-loop-guard";

type StreamScope = {
  generation: number;
  phase: "open" | "dispatch" | "settled";
  ended: boolean;
  finished: boolean;
  signal: AbortSignal | undefined;
};

/**
 * One `wait_for_input` call as the gate sees it. `reply` is the call's
 * optional verbatim message for the person (see `waitForInputReply`).
 * `kind: "goal_complete"` marks a `goal_complete` call carrying a `reply`:
 * that reply is the turn's final answer, so the turn ends at the same tool
 * boundary with it as the final output instead of waiting.
 */
export type InputWaitRequest = { reply: string | null; kind?: "goal_complete" };

/**
 * What the host's reply guard decides for a request: a refusal message the
 * model gets as a tool error with nothing run, null to proceed, or (for a
 * `goal_complete` reply only) `{ endTurn: false }` to run the completion
 * without ending the turn, for example once sibling-call refusals run out.
 */
export type InputWaitGuardResult = string | null | { readonly endTurn: false };

/**
 * Appended to a successful `goal_complete` receipt whose `reply` did not end
 * the turn (no turn-ending gate, a sealed gate, an earlier accepted wait, or
 * sibling calls in the same batch): the model must still answer.
 */
export const GOAL_COMPLETE_REPLY_NOT_DELIVERED =
  "Your reply was not delivered and this turn continues: give that answer as your final reply now.";

/**
 * The verbatim reply a `wait_for_input` or `goal_complete` call carries, or
 * null when it has none.
 *
 * Text a model writes before a tool call may come back only as a summary (Claude
 * Opus 5.5 and Sonnet 5.5 return a longer note before a tool call as a signed
 * progress-update `thinking` block whose readable text is Anthropic's summary).
 * A tool argument always arrives exactly as written, so the reply is shown and
 * recorded from it.
 */
export function waitForInputReply(args: unknown): string | null {
  const reply =
    args !== null && typeof args === "object" && !Array.isArray(args)
      ? (args as { reply?: unknown }).reply
      : undefined;
  return typeof reply === "string" && reply.trim().length > 0 ? reply : null;
}

/** Attempt-wide trusted receipts, with separately fenced SDK stream generations.
 * Recovery may start a new stream, never erase an accepted/pending wait. Only
 * SDK yield selection sets yielded; receipt acceptance alone cannot hide output.
 */
export class InputWaitYield {
  private accepted = false;
  private acceptedReply: string | null = null;
  private acceptedFinalReply = false;
  private stoppedFor: ToolFailureStop | null = null;
  private didYield = false;
  private terminal = false;
  private readonly pending = new Set<Promise<void>>();
  private readonly toolsSettled = new Set<() => void>();
  private scope: StreamScope = {
    generation: 0,
    phase: "open",
    ended: false,
    finished: false,
    signal: undefined,
  };
  // Recognize our SDK boundary exit by identity, not a provider/tool error's text.
  private readonly boundaryExit = new MaxTurnsExceededError("Runtime input wait yield");

  constructor(
    private readonly replyGuard?: (request: InputWaitRequest) => Promise<InputWaitGuardResult>,
  ) {}

  /** Why a requested wait must not be registered yet, or null to proceed. The
   * caller returns the reason to the model as a tool error without admission.
   */
  async replyRefusal(request: InputWaitRequest = { reply: null }): Promise<string | null> {
    if (!this.replyGuard || this.terminal || this.accepted) return null;
    try {
      const result = await this.replyGuard(request);
      return typeof result === "string" ? result : null;
    } catch {
      // The guard is a reply-quality check, never an availability gate: when
      // it cannot decide (for example a failed read), the wait proceeds.
      return null;
    }
  }

  /**
   * Whether a `goal_complete` carrying a `reply` is refused (a tool error, and
   * nothing is completed) or runs, and whether its reply may then end the
   * turn. An already accepted wait or a closed attempt keeps the turn: the
   * completion still runs, but its reply is not the final answer.
   */
  async finalReplyDecision(
    request: InputWaitRequest,
  ): Promise<{ refusal: string | null; endTurn: boolean }> {
    if (this.terminal || this.accepted) return { refusal: null, endTurn: false };
    if (!this.replyGuard) return { refusal: null, endTurn: true };
    try {
      const result = await this.replyGuard(request);
      if (typeof result === "string") return { refusal: result, endTurn: false };
      return { refusal: null, endTurn: result === null };
    } catch {
      return { refusal: null, endTurn: true };
    }
  }

  get requested(): boolean {
    return this.accepted;
  }
  get yielded(): boolean {
    return this.didYield;
  }
  /** The verbatim reply of the accepted wait, or null when it carried none. */
  get reply(): string | null {
    return this.acceptedReply;
  }
  /**
   * The final answer the turn ended with when an accepted `goal_complete`
   * carried a `reply` (not a wait), or null. The turn settles like an
   * ordinary answered turn whose final output is this text.
   */
  get finalReply(): string | null {
    return this.acceptedFinalReply ? this.acceptedReply : null;
  }
  /**
   * Why the harness ended the turn (see `stopTurn`), or null. Its final reply
   * is the harness's notice.
   */
  get toolFailureStop(): ToolFailureStop | null {
    return this.stoppedFor;
  }

  /**
   * Run `callback` each time a model response's tool calls have all settled,
   * before the gate decides whether the turn ends there, so it can still
   * `stopTurn` at that boundary.
   */
  onToolsSettled(callback: () => void): void {
    this.toolsSettled.add(callback);
  }

  /**
   * End the turn at the next tool boundary with `reply`, written by the
   * harness, as its final answer: the model gets no further request. Used
   * when the model's tool calls keep failing. Does nothing once a wait or
   * reply was accepted or the attempt is closed. Returns whether it took.
   */
  stopTurn(stop: ToolFailureStop, reply: string): boolean {
    if (this.terminal || this.accepted) return false;
    this.accepted = true;
    this.acceptedReply = reply;
    this.acceptedFinalReply = true;
    this.stoppedFor = stop;
    return true;
  }

  private finalOutput(): string {
    return this.acceptedFinalReply ? (this.acceptedReply ?? "") : "";
  }

  /** Explicit SDK invocation boundary. A prior stream must have settled first.
   * Returned callbacks capture this generation, including across async drains.
   * Parent terminal closure and an actual yield can never be reopened by retry.
   */
  beginStream(signal?: AbortSignal) {
    if (this.terminal || this.didYield) throw new Error("Input wait attempt is terminal");
    if (this.scope.signal?.aborted) {
      this.closeAdmission();
      throw this.scope.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    }
    if (this.scope.generation > 0 && !this.scope.finished) {
      throw new Error("Input wait stream is still active");
    }
    const scope: StreamScope = {
      generation: this.scope.generation + 1,
      phase: "open",
      ended: false,
      finished: false,
      signal,
    };
    this.scope = scope;
    return {
      modelInputFilter: ((args) => this.filterInput(scope, args)) as CallModelInputFilter,
      modelDispatchFilter: ((args) => this.dispatch(scope, args)) as CallModelInputFilter,
      toolUseBehavior: (() => this.finishTools(scope)) as Agent["toolUseBehavior"],
      errorHandlers: this.errorHandlers(scope),
      beginToolExecution: () => this.openTools(scope),
      closeStream: () => this.endStream(scope),
      endStream: (cancelled = false) => {
        // SDK iterator cancellation can be independent of the host signal.
        // A late completion from an older scope cannot cancel its successor.
        if (cancelled && scope === this.scope) this.closeAdmission();
        this.endStream(scope);
        scope.finished = true;
      },
    };
  }

  /** Acquire synchronously BEFORE invoking the trusted remote mutation. Failed
   * acquisition must not execute it. Completion only changes receipt truth; it
   * cannot reopen a stream or retrospectively select successful finalization.
   * The returned callback reports whether this request became the accepted
   * one, whose reply the turn ends with.
   */
  beginWait(request: InputWaitRequest = { reply: null }): (success: boolean) => boolean {
    if (this.scope.signal?.aborted) this.endStream(this.scope);
    if (this.terminal || this.scope.ended || this.scope.phase !== "open") {
      throw new Error("Input wait was not executed: model dispatch or settlement is sealed");
    }
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending.add(pending);
    let completed = false;
    return (success) => {
      if (completed) return false;
      completed = true;
      let took = false;
      if (success) {
        // The first accepted wait ends the turn; a later one cannot replace
        // the reply that wait already carried.
        if (!this.accepted) {
          this.acceptedReply = request.reply;
          this.acceptedFinalReply = request.kind === "goal_complete" && request.reply !== null;
          took = true;
        }
        this.accepted = true;
      }
      this.pending.delete(pending);
      release();
      return took;
    };
  }

  /** Irreversible, synchronous attempt-terminal fence. Failure paths call this
   * before asynchronous persistence without joining remote work or replacing
   * the original failure. Runtime stream closure uses its narrower scope instead.
   */
  readonly closeAdmission = (): void => {
    this.terminal = true;
    this.endStream(this.scope);
  };

  /** Worker event-processing errors may precede SDK settlement. Capture once
   * for that stream; invoking this later cannot close a recovery successor.
   */
  captureStreamClose(): () => void {
    const scope = this.scope;
    return () => this.endStream(scope);
  }

  /** Close the attempt and drain receipts before parent terminal persistence.
   * Cancellation rejects promptly with the existing abort reason; it neither
   * rolls back the remote mutation nor replaces its durable attempt authority.
   */
  async sealForSettlement(signal = this.scope.signal): Promise<void> {
    this.closeAdmission();
    await this.drain(this.scope, signal);
  }

  /** A settled stream may need one final-reply handoff before attempt closure.
   * Drain already-admitted receipts without reopening that stream's admission.
   */
  async drainForHandoff(signal = this.scope.signal): Promise<void> {
    await this.drain(this.scope, signal);
  }

  private endStream(scope: StreamScope): void {
    scope.phase = "settled";
    scope.ended = true;
  }

  private assertCurrent(scope: StreamScope): void {
    if (this.terminal || scope !== this.scope || scope.ended) {
      throw new Error("Model dispatch was not executed: input wait gate is settled or superseded");
    }
  }

  private openTools(scope: StreamScope): void {
    if (scope.signal?.aborted) this.endStream(scope);
    if (!this.terminal && scope === this.scope && !scope.ended && scope.phase === "dispatch") {
      scope.phase = "open";
    }
  }

  private async drain(scope: StreamScope, signal = scope.signal): Promise<void> {
    if (!signal) {
      await Promise.all(this.pending);
      return;
    }
    const onAborted = () => {
      this.endStream(scope);
      return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    };
    if (signal.aborted) throw onAborted();
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(onAborted());
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([Promise.all(this.pending), cancelled]);
      if (signal.aborted) throw onAborted();
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private filterInput(scope: StreamScope, { modelData }: Parameters<CallModelInputFilter>[0]) {
    if (scope.signal?.aborted) {
      this.closeCancelledDispatch(scope);
      return modelData;
    }
    this.assertCurrent(scope);
    if (this.accepted) throw this.boundaryExit;
    return modelData;
  }

  private async dispatch(scope: StreamScope, { modelData }: Parameters<CallModelInputFilter>[0]) {
    if (scope.signal?.aborted) {
      this.closeCancelledDispatch(scope);
      return modelData;
    }
    this.assertCurrent(scope);
    scope.phase = "dispatch";
    try {
      await this.drain(scope);
    } catch (error) {
      // Filter exceptions become SDK stream failures, not cancelled EOF. Keep
      // admission sealed. Native initial-adapter cancellation is safe only if
      // no wait has committed and no reserved mutation can still commit.
      if (!scope.signal?.aborted) throw error;
      this.closeCancelledDispatch(scope);
      return modelData;
    }
    this.assertCurrent(scope);
    if (this.accepted) throw this.boundaryExit;
    return modelData;
  }

  private closeCancelledDispatch(scope: StreamScope): void {
    this.endStream(scope);
    if (this.accepted || this.pending.size > 0) {
      // Never permit even an aborted adapter dispatch after wait acceptance,
      // or race a pending mutation that may accept before the adapter starts.
      // Preserve cancellation authority without claiming a successful yield.
      throw scope.signal?.reason ?? new DOMException("The operation was aborted", "AbortError");
    }
    // SDK 0.14.3 deliberately enters its initial adapter with an aborted signal.
    // With no accepted/pending wait, preserve that native cancelled-EOF path;
    // physical cancellation remains the transport's responsibility.
  }

  private async finishTools(scope: StreamScope) {
    this.assertCurrent(scope);
    scope.phase = "dispatch";
    try {
      await this.drain(scope);
    } catch (error) {
      // Let the SDK retain its cancelled-stream path, not a new tool failure.
      if (!scope.signal?.aborted) throw error;
      return { isFinalOutput: false as const, isInterrupted: undefined };
    }
    this.assertCurrent(scope);
    for (const settled of this.toolsSettled) settled();
    if (!this.accepted) {
      this.openTools(scope);
      return { isFinalOutput: false as const, isInterrupted: undefined };
    }
    scope.phase = "settled";
    this.didYield = true;
    return {
      isFinalOutput: true as const,
      isInterrupted: undefined,
      finalOutput: this.finalOutput(),
    };
  }

  private errorHandlers(scope: StreamScope): RunErrorHandlers {
    return {
      maxTurns: async ({ error, runData }) => {
        if (scope.signal?.aborted || scope !== this.scope || scope.ended || this.terminal) return;
        if (
          error !== this.boundaryExit &&
          (error.state !== asSdkRunState(runData.state) ||
            runData.state._maxTurns === null ||
            runData.state._currentTurn <= runData.state._maxTurns)
        )
          return;
        // Native-shell caps precede the input filter. Seal this stream, not the
        // attempt: a real cap/failure may lead to an explicitly invoked retry.
        scope.phase = "settled";
        try {
          await this.drain(scope);
        } catch (drainError) {
          if (!scope.signal?.aborted) throw drainError;
          return;
        }
        if (
          scope !== this.scope ||
          scope.ended ||
          this.terminal ||
          !this.accepted ||
          scope.signal?.aborted
        )
          return;
        this.didYield = true;
        return { finalOutput: this.finalOutput() };
      },
    };
  }

  // Pre-run/embedding seams also capture the scope when the callback is read.
  // Keeping one of these callbacks never grants authority over a successor.
  get beginToolExecution(): () => void {
    const scope = this.scope;
    return () => this.openTools(scope);
  }
  get modelInputFilter(): CallModelInputFilter {
    const scope = this.scope;
    return (args) => this.filterInput(scope, args);
  }
  get modelDispatchFilter(): CallModelInputFilter {
    const scope = this.scope;
    return (args) => this.dispatch(scope, args);
  }
  get toolUseBehavior(): Agent["toolUseBehavior"] {
    const scope = this.scope;
    return () => this.finishTools(scope);
  }
  runErrorHandlers(signal?: AbortSignal): RunErrorHandlers {
    this.scope.signal = signal;
    return this.errorHandlers(this.scope);
  }
}

export type InputWaitYieldStream = ReturnType<InputWaitYield["beginStream"]>;

/**
 * Whether the model response that asked for tools contains assistant text.
 * Tools run after the SDK records that response, so this sees text streamed
 * alongside the wait call even before its completion event is persisted.
 */
export function modelResponseHasVisibleText(response: unknown): boolean {
  const output = (response as { output?: unknown } | null | undefined)?.output;
  if (!Array.isArray(output)) return false;
  return output.some((item) => {
    const message = item as { type?: unknown; role?: unknown; content?: unknown } | null;
    if (message?.type !== "message" || message.role !== "assistant") return false;
    if (typeof message.content === "string") return message.content.trim().length > 0;
    return (
      Array.isArray(message.content) &&
      message.content.some((part: { type?: unknown; text?: unknown } | null) => {
        return (
          part?.type === "output_text" &&
          typeof part.text === "string" &&
          part.text.trim().length > 0
        );
      })
    );
  });
}

/**
 * Whether the model response that asked for tools contains a Claude progress
 * update: a note the model wrote for the person before its tool call that came
 * back only as Anthropic's summary, as reasoning (see
 * `anthropicWritesProgressUpdates`). Some or all of what the model meant to
 * say is then not visible as written.
 */
export function modelResponseHasProgressUpdate(response: unknown): boolean {
  const output = (response as { output?: unknown } | null | undefined)?.output;
  if (!Array.isArray(output)) return false;
  return output.some((item) => {
    const reasoning = item as { type?: unknown; providerData?: unknown } | null;
    if (reasoning?.type !== "reasoning") return false;
    const anthropic = (reasoning.providerData as { anthropic?: { progressUpdate?: unknown } })
      ?.anthropic;
    return anthropic?.progressUpdate === true;
  });
}

/** Provider-executed calls whose results the model already saw in its response. */
const HOSTED_CALL_TYPES = new Set([
  "hosted_tool_call",
  "web_search_call",
  "file_search_call",
  "code_interpreter_call",
  "image_generation_call",
  "mcp_call",
]);

/**
 * How many tool calls the model response that asked for tools makes whose
 * results the runtime returns to the model afterwards. A `goal_complete` with
 * a `reply` ends the turn after this batch, so the results of any sibling call
 * would never reach the model.
 */
export function modelResponseClientToolCallCount(response: unknown): number {
  const output = (response as { output?: unknown } | null | undefined)?.output;
  if (!Array.isArray(output)) return 0;
  return output.filter((item) => {
    const type = (item as { type?: unknown } | null)?.type;
    return typeof type === "string" && type.endsWith("_call") && !HOSTED_CALL_TYPES.has(type);
  }).length;
}
