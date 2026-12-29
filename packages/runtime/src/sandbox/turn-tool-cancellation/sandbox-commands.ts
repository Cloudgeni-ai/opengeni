import type { ChannelAExecArgs, ChannelASession } from "../channel-a/types";
import {
  hasTypedExecHandleLoss,
  parseExecBannerExitCode,
  parseExecBannerSessionId,
} from "../exec-banner";
import { withNativeSynchronousCommandCollection } from "../native-synchronous-collection";
import { runWithToolCallCorrelation, sanitizeOpIdToken } from "../op-correlation";
import { withPendingCommandSupervision } from "../provider-command-session";
import {
  RoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
} from "../routing/routing-session/errors";
import {
  type SynchronousCommandResult,
  observeSynchronousCommand,
  synchronousCommandPage,
} from "../synchronous-command";
import { SynchronousCommandOutcomeUnknownError } from "../errors";
import {
  appendBoundedOutput,
  cancellationError,
  completedCommandBanner,
  execOutput,
  nativeCommandBanner,
  nativeCommandResult,
  parsedObject,
  retainedProcessSession,
} from "./command-results";
import { TurnToolDrain } from "./drain";
import { TURN_PROVIDER_YIELD_SLICE_MS, cappedYield } from "./model-wait";
import {
  SHELL_POLL_MS,
  cancellableShellCommand,
  cancellableSynchronousShellCommand,
  shellMarkerPath,
} from "./shell-scripts";
import {
  type ActiveShellSession,
  type FunctionToolInvoke,
  type TurnSandboxCommandArgs,
  type TurnSandboxCommandResult,
  type TurnSandboxCommandSession,
  usesRemoteOperationCancellation,
} from "./types";

