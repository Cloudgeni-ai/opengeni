import { isSecretReferenceError } from "@opengeni/contracts";
import { sendCommandInput } from "./command-input";
import { withCredentialProfileNotes } from "./credential-profile-delivery";
import {
  hasTypedExecHandleLoss,
  isExecSessionLostBanner,
  parseExecBannerExitCode,
  parseExecBannerSessionId,
} from "./exec-banner";
import { runWithToolCallCorrelation, sanitizeOpIdToken } from "./op-correlation";
import {
  ProviderCommandObservationUnavailableError,
  withPendingCommandSupervision,
} from "./provider-command-session";
import {
  RoutingMutationOutcomeUnknownError,
  renderRoutingMutationOutcomeUnknownToolResult,
} from "./routing/routing-session";
import { runApplyPatchWithSandboxTiming } from "./routing/tool-call-sandbox-timing";
import {
  type SecretFilesWriter,
  bindSecretCarryToDispatch,
  prepareSecretExec,
  prepareSecretStdin,
  resolveSecretImagePath,
  resolveSecretPatchText,
  runWithSecretCarry,
} from "./secret-delivery";
import {
  appendBoundedOutput,
  cancellationError,
  completedCommandBanner,
  execOutput,
  nativeCommandResult,
  parsedObject,
  retainedProcessSession,
  runningCommandBanner,
} from "./turn-tool-cancellation/command-results";
import { wrapComputer } from "./turn-tool-cancellation/computer-tool";
import {
  CUT_POLLING_OUTPUT_QUIET_MS,
  CUT_POLLING_PROMPT_QUIET_MS,
  TURN_PROVIDER_YIELD_SLICE_MS,
  cappedYield,
  execCommandForegroundWait,
  foregroundWait,
  looksLikeInputPrompt,
} from "./turn-tool-cancellation/model-wait";
import { TurnSandboxCommands } from "./turn-tool-cancellation/sandbox-commands";
import {
  SHELL_POLL_MS,
  TURN_SCOPED_STEER_GRACE_MS,
  adoptableProcessGroupMarker,
  cancellableShellCommand,
  shellMarkerPath,
} from "./turn-tool-cancellation/shell-scripts";
import {
  renderDirectToolFault,
  withRouteMoveContainment,
} from "./turn-tool-cancellation/tool-faults";
import {
  type ActiveShellSession,
  type ApplyPatchEditor,
  type ApplyPatchTool,
  type CommandCancellationSession,
  type ComputerTool,
  type FunctionTool,
  type FunctionToolInvoke,
  type ToolCallDetails,
  type TurnToolCancellationController,
  type TurnToolCancellationControllerOptions,
  secretFilesWriter,
  secretLeakGuardRunner,
  secretLedgerWriter,
  usesRemoteOperationCancellation,
} from "./turn-tool-cancellation/types";

export {
  COMMAND_FINISH_FLOOR_MS,
  modelWaitMs,
  looksLikeInputPrompt,
  execCommandForegroundWait,
} from "./turn-tool-cancellation/model-wait";
export {
  TURN_SCOPED_STEER_GRACE_MS,
  isTurnShellMarkerPath,
  cancellableShellCommand,
  cancellableSynchronousShellCommand,
  PROCESS_GROUP_STOP_EXIT,
  processGroupStopCommand,
} from "./turn-tool-cancellation/shell-scripts";
export {
  renderDirectToolFault,
  ROUTE_MOVED_CALL_NOT_STARTED,
  isRouteMoveRefusal,
} from "./turn-tool-cancellation/tool-faults";
export {
  type TurnSandboxCommandArgs,
  type TurnSandboxCommandResult,
  type TurnSandboxCommandSession,
  type TurnToolCancellationFence,
  type TurnToolCancellationController,
  TurnSandboxCommandCancelledError,
  type TurnToolCancellationControllerOptions,
} from "./turn-tool-cancellation/types";

