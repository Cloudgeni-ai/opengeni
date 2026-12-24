import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import type { AgentInputItem, RunStreamEvent, RunToolApprovalItem } from "@openai/agents-core";
import { logModelAndToolActionDebug } from "@openai/agents-core/utils/internal";
import { logger } from "./logger";
import type { RunState } from "./run-state";

/** A run in progress: its events as a stream, and its state when the stream has ended. */
export class StreamedRunResult {
  /** Resolves when the run has ended; rejects with the error that ended it. */
  readonly completed: Promise<void>;
  /** Aborts when the caller aborts the run or stops reading the stream. */
  readonly signal: AbortSignal;
  #error: unknown = null;
  #failed = false;
  #cancelled = false;
  readonly #abortController = new AbortController();
  readonly #stream: ReadableStream<RunStreamEvent>;
  #controller: ReadableStreamDefaultController<RunStreamEvent> | undefined;
  #resolveCompleted!: () => void;
  #rejectCompleted!: (error: unknown) => void;
  #detachAbortHandler: () => void;

  constructor(
    readonly state: RunState,
    signal: AbortSignal | undefined,
  ) {
    this.#stream = new ReadableStream<RunStreamEvent>({
      start: (controller) => {
        this.#controller = controller;
      },
      // Called when the reader has read everything. An error would discard what it hasn't.
      pull: () => this.#failStreamWhenRead(),
      cancel: () => this.#abortController.abort(),
    });
    this.completed = new Promise((resolve, reject) => {
      this.#resolveCompleted = resolve;
      this.#rejectCompleted = reject;
    });

    const stopReading = this.#abortController.signal;
    this.signal = signal ? AbortSignal.any([signal, stopReading]) : stopReading;
    const onAbort = () => this.#handleAbort();
    this.#detachAbortHandler = () => {
      this.signal.removeEventListener("abort", onAbort);
      this.#detachAbortHandler = () => {};
    };
    if (this.signal.aborted) {
      onAbort();
    } else {
      this.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  get history(): AgentInputItem[] {
    return this.state.history;
  }

  get interruptions(): RunToolApprovalItem[] {
    return this.state.getInterruptions();
  }

  get finalOutput(): string | undefined {
    if (this.state._currentStep?.type === "next_step_final_output") {
      return this.state._currentStep.output;
    }
    logger.warn("Accessed finalOutput before agent run is completed.");
    return undefined;
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  /** The error that ended the run, if one did. */
  get error(): unknown {
    return this.#error;
  }

  toStream(): ReadableStream<RunStreamEvent> {
    return this.#stream;
  }

  [Symbol.asyncIterator](): AsyncIterator<RunStreamEvent> {
    return this.#stream[Symbol.asyncIterator]();
  }

  _addItem(item: RunStreamEvent): void {
    this.#controller?.enqueue(item);
  }

  _done(): void {
    this.#controller?.close();
    this.#controller = undefined;
    this.#resolveCompleted();
    this.#detachAbortHandler();
  }

  _raiseError(error: unknown): void {
    this.#error = error;
    this.#failed = true;
    this.#failStreamWhenRead();
    this.#rejectCompleted(error);
    // A caller that only reads the stream gets the error there.
    this.completed.catch((reason) => {
      logModelAndToolActionDebug(logger, "Resulted in an error:", reason);
    });
    this.#detachAbortHandler();
  }

  #failStreamWhenRead(): void {
    // The stream wants more only when no event waits in it.
    if (this.#failed && this.#controller && (this.#controller.desiredSize ?? 0) > 0) {
      this.#controller.error(this.#error);
      this.#controller = undefined;
    }
  }

  #handleAbort(): void {
    this.#cancelled = true;
    try {
      this.#controller?.close();
    } catch (error) {
      logModelAndToolActionDebug(logger, "Failed to close readable stream on abort:", error);
    }
    this.#controller = undefined;
    this.#detachAbortHandler();
  }
}