/** Runs commands of the turn itself, not of the model. @internal */
export class TurnSandboxCommands extends TurnToolDrain {
  runCancellable<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.track(async () => {
      const working = work(this.observationCancellation.signal);
      void working.catch(() => undefined);
      return await Promise.race([
        working,
        // The worker is going: the work goes on stopping what it started for as
        // long as the process lives, but nothing waits for it.
        this.remoteHandOffAsked.then((): never => {
          throw cancellationError(this.reason);
        }),
      ]);
    });
  }

  runSandboxCommand(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
  ): Promise<unknown> {
    return this.runSandboxCommandInternal(session, args, false);
  }

  async runSandboxCommandStructured(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
  ): Promise<TurnSandboxCommandResult> {
    return (await this.runSandboxCommandInternal(session, args, true)) as TurnSandboxCommandResult;
  }

  /** Filesystem protocols need complete output and non-PTY execution. Reuse
   * the pending-start/physical cancellation registration, not the model wait
   * or background-adoption path, and only consume original terminal proof. */
  async runSandboxCommandSynchronous(
    session: ChannelASession,
    args: ChannelAExecArgs,
  ): Promise<SynchronousCommandResult> {
    const definedArgs: TurnSandboxCommandArgs = {
      cmd: args.cmd,
      tty: false,
      ...(args.workdir !== undefined ? { workdir: args.workdir } : {}),
      ...(args.shell !== undefined ? { shell: args.shell } : {}),
      ...(args.login !== undefined ? { login: args.login } : {}),
      ...(args.runAs !== undefined ? { runAs: args.runAs } : {}),
      ...(args.yieldTimeMs !== undefined ? { yieldTimeMs: args.yieldTimeMs } : {}),
      ...(args.maxOutputTokens !== undefined ? { maxOutputTokens: args.maxOutputTokens } : {}),
    };
    return (await withNativeSynchronousCommandCollection(session, () =>
      this.runSandboxCommandInternal(session, definedArgs, true, true),
    )) as SynchronousCommandResult;
  }

  private runSandboxCommandInternal(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
    structured: boolean,
    lossless = false,
  ): Promise<unknown> {
    return this.track(async () => {
      const startedAt = performance.now();
      if (!session.exec && !session.execCommand) {
        throw new Error("Sandbox session does not support command execution");
      }
      const lifecycleRunContext = {} as Parameters<FunctionToolInvoke>[0];

      const invokeExecNative = async (input: string): Promise<unknown> => {
        const parsed = parsedObject(input);
        if (!parsed || typeof parsed.cmd !== "string") {
          throw new Error("Sandbox lifecycle command input was invalid");
        }
        const commandArgs: TurnSandboxCommandArgs = {
          cmd: parsed.cmd,
          ...(typeof parsed.workdir === "string" ? { workdir: parsed.workdir } : {}),
          ...(typeof parsed.shell === "string" ? { shell: parsed.shell } : {}),
          ...(typeof parsed.login === "boolean" ? { login: parsed.login } : {}),
          ...(typeof parsed.tty === "boolean" ? { tty: parsed.tty } : {}),
          ...(typeof parsed.yield_time_ms === "number"
            ? { yieldTimeMs: parsed.yield_time_ms }
            : {}),
          ...(typeof parsed.max_output_tokens === "number"
            ? { maxOutputTokens: parsed.max_output_tokens }
            : {}),
          ...(typeof parsed.run_as === "string" ? { runAs: parsed.run_as } : {}),
        };
        // Provider PTY/session semantics live on execCommand (the same surface
        // used by the SDK shell tool). Some providers expose a lower-level exec
        // that waits for natural completion even when tty/yield are supplied;
        // choosing it here would put lifecycle setup back outside the <=2s
        // Steer/Pause boundary. Connected machines advertise no PTY and use the
        // structured exec path so their durable OpCancel correlation is retained.
        const result =
          session.supportsPty?.() !== false && session.execCommand
            ? await session.execCommand(commandArgs)
            : session.exec
              ? await session.exec(commandArgs)
              : await session.execCommand!(commandArgs);
        return result;
      };
      const invokeExec: FunctionToolInvoke = async (_runContext, input) =>
        nativeCommandBanner(await invokeExecNative(input));
      // `signal` stops only this runner's own eager reads when the turn is
      // cancelled. The registered shell's control reads (the writer drain's
      // exit proof) must never carry it: after a cancellation it is always
      // aborted, and a command that exited on its own, whose wrapper already
      // removed its identity marker, could then never be proven settled.
      const lifecycleWrite = (signal?: AbortSignal): FunctionToolInvoke | null =>
        session.writeStdin || session.writeStdinForProcessControl
          ? async (_runContext, input) => {
              const parsed = parsedObject(input);
              if (!parsed || typeof parsed.session_id !== "number") {
                throw new Error("Sandbox lifecycle stdin input was invalid");
              }
              const directArgs = {
                sessionId: parsed.session_id,
                ...(signal ? { signal } : {}),
                ...(typeof parsed.chars === "string" ? { chars: parsed.chars } : {}),
                ...(typeof parsed.yield_time_ms === "number"
                  ? { yieldTimeMs: parsed.yield_time_ms }
                  : {}),
                ...(typeof parsed.max_output_tokens === "number"
                  ? { maxOutputTokens: parsed.max_output_tokens }
                  : {}),
              };
              if (
                session.hasRetainedProcess?.(parsed.session_id) === true &&
                session.writeStdinForProcessControl
              ) {
                return await session.writeStdinForProcessControl(directArgs);
              }
              if (!session.writeStdin) {
                throw new Error(
                  "Sandbox lifecycle command yielded an unretained session without stdin support",
                );
              }
              return await session.writeStdin!(directArgs);
            }
          : null;
      const invokeWrite = lifecycleWrite(this.observationCancellation.signal);
      const controlWrite = lifecycleWrite();
      const correlationId = `turn_lifecycle_${crypto.randomUUID()}`;
      const useRemoteOpCancellation = await usesRemoteOperationCancellation(session);
      if (this.cancelled) throw cancellationError(this.reason);
      const interactive = args.tty ?? !lossless;
      const remoteExec =
        session.cancelExecCommand && useRemoteOpCancellation
          ? this.registerRemoteExec(session, `${sanitizeOpIdToken(correlationId)}:0`, {
              // A lifecycle command always reports its own exit, never a handle.
              yieldsToSteer: false,
            })
          : null;
      const markerPath = shellMarkerPath(
        crypto.randomUUID(),
        useRemoteOpCancellation ? undefined : this.shellMarkerDirectory,
      );
      const command = useRemoteOpCancellation
        ? args.cmd
        : lossless
          ? cancellableSynchronousShellCommand(args.cmd, markerPath)
          : cancellableShellCommand(args.cmd, markerPath);
      const commandInput = JSON.stringify({
        cmd: command,
        ...(args.workdir ? { workdir: args.workdir } : {}),
        ...(args.shell ? { shell: args.shell } : {}),
        ...(args.login !== undefined ? { login: args.login } : {}),
        ...(args.runAs ? { run_as: args.runAs } : {}),
        tty: useRemoteOpCancellation ? args.tty : interactive,
        yield_time_ms: useRemoteOpCancellation
          ? args.yieldTimeMs
          : cappedYield(args.yieldTimeMs, TURN_PROVIDER_YIELD_SLICE_MS),
        ...(args.maxOutputTokens !== undefined ? { max_output_tokens: args.maxOutputTokens } : {}),
      });
      const pendingStart = useRemoteOpCancellation
        ? null
        : this.registerPendingShellStart({
            markerPath,
            token: markerPath.slice(markerPath.lastIndexOf("/") + 1),
            runContext: lifecycleRunContext,
            execInvoke: invokeExec,
            session,
            cancelProviderStart: session.cancelPendingExecCommand
              ? session.cancelPendingExecCommand.bind(session)
              : null,
          });

      let initialNative: Awaited<ReturnType<FunctionToolInvoke>>;
      try {
        initialNative = await this.untilRemoteCustody(
          remoteExec,
          runWithToolCallCorrelation(
            correlationId,
            async () =>
              await withPendingCommandSupervision(pendingStart?.supervision, () =>
                invokeExecNative(commandInput),
              ),
            {
              onDurableOpIdMinted: (opId) => remoteExec?.noteMinted(opId),
              onDurableOpOwnershipTransferStarted: (opId) =>
                remoteExec?.startOwnershipTransfer(opId),
              onDurableOpOwnershipTransferFailed: (opId) => remoteExec?.failOwnershipTransfer(opId),
              onDurableOpOwnershipTransferred: (opId) =>
                remoteExec?.releaseCancellationAuthority(opId),
              onRemoteOperationNotDispatched: (opId) => remoteExec?.settleNotDispatched(opId),
              onRemoteOperationTransportSelected: (transport) =>
                remoteExec?.bindTransport(transport),
            },
          ),
        );
      } catch (error) {
        remoteExec?.settleIfNeverMinted();
        const retainedProcess =
          !useRemoteOpCancellation && error instanceof RoutingMutationOutcomeUnknownError
            ? error.retainedProcess
            : null;
        const processSession =
          retainedProcess === null
            ? null
            : retainedProcessSession(session, retainedProcess.providerSessionId);
        if (retainedProcess && processSession) {
          // The lifecycle/Channel-A entry point must preserve the same exact
          // process handoff as the model-tool entry point below. A routing
          // session can reject the provider output while its parent promotion
          // is still pending; cancellation retries that promotion on the
          // already-bound backend before draining the physical process.
          this.shellSessions.set(retainedProcess.providerSessionId, {
            sessionId: retainedProcess.providerSessionId,
            markerPath,
            token: markerPath.slice(markerPath.lastIndexOf("/") + 1),
            interactive,
            runContext: lifecycleRunContext,
            execInvoke: invokeExec,
            writeInvoke: controlWrite,
            processSession,
            typedHandleLoss: hasTypedExecHandleLoss(session, retainedProcess.providerSessionId),
            identity: null,
            identityValidated: false,
            cancellation: null,
          });
          pendingStart?.settle(retainedProcess.providerSessionId);
        }
        pendingStart?.settle();
        if (remoteExec && !remoteExec.settled) {
          const observed = await remoteExec.observe();
          if (observed?.status === "completed") {
            if (this.cancelled) throw cancellationError(this.reason);
            if (observed.failure) throw observed.failure;
            initialNative = observed.result;
          } else {
            if (this.cancelled) throw cancellationError(this.reason);
            throw error;
          }
        } else {
          throw error;
        }
      }
      remoteExec?.settleIfNeverMinted();
      const initial = nativeCommandBanner(initialNative);
      const initialResult = nativeCommandResult(initialNative);
      const initialPage = lossless
        ? synchronousCommandPage(
            session as ChannelASession,
            initialNative as string | import("../channel-a/types").ChannelAExecResult,
          )
        : null;
      if (useRemoteOpCancellation) {
        const hasTerminalReceipt = initialPage
          ? initialPage.exitCode !== null
          : initialResult.exitCode !== null;
        if (hasTerminalReceipt) remoteExec?.settle();
        if (hasTerminalReceipt && this.cancelled && !remoteExec?.ownershipTransferred) {
          throw cancellationError(this.reason);
        }
        if (initialPage) {
          const readProcess =
            session.writeStdinForProcessControl?.bind(session) ?? session.writeStdin?.bind(session);
          let result: SynchronousCommandResult;
          try {
            result = await observeSynchronousCommand(initialPage, async (originalSessionId) => {
              if (!readProcess) {
                throw new Error("Remote command did not report terminal completion");
              }
              const raw = await readProcess({
                sessionId: originalSessionId,
                chars: "",
                yieldTimeMs: TURN_PROVIDER_YIELD_SLICE_MS,
                ...(args.maxOutputTokens !== undefined
                  ? { maxOutputTokens: args.maxOutputTokens }
                  : {}),
              });
              if (typeof raw !== "string") {
                throw new Error("Remote command observation returned an invalid result");
              }
              return synchronousCommandPage(session as ChannelASession, raw, originalSessionId);
            });
          } catch (error) {
            // Output uncertainty does not release joined physical cleanup, but
            // cancellation that already won remains the invocation's result.
            if (this.cancelled && !remoteExec?.ownershipTransferred) {
              throw cancellationError(this.reason);
            }
            throw error;
          }
          // A numeric provider session is an exact observation handle too.
          // Keep the remote cancellation fence until its terminal receipt has
          // been read, then let the caller apply cancellation before success.
          remoteExec?.settle();
          if (this.cancelled && !remoteExec?.ownershipTransferred) {
            throw cancellationError(this.reason);
          }
          return result;
        }
        if (!structured) {
          if (hasTerminalReceipt && this.cancelled && !remoteExec?.ownershipTransferred) {
            throw cancellationError(this.reason);
          }
          return initial;
        }
        if (initialResult.exitCode === null) {
          throw new Error("Sandbox command did not report a terminal exit code");
        }
        const result = {
          stdout: initialResult.stdout,
          stderr: initialResult.stderr,
          exitCode: initialResult.exitCode,
          wallTimeSeconds: Math.max(
            initialResult.wallTimeSeconds,
            (performance.now() - startedAt) / 1_000,
          ),
        } satisfies TurnSandboxCommandResult;
        if (this.cancelled && !remoteExec?.ownershipTransferred) {
          throw cancellationError(this.reason);
        }
        return result;
      }

      const sessionId = parseExecBannerSessionId(initial);
      if (sessionId === null) {
        pendingStart?.settle();
        const hasTerminalInitialReceipt = initialPage
          ? initialPage.exitCode !== null
          : initialResult.exitCode !== null;
        if (this.cancelled && hasTerminalInitialReceipt) throw cancellationError(this.reason);
        if (initialPage)
          return await observeSynchronousCommand(initialPage, async () => {
            throw new Error("Original command has no observation handle");
          });
        if (!structured) return initial;
        if (initialResult.exitCode === null) {
          throw new Error("Sandbox command did not report a terminal exit code");
        }
        return {
          stdout: initialResult.stdout,
          stderr: initialResult.stderr,
          exitCode: initialResult.exitCode,
          wallTimeSeconds: Math.max(
            initialResult.wallTimeSeconds,
            (performance.now() - startedAt) / 1_000,
          ),
        } satisfies TurnSandboxCommandResult;
      }
      const token = markerPath.slice(markerPath.lastIndexOf("/") + 1);
      const state: ActiveShellSession = {
        sessionId,
        markerPath,
        token,
        interactive,
        runContext: lifecycleRunContext,
        execInvoke: invokeExec,
        writeInvoke: controlWrite,
        processSession: retainedProcessSession(session, sessionId),
        typedHandleLoss: hasTypedExecHandleLoss(session, sessionId),
        identity: null,
        identityValidated: false,
        cancellation: null,
      };
      this.shellSessions.set(sessionId, state);
      pendingStart?.settle(sessionId);
      if (!invokeWrite) {
        if (initialPage)
          throw new SynchronousCommandOutcomeUnknownError(sessionId, {
            stdout: initialPage.stdout,
            stderr: initialPage.stderr,
          });
        throw new Error("Sandbox lifecycle command yielded without stdin support");
      }
      if (initialPage) {
        let result: SynchronousCommandResult;
        try {
          result = await observeSynchronousCommand(initialPage, async (originalSessionId) => {
            if (this.cancelled) throw cancellationError(this.reason);
            const next = await invokeWrite(
              lifecycleRunContext,
              JSON.stringify({
                session_id: originalSessionId,
                chars: "",
                yield_time_ms: TURN_PROVIDER_YIELD_SLICE_MS,
                ...(args.maxOutputTokens !== undefined
                  ? { max_output_tokens: args.maxOutputTokens }
                  : {}),
              }),
            );
            if (this.cancelled) throw cancellationError(this.reason);
            if (typeof next !== "string")
              throw new Error("Internal command observation returned an invalid result");
            return synchronousCommandPage(session as ChannelASession, next, originalSessionId);
          });
        } catch (error) {
          if (this.cancelled) throw cancellationError(this.reason);
          if (
            error instanceof SynchronousCommandOutcomeUnknownError &&
            isRoutingMutationOutputRejectedError(error.cause)
          )
            throw error.cause;
          throw error;
        }
        this.shellSessions.delete(sessionId);
        return { ...result, wallTimeSeconds: (performance.now() - startedAt) / 1_000 };
      }
      const maxOutputTokens = args.maxOutputTokens ?? 20_000;
      const initialOutput = execOutput(initial);
      let output = initialOutput ? appendBoundedOutput("", initialOutput, maxOutputTokens) : "";
      let stdout = appendBoundedOutput("", initialResult.stdout, maxOutputTokens);
      const stderr = appendBoundedOutput("", initialResult.stderr, maxOutputTokens);
      while (true) {
        if (this.cancelled) throw cancellationError(this.reason);
        const next = await invokeWrite(
          lifecycleRunContext,
          JSON.stringify({
            session_id: sessionId,
            chars: "",
            yield_time_ms: TURN_PROVIDER_YIELD_SLICE_MS,
            max_output_tokens: maxOutputTokens,
          }),
          undefined,
        );
        if (typeof next !== "string") {
          throw new Error("Sandbox lifecycle stdin returned an invalid result");
        }
        if (this.cancelled) throw cancellationError(this.reason);
        const nextOutput = execOutput(next);
        if (nextOutput) {
          output = appendBoundedOutput(output, nextOutput, maxOutputTokens);
          stdout = appendBoundedOutput(stdout, nextOutput, maxOutputTokens);
        }
        const exitCode = parseExecBannerExitCode(next);
        if (exitCode !== null) {
          this.shellSessions.delete(sessionId);
          if (!structured) return completedCommandBanner(exitCode, output);
          return {
            stdout,
            stderr,
            exitCode,
            wallTimeSeconds: (performance.now() - startedAt) / 1_000,
          } satisfies TurnSandboxCommandResult;
        }
        // A conforming provider blocks for the requested yield. This fallback
        // prevents a non-conforming implementation from turning a long setup
        // command into a hot control-plane polling loop.
        await this.pause(SHELL_POLL_MS);
      }
    });
  }
}
