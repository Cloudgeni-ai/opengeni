import { describe, expect, test } from "bun:test";
import {
  DirectSandboxOperationBudget,
  SandboxChannelAService,
  SandboxDirectOperationAbandonedError,
  type ChannelASession,
} from "../src/sandbox";

// inc-prod-direct-op-stdin-loop: an API-direct terminal command on Modal
// yielded a process, then every read of it failed (the provider had lost the
// handle). Cancelling it retried exit proof forever, about 8 failed writeStdin
// calls a second, for 11 hours, because the cancellation loops wait for proof
// that only durable reconciliation could give, and that waits for the request.

const PROVIDER_SESSION_ID = 91;

/** A provider that started the command and then lost its handle. */
function lostHandleSession(onCall: () => void): ChannelASession {
  const lost = async (): Promise<never> => {
    onCall();
    throw new Error("Modal process handle is unavailable (missing_handle)");
  };
  return {
    supportsPty: () => true,
    hasRetainedProcess: (sessionId) => sessionId === PROVIDER_SESSION_ID,
    exec: async () => ({
      stdout: "started\n",
      stderr: "",
      exitCode: null,
      sessionId: PROVIDER_SESSION_ID,
    }),
    writeStdin: lost,
    writeStdinForProcessControl: lost,
    execCommandForProcessControl: lost,
  };
}

/** What the routed session does for a direct request: every provider call
 * passes the request's budget. */
function budgeted(session: ChannelASession, budget: DirectSandboxOperationBudget): ChannelASession {
  const wrap =
    <A extends unknown[], R>(op: string, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const settle = await budget.admitProviderCall(op);
      try {
        const result = await fn(...args);
        settle("ok");
        return result;
      } catch (error) {
        settle("failed");
        throw error;
      }
    };
  return {
    ...session,
    exec: wrap("exec", session.exec!),
    writeStdin: wrap("writeStdin", session.writeStdin!),
    writeStdinForProcessControl: wrap("writeStdin", session.writeStdinForProcessControl!),
    execCommandForProcessControl: wrap("execCommand", session.execCommandForProcessControl!),
  };
}

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await Bun.sleep(ms);
  return settled;
}

describe("direct terminal exec after the provider loses the process handle", () => {
  test("the owner's abandon signal ends the cleanup loop and its provider calls", async () => {
    let calls = 0;
    const abandon = new AbortController();
    const service = new SandboxChannelAService({
      session: lostHandleSession(() => (calls += 1)),
      abandonSignal: abandon.signal,
    });
    const response = service.terminalExec({
      command: "sleep 600",
      cwd: "",
      timeoutMs: 120_000,
      emitStream: false,
    });

    // The loop from the incident: failed reads keep being retried.
    expect(await settledWithin(response, 1_000)).toBe(false);
    expect(calls).toBeGreaterThan(3);

    const reason = new Error("abandoned by its owner");
    abandon.abort(reason);
    const startedAt = performance.now();
    await expect(response).rejects.toBe(reason);
    expect(performance.now() - startedAt).toBeLessThan(1_000);

    const after = calls;
    await Bun.sleep(600);
    expect(calls).toBe(after);
  }, 15_000);

  test("a direct budget stops it after repeated provider failures", async () => {
    let calls = 0;
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 10,
      backoffBaseMs: 1,
      backoffMaxMs: 20,
      settleGraceMs: 2_000,
    });
    const service = new SandboxChannelAService({
      session: budgeted(
        lostHandleSession(() => (calls += 1)),
        budget,
      ),
      abandonSignal: budget.signal,
    });

    const error = await budget
      .run(() =>
        service.terminalExec({
          command: "sleep 600",
          cwd: "",
          timeoutMs: 120_000,
          emitStream: false,
        }),
      )
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SandboxDirectOperationAbandonedError);
    expect(error).toMatchObject({ reason: "provider_failures", consecutiveFailures: 10 });
    expect(calls).toBe(10);
    const after = calls;
    await Bun.sleep(300);
    expect(calls).toBe(after);
    budget.dispose();
  }, 15_000);
});
