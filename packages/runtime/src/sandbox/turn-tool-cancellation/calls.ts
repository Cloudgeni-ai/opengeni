import type { SecretResolver } from "@opengeni/contracts";
import { posix } from "node:path";
import type { CredentialEnvironment } from "../credential-profile-delivery";
import { runWithToolCallCorrelation } from "../op-correlation";
import {
  type RoutedCallScope,
  newRoutedCallScope,
  settleRoutedCallNotStarted,
} from "../routing/routed-call-scope";
import { SecretLeakGuard, secretLedgerKeyFor } from "../secret-leak-guard";
import { cancellationError } from "./command-results";
import {
  type ActiveRemoteExec,
  type ActiveShellSession,
  type CommandCancellationSession,
  type FunctionTool,
  type FunctionToolInvoke,
  type PendingShellStart,
  type ToolCallDetails,
  type TurnToolCancellationControllerOptions,
  type TurnToolCancellationFence,
  delay,
} from "./types";

/** The calls a turn has in flight, and when all of them have ended. @internal */
export abstract class TurnToolCalls {
  protected cancelled = false;
  protected readonly observationCancellation = new AbortController();
  protected reason: unknown;
  protected readonly inFlight = new Set<Promise<unknown>>();
  protected readonly shellSessions = new Map<number, ActiveShellSession>();
  /** See setForegroundWaitYield. */
  protected foregroundWaitYield = false;
  protected readonly pendingShellStarts = new Set<PendingShellStart>();
  protected readonly remoteExecs = new Set<ActiveRemoteExec>();
  /** See handOffRemoteOperations. */
  protected remoteHandOff = false;
  protected askRemoteHandOff: () => void = () => {};
  protected readonly remoteHandOffAsked = new Promise<void>((resolve) => {
    this.askRemoteHandOff = resolve;
  });
  protected rawExecInvoke: FunctionToolInvoke | null = null;
  protected rawWriteInvoke: FunctionToolInvoke | null = null;
  protected drainPromise: Promise<void> | null = null;
  protected readonly signal: AbortSignal | undefined;
  /** See TurnToolCancellationControllerOptions.abandonSignal. */
  protected readonly abandonSignal: AbortSignal | undefined;
  protected readonly onAbort = (): void => this.cancel(this.signal?.reason);
  protected readonly shellMarkerDirectory: string;
  protected readonly secretResolver: SecretResolver | null;
  /** Keeps values this attempt delivers out of git commits and pushes. */
  protected readonly leakGuard: SecretLeakGuard | null;
  protected readonly credentials: CredentialEnvironment | null;
  protected readonly secretFileSessions = new Set<CommandCancellationSession>();
  /** Routed-call scopes of this attempt's `exec_command` calls, by call id. */
  private readonly commandCallScopes = new Map<string, RoutedCallScope>();

  constructor(signal?: AbortSignal, options: TurnToolCancellationControllerOptions = {}) {
    this.signal = signal;
    this.abandonSignal = options.abandonSignal;
    const temporaryDirectory = options.sandboxTemporaryDirectory || "/tmp";
    this.shellMarkerDirectory = posix.join(temporaryDirectory, "opengeni-turn-shell");
    const resolver = options.secretResolver ?? null;
    this.leakGuard = resolver
      ? new SecretLeakGuard(
          options.secretLedgerKey ?? secretLedgerKeyFor(null),
          resolver.principal.workspaceId,
        )
      : null;
    this.secretResolver = resolver && this.leakGuard ? this.leakGuard.wrapResolver(resolver) : null;
    this.credentials = options.credentials ?? null;
    if (signal?.aborted) {
      this.cancel(signal.reason);
    } else {
      signal?.addEventListener("abort", this.onAbort, { once: true });
    }
  }

  /** Every retry and poll interval of this controller. Once the owner abandons
   * the attempt, the interval rejects with the abandonment reason, so no
   * observation or cancellation loop outlives its owner. */
  protected async pause(milliseconds: number): Promise<void> {
    const abandon = this.abandonSignal;
    if (!abandon) return await delay(milliseconds);
    abandon.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbandon = (): void => {
        clearTimeout(timer);
        reject(abandon.reason);
      };
      const timer = setTimeout(() => {
        abandon.removeEventListener("abort", onAbandon);
        resolve();
      }, milliseconds);
      abandon.addEventListener("abort", onAbandon, { once: true });
    });
  }

  outstandingWriters(): ReturnType<NonNullable<TurnToolCancellationFence["outstandingWriters"]>> {
    return [
      { kind: "tool_call" as const, count: this.inFlight.size },
      { kind: "shell_session" as const, count: this.shellSessions.size },
      { kind: "pending_shell_start" as const, count: this.pendingShellStarts.size },
      { kind: "remote_operation" as const, count: this.remoteExecs.size },
    ].filter(({ count }) => count > 0);
  }

  setForegroundWaitYield(active: boolean): void {
    this.foregroundWaitYield = active;
    // A remote operation waits in its provider in one block: ask it to return
    // its background handle now instead of at the end of its window.
    if (active) for (const remoteExec of this.remoteExecs) remoteExec.requestYield();
  }

  settleCommandCallsNotStarted(): string[] {
    const settled: string[] = [];
    for (const [callId, scope] of this.commandCallScopes) {
      if (settleRoutedCallNotStarted(scope)) settled.push(callId);
    }
    return settled;
  }

  protected routedCallScope(tool: FunctionTool, details: ToolCallDetails | undefined) {
    const callId = details?.toolCall?.callId;
    if (tool.name !== "exec_command" || typeof callId !== "string" || callId.length === 0) {
      return newRoutedCallScope();
    }
    // A call id invoked again shares its scope: the id is settled as not
    // started only if no invocation of it got past route resolution.
    const existing = this.commandCallScopes.get(callId);
    if (existing) return existing;
    const scope = newRoutedCallScope();
    this.commandCallScopes.set(callId, scope);
    return scope;
  }

  protected async correlatedInvoke(
    invoke: FunctionToolInvoke,
    runContext: Parameters<FunctionToolInvoke>[0],
    input: string,
    details: Parameters<FunctionToolInvoke>[2],
  ) {
    const callId = details?.toolCall?.callId;
    return callId
      ? await runWithToolCallCorrelation(
          callId,
          async () => await invoke(runContext, input, details),
        )
      : await invoke(runContext, input, details);
  }

  protected track<T>(operation: () => Promise<T>): Promise<T> {
    if (this.cancelled) return Promise.reject(cancellationError(this.reason));
    const promise = Promise.resolve().then(async () => {
      if (this.cancelled) throw cancellationError(this.reason);
      return await operation();
    });
    return this.retainInFlight(promise);
  }

  protected retainInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise);
    void promise
      .finally(() => {
        this.inFlight.delete(promise);
      })
      .catch(() => undefined);
    return promise;
  }
  abstract cancel(reason?: unknown): void;
}
