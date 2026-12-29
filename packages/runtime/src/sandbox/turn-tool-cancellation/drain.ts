import { cancellationError } from "./command-results";
import { TurnShellProcesses } from "./shell-processes";
import type { ActiveRemoteExec } from "./types";

/** Stops a turn's calls and waits until nothing it started is still running. @internal */
export class TurnToolDrain extends TurnShellProcesses {
  cancel(reason?: unknown): void {
    if (!this.cancelled) {
      this.cancelled = true;
      this.reason = reason;
      this.observationCancellation.abort(cancellationError(reason));
      this.signal?.removeEventListener("abort", this.onAbort);
    }
    void this.ensureDrain().catch(() => undefined);
  }

  async waitForQuiescence(): Promise<void> {
    this.cancel(this.reason);
    await this.ensureDrain();
  }

  handOffRemoteOperations(): void {
    // Running cancellation loops read this on their next custody request.
    this.remoteHandOff = true;
    this.askRemoteHandOff();
  }

  /**
   * Wait for a remote operation's foreground invocation, unless cancellation
   * commits the operation to durable custody first (handOffRemoteOperations):
   * then the invocation ends as cancelled and the provider wait finishes, or
   * dies with its worker, on its own. Its result has no reader either way.
   */
  protected async untilRemoteCustody<T>(
    remoteExec: ActiveRemoteExec | null,
    operation: Promise<T>,
  ): Promise<T> {
    if (!remoteExec) return await operation;
    const outcome = await Promise.race([
      operation.then((value) => ({ kind: "returned" as const, value })),
      remoteExec.custodyCommitted.then(() => ({ kind: "custody" as const })),
    ]);
    if (outcome.kind === "custody") throw cancellationError(this.reason);
    return outcome.value;
  }

  async clearSecretFiles(): Promise<void> {
    const sessions = [...this.secretFileSessions];
    this.secretFileSessions.clear();
    // One unavailable backend must not prevent cleanup on the others. Observe
    // every rejection even when another provider never answers.
    await Promise.all(sessions.map(async (session) => await session.clearSecretFilesForAttempt!()));
  }

  private ensureDrain(): Promise<void> {
    if (!this.drainPromise) {
      const drain = this.drain();
      this.drainPromise = drain;
      void drain.catch(() => {
        // A bounded observation failure is not a quiescence receipt. Preserve
        // every registration, but allow a later drain to observe its SAME
        // native helper instead of permanently caching a rejected promise.
        if (this.drainPromise === drain) this.drainPromise = null;
      });
    }
    return this.drainPromise;
  }

  private async drain(): Promise<void> {
    while (true) {
      // An abandoned attempt keeps every registration (nothing here is exit
      // proof); its owner hands them to durable custody instead. Its remote
      // op-stream commands still get their idempotent OpCancel once: it does
      // not go through the refused provider path and stops a Connected Machine
      // command that would otherwise run until its own timeout.
      if (this.abandonSignal?.aborted) {
        for (const exec of this.remoteExecs) {
          void Promise.resolve()
            .then(async () => await exec.cancel())
            .catch(() => undefined);
        }
        this.abandonSignal.throwIfAborted();
      }
      // Op-stream commands (connected/self-hosted machines) do not yield a PTY
      // session id. Issue their idempotent OpCancel first so the in-flight tool
      // promise can physically settle; cancellation-before-start is tombstoned
      // by the runner and therefore cannot race into a late process spawn.
      const remoteCancellations = [...this.remoteExecs].map(async (exec) => await exec.cancel());
      const pendingStartCancellations = [...this.pendingShellStarts].map(
        async (start) => await this.cancelPendingShellStart(start),
      );
      if (remoteCancellations.length > 0 || pendingStartCancellations.length > 0) {
        await Promise.all([...remoteCancellations, ...pendingStartCancellations]);
      }

      const sessions = [...this.shellSessions.values()];
      if (sessions.length > 0) {
        await Promise.all(sessions.map(async (session) => await this.cancelShellSession(session)));
      }

      const inFlight = [...this.inFlight];
      if (inFlight.length > 0) {
        await Promise.allSettled(inFlight);
      }

      if (
        this.inFlight.size === 0 &&
        this.shellSessions.size === 0 &&
        this.pendingShellStarts.size === 0 &&
        this.remoteExecs.size === 0
      )
        return;
    }
  }
}
