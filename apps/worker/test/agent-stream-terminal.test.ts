import { describe, expect, test } from "bun:test";
import { StreamedRunResult } from "../../../packages/runtime/src/agent-loop/result";
import {
  assertAgentStreamNotCancelled,
  assertSuccessfulAgentStreamCompletion,
  IncompleteAgentStreamError,
  requireAgentStreamFinalOutput,
} from "../src/activities/agent-turn/quiescence";
import { SandboxDeadlineRotationError } from "../src/activities/agent-turn/sandbox-provision";

describe("agent stream terminal authority", () => {
  test("an SDK abort EOF cannot become an empty successful turn", async () => {
    const runtimeController = new AbortController();
    const rotation = new SandboxDeadlineRotationError("sandbox-group", 7);
    const stream = new StreamedRunResult(
      { _currentStep: undefined } as never,
      runtimeController.signal,
    );
    const iterator = stream.toStream()[Symbol.asyncIterator]();

    runtimeController.abort(rotation);
    expect(await iterator.next()).toMatchObject({ done: true });

    // The run closes its readable side synchronously on abort, then rejects
    // `completed` when its internal run loop exits. Exercise that exact split
    // without replacing the real result with a friendlier fake.
    (
      stream as unknown as {
        _raiseError(error: unknown): void;
      }
    )._raiseError(rotation);

    await expect(
      assertSuccessfulAgentStreamCompletion({
        batcherFlush: Promise.resolve(),
        stream,
        temporalCancellationSignal: undefined,
        runtimeCancellationSignal: runtimeController.signal,
      }),
    ).rejects.toBe(rotation);
  });

  test("Temporal cancellation detaches hung cleanup but still prevents success", async () => {
    const cancellationController = new AbortController();
    const cancellation = new Error("STEER");
    const hung = new Promise<never>(() => undefined);
    const startedAt = performance.now();
    const completion = assertSuccessfulAgentStreamCompletion({
      batcherFlush: hung,
      stream: {
        completed: hung,
        error: null,
      },
      temporalCancellationSignal: cancellationController.signal,
      runtimeCancellationSignal: cancellationController.signal,
    });

    cancellationController.abort(cancellation);
    await expect(completion).rejects.toBe(cancellation);
    expect(performance.now() - startedAt).toBeLessThan(100);
  });

  test("an SDK completion rejection propagates without a cancellation signal", async () => {
    const providerFailure = new Error("provider stream failed after EOF");

    await expect(
      assertSuccessfulAgentStreamCompletion({
        batcherFlush: Promise.resolve(),
        stream: {
          completed: Promise.reject(providerFailure),
          error: null,
        },
        temporalCancellationSignal: undefined,
        runtimeCancellationSignal: new AbortController().signal,
      }),
    ).rejects.toBe(providerFailure);
  });

  test("a cancelled SDK stream cannot proceed to normal settlement", () => {
    expect(() => assertAgentStreamNotCancelled(true)).toThrow(IncompleteAgentStreamError);
    expect(() => assertAgentStreamNotCancelled(false)).not.toThrow();
  });

  test("a resolved SDK stream without final output fails closed", () => {
    expect(() => requireAgentStreamFinalOutput(undefined)).toThrow(IncompleteAgentStreamError);
  });

  test("an explicit empty final output remains a valid completed result", () => {
    expect(requireAgentStreamFinalOutput("")).toBe("");
  });

  test("a trusted input wait settles without provider final output", () => {
    expect(requireAgentStreamFinalOutput(undefined, true)).toBe("");
    expect(requireAgentStreamFinalOutput("not a wait receipt", true)).toBe("");
  });

  test("a wait-shaped provider result does not confer runtime yield authority", () => {
    const spoof = { status: "waiting_for_input" };
    expect(requireAgentStreamFinalOutput(spoof)).toBe(spoof);
    expect(() => requireAgentStreamFinalOutput(undefined, false)).toThrow(
      IncompleteAgentStreamError,
    );
  });

  test("accepted wait without an actual runner yield preserves the completed answer", () => {
    const acceptedOnly = { requested: true, yielded: false };
    expect(requireAgentStreamFinalOutput("Completed answer", acceptedOnly.yielded)).toBe(
      "Completed answer",
    );
    expect(() => requireAgentStreamFinalOutput(undefined, acceptedOnly.yielded)).toThrow(
      IncompleteAgentStreamError,
    );
  });
});