class TurnToolCancellationControllerImpl
  extends TurnSandboxCommands
  implements TurnToolCancellationController
{
  wrapTools<T>(tools: T[], session?: CommandCancellationSession): T[] {
    if (this.secretResolver?.enabled && session?.clearSecretFilesForAttempt) {
      this.secretFileSessions.add(session);
    }
    const structuralTools = tools as unknown as Array<Record<string, unknown>>;
    for (const tool of structuralTools) {
      if (tool.type !== "function") continue;
      const functionTool = tool as FunctionTool;
      if (functionTool.name === "exec_command") this.rawExecInvoke = functionTool.invoke;
      if (functionTool.name === "write_stdin") this.rawWriteInvoke = functionTool.invoke;
    }

    const wrapped = structuralTools.map((tool) => {
      if (tool.type === "function")
        return withRouteMoveContainment(
          this.wrapFunctionTool(tool as FunctionTool, session),
          (details) => this.routedCallScope(tool as FunctionTool, details),
        );
      if (tool.type === "apply_patch")
        return this.wrapApplyPatchTool(tool as ApplyPatchTool, session);
      if (tool.type === "computer") return this.wrapComputerTool(tool as ComputerTool);
      return tool;
    });
    const shellTool =
      structuralTools.find((tool) => tool.type === "function" && tool.name === "write_stdin") ??
      structuralTools.find((tool) => tool.type === "function" && tool.name === "exec_command");
    if (shellTool && !structuralTools.some((tool) => tool.name === "command_input")) {
      const write = wrapped.find(
        (tool) => tool.type === "function" && tool.name === "write_stdin",
      ) as FunctionTool | undefined;
      wrapped.push({
        ...shellTool,
        type: "function",
        name: "command_input",
        description:
          "Send nonempty stdin to a native command in this owning context using its numeric session ID. Input is a mutation, not an output read; use command_read for retained output. Connected Machine commands and OpenSandbox arbitrary stdin are unsupported.",
        parameters: {
          type: "object",
          properties: {
            session_id: { type: "integer", minimum: 0 },
            chars: { type: "string", minLength: 1 },
          },
          required: ["session_id", "chars"],
          additionalProperties: false,
        },
        strict: true,
        invoke: (runContext: unknown, raw: string, details?: ToolCallDetails) =>
          this.track(async () => {
            const input = parsedObject(raw);
            if (
              !input ||
              typeof input.session_id !== "number" ||
              !Number.isSafeInteger(input.session_id) ||
              input.session_id < 0 ||
              typeof input.chars !== "string" ||
              !input.chars
            ) {
              return "command_input failed: provide a native session_id and nonempty chars; use command_read for observation";
            }
            try {
              await session?.attachSessionProcess?.(input.session_id);
              if (session?.supportsCommandInput?.(input.session_id) === false) {
                return "command_input unsupported: this retained provider command has no arbitrary stdin capability";
              }
              if (
                !session?.supportsCommandInput &&
                (await session?.commandCancellationTransport?.()) === "remote_operation"
              ) {
                return "command_input unsupported: Connected Machine commands have no stdin transport";
              }
              if (write) {
                const result = await sendCommandInput(
                  {
                    writeStdinForProcessMutation: async (args) => {
                      const output = await write.invoke(
                        runContext,
                        JSON.stringify({
                          session_id: args.sessionId,
                          chars: args.chars,
                          yield_time_ms: args.yieldTimeMs,
                        }),
                        details,
                      );
                      if (typeof output !== "string")
                        throw new Error("Native stdin returned an invalid command result");
                      return output;
                    },
                  },
                  { providerSessionId: input.session_id, chars: input.chars },
                );
                return result.supported
                  ? result.result
                  : `command_input unsupported: ${result.reason}`;
              }
              if (session) {
                const result = await sendCommandInput(session, {
                  providerSessionId: input.session_id,
                  chars: input.chars,
                });
                return result.supported
                  ? result.result
                  : `command_input unsupported: ${result.reason}`;
              }
              return "command_input unsupported: no owning native stdin capability";
            } catch (error) {
              return renderDirectToolFault(error, input.session_id);
            }
          }),
      });
    }
    return wrapped as unknown as T[];
  }

  /** The body of the wrapped `exec_command` (see wrapFunctionTool). */
  private async invokeExecCommand(
    tool: FunctionTool,
    cancellationSession: CommandCancellationSession | undefined,
    runContext: Parameters<FunctionToolInvoke>[0],
    input: Parameters<FunctionToolInvoke>[1],
    details: Parameters<FunctionToolInvoke>[2],
    reportProfileNotes: (notes: string[]) => void,
  ): Promise<Awaited<ReturnType<FunctionToolInvoke>>> {
    const parsed = parsedObject(input);
    if (!parsed || typeof parsed.cmd !== "string") {
      return await this.correlatedInvoke(tool.invoke, runContext, input, details);
    }
    // `background` only selects this call's model-facing wait; no inner layer
    // reads it, so it is removed before the arguments are forwarded.
    const execWait = execCommandForegroundWait(parsed);
    const backgroundArgumentPresent = Object.hasOwn(parsed, "background");
    delete parsed.background;
    const token = crypto.randomUUID();
    const correlationId = details?.toolCall?.callId ?? `turn_exec_${token}`;
    const cancelExecCommand = cancellationSession?.cancelExecCommand;
    // Connected-machine exec is already a durable process-tree op and
    // may run on Windows/macOS/Linux. Its OpCancel needs no POSIX shell
    // wrapper and preserves the user's command byte-for-byte. PTY-backed
    // cloud/local sessions use the portable SDK session + POSIX marker.
    const useRemoteOpCancellation = await usesRemoteOperationCancellation(cancellationSession);
    const markerPath = shellMarkerPath(
      token,
      useRemoteOpCancellation ? undefined : this.shellMarkerDirectory,
    );
    if (this.cancelled) throw cancellationError(this.reason);
    // A git commit or push that would carry a value this sandbox received
    // for a reference is refused before anything resolves or runs.
    const guardRunner = this.leakGuard ? secretLeakGuardRunner(cancellationSession) : null;
    if (this.leakGuard) {
      const refusal = await this.leakGuard.check(
        parsed.cmd,
        guardRunner,
        typeof parsed.workdir === "string" ? parsed.workdir : undefined,
        this.observationCancellation.signal,
      );
      if (refusal !== null) return refusal;
      if (this.cancelled) throw cancellationError(this.reason);
    }
    // Secret references: managed sandboxes always parse the command in
    // POSIX sh (the wrapper below), so splice now; connected machines
    // splice in their own dialect at delivery. Resolution failures are
    // the tool result and nothing is dispatched or recorded.
    let secret: Awaited<ReturnType<typeof prepareSecretExec>>;
    try {
      secret = await prepareSecretExec(parsed.cmd, {
        resolver: this.secretResolver,
        dialect: useRemoteOpCancellation ? null : "posix",
        use: {
          surface: "shell",
          toolName: "exec_command",
          ...(details?.toolCall?.callId ? { sourceCallId: details.toolCall.callId } : {}),
        },
        credentials: this.credentials,
      });
    } catch (error) {
      if (isSecretReferenceError(error)) return error.toModelOutput();
      throw error;
    }
    await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
    if (secret?.notes) reportProfileNotes(secret.notes);
    if (this.cancelled) throw cancellationError(this.reason);
    const commandText = secret?.text ?? parsed.cmd;
    const interactive = parsed.tty !== false;
    const remoteExec =
      cancelExecCommand && useRemoteOpCancellation
        ? this.registerRemoteExec(cancellationSession!, `${sanitizeOpIdToken(correlationId)}:0`, {
            yieldsToSteer: true,
          })
        : null;
    const wrappedCommand = useRemoteOpCancellation
      ? null
      : cancellableShellCommand(commandText, markerPath);
    // A carry with only profile variables matches just this exact dispatch,
    // never a helper command run in the same call.
    const secretCarry = bindSecretCarryToDispatch(
      secret?.carry ?? null,
      wrappedCommand ?? commandText,
    );
    // A remote operation waits in the provider for its own yield, so it is
    // sent the effective wait: the larger of the requested wait and the
    // 60-second finish floor for a non-TTY foreground call, otherwise the
    // requested wait; requests are capped at 4 minutes.
    // Connected Machines cap it at the floor and end it early for a Steer
    // (yieldExecCommand).
    const remoteYieldMs = parsed.yield_time_ms === execWait.waitMs ? null : execWait.waitMs;
    const cancellableInput = useRemoteOpCancellation
      ? commandText === parsed.cmd && !backgroundArgumentPresent && remoteYieldMs === null
        ? input
        : JSON.stringify({
            ...parsed,
            cmd: commandText,
            ...(remoteYieldMs === null ? {} : { yield_time_ms: remoteYieldMs }),
          })
      : JSON.stringify({
          ...parsed,
          cmd: wrappedCommand,
          // Preserve an explicit pipe-mode request. When tty is omitted,
          // retain the historical PTY default and Ctrl-C fast path. Every
          // mode keeps the process marker plus TERM/KILL escalation, and
          // the short yield exposes the provider session promptly.
          tty: interactive,
          yield_time_ms: cappedYield(parsed.yield_time_ms, TURN_PROVIDER_YIELD_SLICE_MS),
        });
    const pendingStart = useRemoteOpCancellation
      ? null
      : this.registerPendingShellStart({
          markerPath,
          token,
          runContext,
          execInvoke: tool.invoke,
          session: cancellationSession ?? null,
          cancelProviderStart: cancellationSession?.cancelPendingExecCommand
            ? cancellationSession.cancelPendingExecCommand.bind(cancellationSession)
            : null,
        });
    const startedAt = performance.now();
    let output: Awaited<ReturnType<FunctionToolInvoke>>;
    try {
      output = await this.untilRemoteCustody(
        remoteExec,
        runWithSecretCarry(secretCarry, () =>
          runWithToolCallCorrelation(
            correlationId,
            async () =>
              await withPendingCommandSupervision(pendingStart?.supervision, () =>
                tool.invoke(runContext, cancellableInput, details),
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
        ),
      );
    } catch (error) {
      remoteExec?.settleIfNeverMinted();
      if (isSecretReferenceError(error)) {
        // Delivery-time refusal (e.g. cmd.exe on a machine), before dispatch.
        pendingStart?.settle();
        return error.toModelOutput();
      }
      const retainedProcess =
        !useRemoteOpCancellation && error instanceof RoutingMutationOutcomeUnknownError
          ? error.retainedProcess
          : null;
      const processSession =
        retainedProcess === null
          ? null
          : retainedProcessSession(cancellationSession, retainedProcess.providerSessionId);
      if (retainedProcess && processSession) {
        // The provider output remains rejected. DB promotion may be
        // durable already or pending after an ambiguous persistence
        // failure; the exact routing session owns that distinction and
        // retries promotion before any process control. Preserve only
        // its safe locator so turn finalization can drain it, and never
        // invoke a helper through the mutable current route.
        this.shellSessions.set(retainedProcess.providerSessionId, {
          sessionId: retainedProcess.providerSessionId,
          command: parsed.cmd,
          markerPath,
          token,
          interactive,
          runContext,
          execInvoke: tool.invoke,
          writeInvoke: this.rawWriteInvoke,
          processSession,
          typedHandleLoss: hasTypedExecHandleLoss(
            cancellationSession,
            retainedProcess.providerSessionId,
          ),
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
          output = observed.result;
        } else if (this.cancelled) {
          throw cancellationError(this.reason);
        } else if (error instanceof RoutingMutationOutcomeUnknownError) {
          return renderRoutingMutationOutcomeUnknownToolResult(error);
        } else {
          throw error;
        }
      } else if (error instanceof RoutingMutationOutcomeUnknownError) {
        return renderRoutingMutationOutcomeUnknownToolResult(error);
      } else {
        throw error;
      }
    }
    remoteExec?.settleIfNeverMinted();
    if (typeof output !== "string") {
      if (remoteExec && !remoteExec.ownershipTransferred) {
        const terminal = nativeCommandResult(output).exitCode !== null;
        if (terminal) remoteExec.settle();
        if (terminal && this.cancelled) throw cancellationError(this.reason);
      }
      pendingStart?.settle();
      return output;
    }
    if (remoteExec && !remoteExec.ownershipTransferred) {
      const terminal = nativeCommandResult(output).exitCode !== null;
      if (terminal) remoteExec.settle();
      if (terminal && this.cancelled) throw cancellationError(this.reason);
    }
    const sessionId = parseExecBannerSessionId(output);
    if (sessionId !== null) {
      const state: ActiveShellSession = {
        sessionId,
        command: parsed.cmd,
        markerPath: useRemoteOpCancellation ? null : markerPath,
        token: useRemoteOpCancellation ? null : token,
        interactive,
        runContext,
        execInvoke: tool.invoke,
        writeInvoke: this.rawWriteInvoke,
        processSession: retainedProcessSession(cancellationSession, sessionId),
        typedHandleLoss: hasTypedExecHandleLoss(cancellationSession, sessionId),
        identity: null,
        identityValidated: false,
        cancellation: null,
      };
      // Provider retention preserves the physical process but does not
      // transfer it to the session. Keep it turn-owned and cancellable
      // throughout eager waiting; successful adoption removes it below
      // immediately before the running receipt is returned.
      this.shellSessions.set(sessionId, state);
      pendingStart?.settle(sessionId);
      // A provider-specific numeric session is not an op-stream
      // terminal result. Transfer its cancellation fence to the
      // already-registered shell-session proof path instead.
      remoteExec?.settle();
      return await this.awaitModelFacingShellResult({
        state,
        initialOutput: output,
        startedAt,
        ...execWait,
        maxOutputTokens:
          typeof parsed.max_output_tokens === "number" ? parsed.max_output_tokens : 20_000,
      });
    }
    pendingStart?.settle();
    return output;
  }

  private wrapFunctionTool(
    tool: FunctionTool,
    cancellationSession?: CommandCancellationSession,
  ): FunctionTool {
    if (tool.name === "exec_command") {
      return {
        ...tool,
        invoke: (runContext, input, details) =>
          this.track(async () => {
            // Credential profile notes (variables skipped and why) end the
            // command's result; they never change what was run or recorded.
            let profileNotes: string[] | undefined;
            const output = await this.invokeExecCommand(
              tool,
              cancellationSession,
              runContext,
              input,
              details,
              (notes) => {
                profileNotes = notes;
              },
            );
            return withCredentialProfileNotes(output, profileNotes);
          }),
      };
    }

    if (tool.name === "write_stdin") {
      return {
        ...tool,
        invoke: (runContext, input, details) =>
          this.track(async () => {
            const startedAt = performance.now();
            const parsed = parsedObject(input);
            const sessionId =
              parsed &&
              typeof parsed.session_id === "number" &&
              Number.isSafeInteger(parsed.session_id)
                ? parsed.session_id
                : null;
            let secretStdin: Awaited<ReturnType<typeof prepareSecretStdin>> = null;
            if (typeof parsed?.chars === "string") {
              try {
                secretStdin = await prepareSecretStdin(parsed.chars, {
                  resolver: this.secretResolver,
                  use: {
                    surface: "stdin",
                    toolName: "write_stdin",
                    ...(details?.toolCall?.callId ? { sourceCallId: details.toolCall.callId } : {}),
                  },
                });
              } catch (error) {
                if (isSecretReferenceError(error)) return error.toModelOutput();
                throw error;
              }
              await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
              if (secretStdin) parsed.chars = secretStdin.text;
            }
            const cappedInput = parsed
              ? JSON.stringify({
                  ...parsed,
                  yield_time_ms: cappedYield(parsed.yield_time_ms, TURN_PROVIDER_YIELD_SLICE_MS),
                })
              : input;
            if (sessionId !== null) {
              // A command an earlier turn left running is session-owned. Bind
              // it before choosing a path so this turn never claims it as its
              // own shell and stops it at finalization.
              try {
                await cancellationSession?.attachSessionProcess?.(sessionId);
              } catch (error) {
                return renderDirectToolFault(error, sessionId);
              }
            }
            const directProcessSession =
              sessionId === null ? null : retainedProcessSession(cancellationSession, sessionId);
            const typedHandleLoss =
              sessionId !== null &&
              (hasTypedExecHandleLoss(cancellationSession, sessionId) ||
                this.shellSessions.get(sessionId)?.typedHandleLoss === true);
            let output: Awaited<ReturnType<FunctionToolInvoke>>;
            let initialObservationFailure: ProviderCommandObservationUnavailableError | undefined;
            if (sessionId !== null && directProcessSession?.writeStdinForProcessMutation) {
              // This bypasses the SDK-built tool, whose default errorFunction
              // renders any thrown execute() failure as the tool's string
              // result. Keep that contract here: a workspace-mutation admission
              // fence (lease rotation/epoch), an outcome-unknown settlement, or
              // a provider fault on the retained PTY must reach the model as a
              // tool error string, never escape as a ToolCallError that fails
              // the whole turn.
              try {
                output = await runWithSecretCarry(secretStdin?.carry ?? null, () =>
                  directProcessSession.writeStdinForProcessMutation!({
                    sessionId,
                    ...(typeof parsed?.chars === "string" ? { chars: parsed.chars } : {}),
                    yieldTimeMs: cappedYield(parsed?.yield_time_ms, TURN_PROVIDER_YIELD_SLICE_MS),
                    ...(typeof parsed?.max_output_tokens === "number"
                      ? { maxOutputTokens: parsed.max_output_tokens }
                      : {}),
                  }),
                );
              } catch (error) {
                if (!(error instanceof ProviderCommandObservationUnavailableError))
                  return renderDirectToolFault(error, sessionId);
                // The mutation already happened once; only its ensuing read
                // was unavailable. Continue with empty-input reads, never input.
                initialObservationFailure = error;
                output = "";
              }
            } else {
              output = await runWithSecretCarry(secretStdin?.carry ?? null, () =>
                tool.invoke(runContext, cappedInput, details),
              );
            }
            if (sessionId !== null && typeof output === "string") {
              if (!typedHandleLoss && isExecSessionLostBanner(output, sessionId)) {
                // Legacy adapters may report a missing handle as a banner.
                // Guarded adapters throw instead; their command output must
                // never be reinterpreted as process-loss proof.
                this.shellSessions.delete(sessionId);
              } else if (parseExecBannerSessionId(output) === sessionId) {
                if (
                  directProcessSession?.hasRetainedProcess?.(sessionId) !== true &&
                  !this.shellSessions.has(sessionId)
                ) {
                  this.shellSessions.set(sessionId, {
                    sessionId,
                    markerPath: null,
                    token: null,
                    interactive: true,
                    runContext,
                    execInvoke: this.rawExecInvoke ?? tool.invoke,
                    writeInvoke: tool.invoke,
                    processSession: directProcessSession,
                    typedHandleLoss,
                    identity: null,
                    identityValidated: false,
                    cancellation: null,
                  });
                }
              } else if (parseExecBannerExitCode(output) !== null) {
                this.shellSessions.delete(sessionId);
              }
            }
            // A read of an adopted command does not reacquire cancellation
            // ownership. Keep only a temporary eager-read context, outside the
            // turn's drain registry.
            const state =
              sessionId === null
                ? null
                : (this.shellSessions.get(sessionId) ??
                  (directProcessSession
                    ? {
                        sessionId,
                        markerPath: null,
                        token: null,
                        interactive: true,
                        runContext,
                        execInvoke: this.rawExecInvoke ?? tool.invoke,
                        writeInvoke: tool.invoke,
                        processSession: directProcessSession,
                        typedHandleLoss,
                        identity: null,
                        identityValidated: false,
                        cancellation: null,
                      }
                    : null));
            return state && typeof output === "string"
              ? await this.awaitModelFacingShellResult({
                  state,
                  initialOutput: output,
                  ...(initialObservationFailure ? { initialObservationFailure } : {}),
                  startedAt,
                  ...foregroundWait(parsed?.yield_time_ms),
                  maxOutputTokens:
                    typeof parsed?.max_output_tokens === "number"
                      ? parsed.max_output_tokens
                      : 20_000,
                })
              : output;
          }),
      };
    }

    if (tool.name === "apply_patch" || tool.name === "view_image") {
      const writeFiles = secretFilesWriter(cancellationSession);
      return {
        ...tool,
        invoke: (runContext, input, details) =>
          this.track(async () => {
            let resolvedInput: string | null;
            try {
              resolvedInput = await this.resolveSecretToolInput(
                tool.name,
                input,
                writeFiles,
                details?.toolCall?.callId,
              );
            } catch (error) {
              if (isSecretReferenceError(error)) return error.toModelOutput();
              throw error;
            }
            await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
            return await tool.invoke(runContext, resolvedInput ?? input, details);
          }),
      };
    }

    return {
      ...tool,
      invoke: (runContext, input, details) =>
        this.track(async () => await tool.invoke(runContext, input, details)),
    };
  }

  /**
   * Resolve references in a function `apply_patch` patch (content lines, not
   * paths) or a `view_image` path (`secretfile` only). The model's arguments
   * stay unchanged everywhere above this call. Returns null when unchanged.
   */
  private async resolveSecretToolInput(
    toolName: string,
    input: string,
    writeFiles: SecretFilesWriter | null,
    sourceCallId: string | undefined,
  ): Promise<string | null> {
    if (!this.secretResolver?.enabled || !input.includes("{{secret")) return null;
    const use = {
      surface: toolName === "view_image" ? ("view_image" as const) : ("file_write" as const),
      toolName,
      ...(sourceCallId ? { sourceCallId } : {}),
    };
    const parsed = parsedObject(input);
    if (toolName === "view_image") {
      if (!parsed || typeof parsed.path !== "string") return null;
      const path = await resolveSecretImagePath(parsed.path, {
        resolver: this.secretResolver,
        use,
        writeFiles,
      });
      return path === null ? null : JSON.stringify({ ...parsed, path });
    }
    if (parsed && typeof parsed.patch === "string") {
      const patch = await resolveSecretPatchText(parsed.patch, {
        resolver: this.secretResolver,
        use,
        headers: true,
        writeFiles,
      });
      return patch === null ? null : JSON.stringify({ ...parsed, patch });
    }
    if (!parsed && input.trimStart().startsWith("*** Begin Patch")) {
      return await resolveSecretPatchText(input, {
        resolver: this.secretResolver,
        use,
        headers: true,
        writeFiles,
      });
    }
    return null;
  }

  private async awaitModelFacingShellResult(input: {
    state: ActiveShellSession;
    initialOutput: string;
    initialObservationFailure?: ProviderCommandObservationUnavailableError;
    startedAt: number;
    waitMs: number;
    /**
     * After this much of the wait, return once output produced
     * during this call has gone quiet (see CUT_POLLING_OUTPUT_QUIET_MS).
     */
    quietReturnAfterMs?: number;
    maxOutputTokens: number;
  }): Promise<string> {
    const { state, startedAt, waitMs, quietReturnAfterMs, maxOutputTokens } = input;
    const canAdoptInBackground =
      state.processSession?.canAdoptRetainedProcessAsBackgroundCommand?.(state.sessionId) ?? true;
    if (!state.typedHandleLoss && isExecSessionLostBanner(input.initialOutput, state.sessionId)) {
      this.shellSessions.delete(state.sessionId);
      return input.initialOutput;
    }
    const initialExitCode = parseExecBannerExitCode(input.initialOutput);
    if (initialExitCode !== null) {
      this.shellSessions.delete(state.sessionId);
      return input.initialOutput;
    }
    if (
      !input.initialObservationFailure &&
      parseExecBannerSessionId(input.initialOutput) !== state.sessionId
    ) {
      return input.initialOutput;
    }

    let output = appendBoundedOutput("", execOutput(input.initialOutput), maxOutputTokens);
    let lastOutputAt: number | null = output ? performance.now() : null;
    let observationFailure: ProviderCommandObservationUnavailableError | null =
      input.initialObservationFailure ?? null;
    let steerSeenAt: number | null = null;
    for (;;) {
      if (observationFailure?.readRetryAllowed === false) break;
      // Check cancellation before any return-control exit, so a Pause/Steer
      // that lands between slices never lets the command be adopted below.
      if (this.cancelled) throw cancellationError(this.reason);
      if (performance.now() - startedAt >= waitMs) break;
      // A Steer is waiting: return control as if the window had ended. The
      // process keeps running as a session background command; a turn-scoped
      // one first gets a short grace to finish (TURN_SCOPED_STEER_GRACE_MS).
      if (this.foregroundWaitYield) {
        if (canAdoptInBackground) break;
        steerSeenAt ??= performance.now();
        if (performance.now() - steerSeenAt >= TURN_SCOPED_STEER_GRACE_MS) break;
      }
      if (quietReturnAfterMs !== undefined && lastOutputAt !== null) {
        const now = performance.now();
        const quietMs = now - lastOutputAt;
        if (quietMs >= CUT_POLLING_PROMPT_QUIET_MS && looksLikeInputPrompt(output)) break;
        if (now - startedAt >= quietReturnAfterMs && quietMs >= CUT_POLLING_OUTPUT_QUIET_MS) break;
      }
      if (
        !state.writeInvoke &&
        !state.processSession?.writeStdinForProcessRead &&
        !state.processSession?.writeStdinForProcessControl
      ) {
        throw new Error(
          "The retained command cannot be observed for its requested foreground wait",
        );
      }
      const remainingMs = waitMs - (performance.now() - startedAt);
      if (remainingMs <= 0) break;
      const yieldTimeMs = Math.min(TURN_PROVIDER_YIELD_SLICE_MS, Math.ceil(remainingMs));
      // A failed read is neither terminal proof nor permission to shorten the
      // requested wait and adopt early. Keep the exact turn-owned registration
      // for cancellation; never replay the already-started command.
      const read =
        state.processSession?.writeStdinForProcessRead ??
        state.processSession?.writeStdinForProcessControl;
      const readStartedAt = performance.now();
      let next: unknown;
      try {
        next = read
          ? await read.call(state.processSession, {
              sessionId: state.sessionId,
              chars: "",
              yieldTimeMs,
              maxOutputTokens,
              signal: this.observationCancellation.signal,
            })
          : await state.writeInvoke!(
              state.runContext,
              JSON.stringify({
                session_id: state.sessionId,
                chars: "",
                yield_time_ms: yieldTimeMs,
                max_output_tokens: maxOutputTokens,
              }),
              undefined,
            );
      } catch (error) {
        if (this.cancelled) throw cancellationError(this.reason);
        if (!(error instanceof ProviderCommandObservationUnavailableError)) throw error;
        // No terminal proof and no early adoption: spend only the original
        // foreground wait while preserving the exact turn-owned registration.
        observationFailure = error;
        if (!error.readRetryAllowed) break;
        await this.pause(
          Math.min(SHELL_POLL_MS, Math.max(0, waitMs - (performance.now() - startedAt))),
        );
        continue;
      }
      observationFailure = null;
      if (this.cancelled) throw cancellationError(this.reason);
      if (typeof next !== "string")
        throw new Error("Retained command read returned no provider status");
      if (!state.typedHandleLoss && isExecSessionLostBanner(next, state.sessionId)) {
        this.shellSessions.delete(state.sessionId);
        return next;
      }
      const nextOutput = execOutput(next);
      if (nextOutput) {
        output = appendBoundedOutput(output, nextOutput, maxOutputTokens);
        lastOutputAt = performance.now();
      }
      const exitCode = parseExecBannerExitCode(next);
      if (exitCode !== null) {
        this.shellSessions.delete(state.sessionId);
        return completedCommandBanner(exitCode, output);
      }
      if (parseExecBannerSessionId(next) !== state.sessionId) {
        throw new Error("Retained command read returned no matching provider status");
      }

      // A conforming provider blocks for the requested slice and returns as
      // soon as the command exits, so read again after one timer tick: a
      // longer pause is time in which an exit goes unseen. The tick still lets
      // a Pause or Steer that landed during the read run before the next
      // cancellation check. Pause for the full interval only when the read
      // came back well before its slice (an adapter that returns a running
      // receipt immediately, or a command that keeps printing), so a
      // non-blocking adapter still cannot hot-loop against the provider.
      const readBlocked = performance.now() - readStartedAt >= yieldTimeMs / 2;
      await this.pause(readBlocked ? 0 : Math.min(SHELL_POLL_MS, Math.max(0, remainingMs)));
    }
    if (this.cancelled) throw cancellationError(this.reason);
    if (canAdoptInBackground && state.processSession?.adoptRetainedProcessAsBackgroundCommand) {
      // Returning an unknown observation is still a return-control boundary,
      // just like a running receipt. Commit the same session ownership before
      // exposing its UUID; otherwise command_read cannot find it and the turn
      // finalizer waits forever for proof the observer cannot obtain. Adoption
      // retains the process holder/admission and does NOT prove physical exit.
      const processGroupMarker = adoptableProcessGroupMarker(state.markerPath);
      await state.processSession.adoptRetainedProcessAsBackgroundCommand(
        state.sessionId,
        state.command,
        processGroupMarker,
      );
      this.shellSessions.delete(state.sessionId);
    }
    if (observationFailure) {
      const commandId = state.processSession?.retainedProcessIdentity?.(state.sessionId)?.id;
      return `${renderDirectToolFault(observationFailure, state.sessionId)}${commandId ? `\nCommand ID: ${commandId}` : ""}\nOutput:\n${output}`;
    }
    if (!canAdoptInBackground) {
      // A handle held only in this worker's memory (no in-sandbox supervisor)
      // cannot be controlled after the turn. Keep the shell registered with
      // the turn fence: finalization must stop and settle it. Returning
      // control is not durable background-command adoption.
      return `${runningCommandBanner(state.sessionId, output)}\nThis process is turn-scoped; it will stop when this turn ends or is interrupted.\n`;
    }
    return runningCommandBanner(
      state.sessionId,
      output,
      state.processSession?.retainedProcessIdentity?.(state.sessionId)?.id,
    );
  }

  private wrapApplyPatchTool(
    tool: ApplyPatchTool,
    cancellationSession?: CommandCancellationSession,
  ): ApplyPatchTool {
    const editor = tool.editor;
    const writeFiles = secretFilesWriter(cancellationSession);
    // Hosted apply_patch: resolve references in each operation's diff (content
    // only; the path is never resolved). The model's call keeps references.
    const resolveDiff = async (operation: unknown): Promise<unknown> => {
      const diff = (operation as { diff?: unknown } | null)?.diff;
      if (typeof diff !== "string") return operation;
      const resolved = await resolveSecretPatchText(diff, {
        resolver: this.secretResolver,
        use: { surface: "file_write", toolName: "apply_patch" },
        headers: false,
        writeFiles,
      });
      await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
      return resolved === null ? operation : { ...(operation as object), diff: resolved };
    };
    // The SDK gives the editor only `{ runContext }`; the run's tool-end hook
    // takes this scope for the apply_patch call.
    const timed = <T>(context: unknown, operation: () => Promise<T>): Promise<T> =>
      runApplyPatchWithSandboxTiming(
        (context as { runContext?: unknown } | null | undefined)?.runContext,
        operation,
      );
    const wrappedEditor: ApplyPatchEditor = {
      createFile: (operation, context) =>
        timed(context, () =>
          this.track(async () => await editor.createFile(await resolveDiff(operation), context)),
        ),
      updateFile: (operation, context) =>
        timed(context, () =>
          this.track(async () => await editor.updateFile(await resolveDiff(operation), context)),
        ),
      deleteFile: (operation, context) =>
        timed(context, () => this.track(async () => await editor.deleteFile(operation, context))),
    };
    return { ...tool, editor: wrappedEditor };
  }

  private wrapComputerTool(tool: ComputerTool): ComputerTool {
    const computer = tool.computer;
    if (typeof computer === "function") {
      const createComputer = computer as (...args: unknown[]) => object | Promise<object>;
      return {
        ...tool,
        computer: async (...args: unknown[]) =>
          wrapComputer(await this.track(async () => await createComputer(...args)), (operation) =>
            this.track(operation),
          ),
      };
    }
    if (computer && typeof computer === "object" && "create" in computer) {
      const provider = computer as Record<string, unknown>;
      if (typeof provider.create !== "function") return tool;
      const createComputer = provider.create as (...args: unknown[]) => object | Promise<object>;
      return {
        ...tool,
        computer: {
          ...provider,
          create: async (...args: unknown[]) =>
            wrapComputer(await this.track(async () => await createComputer(...args)), (operation) =>
              this.track(operation),
            ),
        },
      };
    }
    if (!computer || typeof computer !== "object") return tool;
    return {
      ...tool,
      computer: wrapComputer(computer, (operation) => this.track(operation)),
    };
  }
}

export function createTurnToolCancellationController(
  signal?: AbortSignal,
  options: TurnToolCancellationControllerOptions = {},
): TurnToolCancellationController {
  return new TurnToolCancellationControllerImpl(signal, options);
}

/** Wrap a capability instance without depending on SDK-private subclasses. */
export function wrapCapabilityToolsForTurnCancellation(
  capability: { tools(): unknown[]; _session?: CommandCancellationSession },
  controller: TurnToolCancellationController,
): void {
  const originalTools = capability.tools;
  capability.tools = function () {
    return controller.wrapTools(originalTools.call(this), this._session);
  };
}
