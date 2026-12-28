import { formatExecResponse } from "@openai/agents-core/sandbox/internal";
import { ErrorCode, type ExecRequest } from "@opengeni/agent-proto";
import { CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { mergeGitConfigEnvironment } from "../../git-config-environment";
import {
  type RemoteOperationControl,
  type RemoteOperationObservation,
  nextDurableOpId,
  notifyDurableOpOwnershipTransferFailed,
  notifyDurableOpOwnershipTransferStarted,
  notifyDurableOpOwnershipTransferred,
  notifyRemoteOperationNotDispatched,
  notifyRemoteOperationTransportSelected,
} from "../../op-correlation";
import {
  BoundedOutput,
  boundedOutputUnits,
  truncateBoundedOutput,
  truncateOutput,
} from "../../output-truncation";
import {
  carryHasReferences,
  profileEnvironmentOf,
  secretExecCarryFor,
  secretExecEnvironment,
  secretScopeDirectory,
  spliceCarry,
} from "../../secret-delivery";
import {
  AGENT_UNRESPONSIVE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_MACHINE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY,
  START_CONFIRMED_DETAIL_KEY,
  SelfhostedControlError,
  agentErrorToControlError,
  commandOutcomeUnknownAfterReplacementAgentError,
  timeoutAgentError,
} from "../control-rpc";
import { GH_WITHOUT_PROXY_ENVIRONMENT, takeGitHubGatewayRequest } from "../github-gateway";
import { type OpStreamExecClient } from "../op-stream";
import {
  OpTombstonedError,
  isReleasedOpError,
  runnerFailureToControlError,
} from "../op-stream/errors";
import { OpStreamUnavailableError } from "../op-transport";
import type { SelfhostedSession } from "../session";
import { resolveConnectedMachinePath } from "../workspace-path";
import {
  SELFHOSTED_BACKGROUND_DEFAULT_YIELD_MS,
  SELFHOSTED_BACKGROUND_MAX_YIELD_MS,
  SELFHOSTED_EXEC_REPLY_GRACE_MS,
  SELFHOSTED_MAX_EXEC_TIMEOUT_MS,
  SELFHOSTED_PLACEMENT_PRIVATE_MAX_BYTES,
  WINDOWS_EXEC_COMMAND_SHELL,
  decoder,
} from "./constants";
import {
  SELFHOSTED_EXEC_READMISSIONS_MAX,
  beforeExecDeadline,
  commandCancelledBeforeStart,
  execRequiresOpStream,
  execResultToChannelA,
  explicitShellArgv,
  internalJobCustodyUnavailable,
  isZeroFrameTerminalOperation,
  machineStoppedAnswering,
  neverSentBeforeDispatch,
  startReachedNoReplacedAgent,
  untilStopped,
  withDetail,
} from "./exec-rules";
import { SelfhostedFiles } from "./files";
import {
  boundedOutputText,
  joinBoundedExecCommandOutput,
  joinExecCommandOutput,
  selfhostedPlacementPrivatePath,
  withBoundedOutputText,
} from "./paths";
import type {
  RetainedOpStreamOutput,
  SelfhostedExecArgs,
  SelfhostedExecCustody,
  SelfhostedExecResult,
  SelfhostedSessionDeps,
} from "./types";

/** Runs commands on the machine and keeps the ones that outlive their call. @internal */
export class SelfhostedCommands extends SelfhostedFiles {
  /** Attach only to operations adopted by this exact live session. Output and
   * terminal settlement are durable control work, never model observation. */
  async refreshOwnedCommand(commandId: string): Promise<boolean> {
    const read = this.ownedCommandReaders.get(commandId);
    if (!read) return false;
    let pending = this.commandRefreshes.get(commandId);
    if (!pending) {
      pending = read();
      this.commandRefreshes.set(commandId, pending);
    }
    try {
      await pending;
    } finally {
      if (this.commandRefreshes.get(commandId) === pending) this.commandRefreshes.delete(commandId);
    }
    return true;
  }

  /** The effective clamped exec process deadline (ms). 0 means no process
   *  deadline; positive configured values are clamped to the wire-safe range.
   *  Public so adapters that project a
   *  structured command receipt can report the exact deadline the agent enforces
   *  instead of repeating (and potentially drifting from) this normalization. */
  get effectiveExecDeadlineMs(): number {
    // Production always threads the setting explicitly (default 0). Preserve the
    // short control timeout only for structural/test callers that omit the newer
    // exec field entirely, so those callers remain safely bounded.
    const configured = Math.trunc(this.execTimeoutMs ?? this.timeoutMs);
    if (configured <= 0) return 0;
    return Math.min(configured, SELFHOSTED_MAX_EXEC_TIMEOUT_MS);
  }

  private async prepareSecretExec(
    args: SelfhostedExecArgs,
    requestedShell: string | undefined,
  ): Promise<{
    command: string;
    /** Set when references were spliced: the command must run through this shell. */
    shell: string | null;
    env: Record<string, string>;
    /** Credential profile variables, below every other variable Opengeni sets. */
    profileEnv: Record<string, string>;
  } | null> {
    const carry = secretExecCarryFor(args.cmd);
    if (!carry) return null;
    const profileEnv = profileEnvironmentOf(carry);
    // Profile variables only: the command and its shell stay exactly as given.
    if (!carryHasReferences(carry)) return { command: args.cmd, shell: null, env: {}, profileEnv };
    const dialect = carry.spliced ? "posix" : this.describeShellDialect(requestedShell);
    const spliced = spliceCarry(carry, dialect);
    const command = carry.spliced ? args.cmd : args.cmd.split(carry.command).join(spliced.text);
    const env = await secretExecEnvironment(carry, spliced, async (file) => {
      // Best-effort cleanup covers the scope from before its first write, so
      // a write that fails part-way is removed too.
      this.secretScopes.add(carry.scope);
      await this.writePlacementPrivate({ ...file, createParents: true });
    });
    const shell = requestedShell || (dialect === "powershell" ? "powershell" : "/bin/sh");
    return { command, shell, env, profileEnv };
  }

  /**
   * Remove this attempt's secret files from the machine (attempt end). Uses the
   * recursive filesystem control op, not a shell, so it works on any host OS
   * and runs even when the consuming command never started.
   */
  async clearSecretFilesForAttempt(scope?: string): Promise<void> {
    const scopes = scope === undefined ? [...this.secretScopes] : [scope];
    for (const entry of scopes) {
      const path = selfhostedPlacementPrivatePath(secretScopeDirectory(entry));
      try {
        const result = await this.call({
          $case: "fsRemove",
          fsRemove: { path, recursive: true, runAs: "" },
        });
        if (result.$case !== "fsRemove") {
          throw new Error(`selfhosted clearSecretFiles: unexpected result ${result.$case}`);
        }
      } catch (error) {
        if (!(error instanceof SelfhostedControlError && error.osNotFound)) throw error;
      }
      this.secretScopes.delete(entry);
    }
  }

  /** Channel-A `exec`: run a command on the machine and return its output. */
  async exec(args: SelfhostedExecArgs): Promise<SelfhostedExecResult> {
    return await this.execInternal(args, "terminal");
  }

  /** Structured counterpart of execCommand: a bounded observation may yield
   * only after the existing session ledger accepts custody. Never a process
   * deadline. Callers without adoption hooks remain terminal.
   * With `keepOutputUnits` (`boundedOutputUnits`) the result carries a
   * `boundedOutput` instead of all the text, so a caller that shows only a
   * shortened output never holds the whole of a very long one. */
  async execWithYield(
    args: SelfhostedExecArgs,
    keepOutputUnits?: number,
  ): Promise<SelfhostedExecResult> {
    return await this.execInternal(args, "session", new Uint8Array(0), keepOutputUnits);
  }

  /**
   * Start an internal job the platform runs for itself, such as a workspace
   * file transfer, that outlives the request starting it. Like
   * {@link execWithYield}, it returns once `yieldTimeMs` passes while the job
   * keeps running (exitCode null), or its result if it finished sooner; but
   * custody passes to `retainInternalJob`, never to the session's visible
   * command ledger, and its output is not recorded. The reconciler settles the
   * job's exit or loss like any connected command, silently. Never a blocking
   * exec: without that custody this refuses before anything runs.
   */
  async execRetainedJob(args: SelfhostedExecArgs): Promise<SelfhostedExecResult> {
    if (!this.retainInternalJob) throw internalJobCustodyUnavailable();
    return await this.execInternal(args, "internal");
  }

  /** Internal controller transport: stream private request bytes over the
   * existing command channel, never through argv, environment or host files. */
  async execWithInput(
    args: SelfhostedExecArgs & { stdin: Uint8Array },
  ): Promise<SelfhostedExecResult> {
    if (args.stdin.byteLength > SELFHOSTED_PLACEMENT_PRIVATE_MAX_BYTES) {
      throw new RangeError("controller command input is too large");
    }
    return await this.execInternal(args, "terminal", args.stdin.slice());
  }

  private async execInternal(
    args: SelfhostedExecArgs,
    custody: SelfhostedExecCustody,
    stdin: Uint8Array = new Uint8Array(0),
    keepOutputUnits?: number,
  ): Promise<SelfhostedExecResult> {
    // Mint once before local preflight so a proven refusal can settle exactly
    // this command's turn registration, including SDK-rendered error paths.
    const opId = nextDurableOpId() ?? `anon_${crypto.randomUUID()}`;
    const stopping = new AbortController();
    this.commandsStopping.set(opId, stopping);
    try {
      return await this.execAdmitted(args, custody, stdin, opId, stopping.signal, keepOutputUnits);
    } finally {
      if (this.commandsStopping.get(opId) === stopping) this.commandsStopping.delete(opId);
    }
  }

  private async execAdmitted(
    args: SelfhostedExecArgs,
    custody: SelfhostedExecCustody,
    stdin: Uint8Array,
    opId: string,
    stopped: AbortSignal,
    keepOutputUnits: number | undefined,
  ): Promise<SelfhostedExecResult> {
    let admission: Awaited<ReturnType<SelfhostedSession["admitCommand"]>>;
    let execReq: ExecRequest;
    let opStreamClient: OpStreamExecClient | undefined;
    // 0 deliberately means no process deadline. That contract is safe only over
    // op-stream: its liveness probes, replay, and cancellation do not depend on a
    // request/reply timer or a monolithic response.
    const totalTimeoutMs = this.effectiveExecDeadlineMs;
    // One absolute deadline covers admission, preparation, dispatch and every
    // re-admission; the runner is sent only the time left.
    const deadlineAt = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : 0;
    const execStartedAt = Date.now();
    // Why an earlier attempt did not run, if one did not.
    let notRun: unknown;
    const expired = () => notRun ?? agentErrorToControlError(timeoutAgentError());
    // A start that provably reached no agent before its connection was
    // replaced is admitted again, to the new connection, within the same deadline. The
    // earlier attempt keeps its own destination; nothing is rebound.
    for (let readmissions = 0; ; readmissions += 1) {
      let executionTimeoutMs = 0;
      let ghWithoutProxy = false;
      try {
        // Stopped before this (re-)admission: never started.
        if (stopped.aborted) throw commandCancelledBeforeStart();
        // Admission is the only mutable-policy read. Everything below retains
        // its exact connection/capability/policy snapshot through completion.
        admission = await beforeExecDeadline(
          untilStopped(this.admitCommand(), stopped),
          deadlineAt,
          expired,
        );
        const requestedShell = args.shell?.trim();
        // Secret references (design §10.3, connected machines): splice in the
        // machine's dialect and deliver the values natively in ExecRequest.env.
        // With no explicit shell the command is forced through a known one
        // (`/bin/sh -c` on POSIX, `powershell -NoProfile -NonInteractive
        // -Command` on Windows) so the splice matches the parser. `args.cmd`
        // (references) remains the command recorded for background adoption.
        const secret = await beforeExecDeadline(
          this.prepareSecretExec(args, requestedShell),
          deadlineAt,
          expired,
        );
        if (deadlineAt > 0) {
          executionTimeoutMs = deadlineAt - Date.now();
          if (executionTimeoutMs <= 0) throw expired();
        }
        const commandText = secret?.command ?? args.cmd;
        const spliced = secret?.shell != null;
        const shell = secret?.shell ?? requestedShell;
        // Attempt-local values (the Codemode bearer, the person's Git broker
        // credentials) may be prepared on demand. They only enrich the
        // command: a provider failure runs it without them. Waiting for them
        // counts against the command's deadline and ends if it is stopped.
        const transientEnv = this.transientExecEnvironment
          ? await beforeExecDeadline(
              untilStopped(
                Promise.resolve()
                  .then(() => this.transientExecEnvironment!())
                  .catch((): Readonly<Record<string, string>> => ({})),
                stopped,
              ),
              deadlineAt,
              expired,
            )
          : {};
        if (deadlineAt > 0) {
          executionTimeoutMs = deadlineAt - Date.now();
          if (executionTimeoutMs <= 0) throw expired();
        }
        // The person's gh proxy request rides the transient environment; it is
        // always taken out, and sent only to a runner that advertises it.
        const gateway = takeGitHubGatewayRequest(transientEnv);
        // This session told the agent gh acts as the person (or requires it);
        // a runner without the proxy must not let gh use the machine's login.
        ghWithoutProxy =
          gateway.proxy !== undefined &&
          (this.githubGatewayProxySupported || this.githubGatewayRequired) &&
          !admission.githubGatewayProxySupported;
        execReq = {
          // An explicit shell is encoded as direct argv so every agent version honors
          // it. With no explicit shell, preserve the existing machine-owned default
          // shell behavior byte-for-byte.
          command: shell
            ? explicitShellArgv(shell, commandText, spliced ? false : args.login === true)
            : [commandText],
          shell: !shell,
          // Relative paths resolve from the exact host root, while absolute paths
          // retain their literal machine meaning. In particular, "/workspace" is
          // sent as the real absolute path "/workspace".
          cwd: resolveConnectedMachinePath(this.workspaceRoot, args.workdir),
          // The machine owns its ambient shell environment and ordinary credentials.
          // Only attempt-local values explicitly supplied by the worker cross here;
          // snapshot now so a later renewal cannot mutate an in-flight request.
          // Credential profile variables come first, so Opengeni's own values
          // win over them and the command's own assignments win over both;
          // Git config entries from both layers are kept (see
          // mergeGitConfigEnvironment).
          env: {
            ...mergeGitConfigEnvironment(secret?.profileEnv ?? {}, gateway.environment),
            ...(secret?.env ?? {}),
            ...(ghWithoutProxy ? GH_WITHOUT_PROXY_ENVIRONMENT : {}),
          },
          stdin,
          timeoutMs: executionTimeoutMs,
          // Only a runner that advertises run-as receives a user; older runners
          // keep running the command as their own account unless this session
          // requires run-as. Decided on the exact admission this command uses.
          runAs: this.execRunAs(args.runAs ?? "", admission.runAsSupported),
          githubGateway: admission.githubGatewayProxySupported ? gateway.proxy : undefined,
        };
        opStreamClient = this.opStreamClientFor(admission);
        if (!opStreamClient) throw execRequiresOpStream();
        // Stopped while it was still being admitted: never started.
        if (stopped.aborted) throw commandCancelledBeforeStart();
      } catch (error) {
        // This region has issued no command RPC and registered no live consumer.
        // This local fact, not the error's code/shape, proves non-dispatch,
        // and the error carries it on, so a caller may run the command again.
        notifyRemoteOperationNotDispatched(opId);
        // An earlier attempt was left unreported to be admitted again.
        if (startReachedNoReplacedAgent(notRun)) this.emitExecFailure(notRun, execStartedAt);
        throw neverSentBeforeDispatch(error);
      }
      try {
        const result = await this.execViaOpStream(
          opStreamClient,
          admission,
          execReq,
          executionTimeoutMs,
          custody !== "terminal"
            ? Math.min(
                SELFHOSTED_BACKGROUND_MAX_YIELD_MS,
                Math.max(1, Math.trunc(args.yieldTimeMs ?? SELFHOSTED_BACKGROUND_DEFAULT_YIELD_MS)),
              )
            : 0,
          args.cmd,
          opId,
          readmissions,
          custody,
          keepOutputUnits === undefined
            ? undefined
            : { units: keepOutputUnits, maxOutputTokens: args.maxOutputTokens },
        );
        return ghWithoutProxy ? { ...result, ghWithoutProxy: true } : result;
      } catch (error) {
        if (error instanceof OpStreamUnavailableError) {
          throw execRequiresOpStream(error);
        }
        if (startReachedNoReplacedAgent(error)) {
          if (
            readmissions < SELFHOSTED_EXEC_READMISSIONS_MAX &&
            (deadlineAt === 0 || Date.now() < deadlineAt)
          ) {
            notRun = error;
            continue;
          }
          // Not re-admitted after all: report the failed operation that
          // `execViaOpStream` left to this decision.
          if (readmissions < SELFHOSTED_EXEC_READMISSIONS_MAX) {
            this.emitExecFailure(error, execStartedAt);
          }
        }
        // No OpStart reached any agent (a replaced connection, or a deadline
        // spent before the start was sent): there is nothing to stop or await.
        if (error instanceof SelfhostedControlError && error.neverSent) {
          notifyRemoteOperationNotDispatched(opId);
        }
        throw error;
      }
    }
  }

  /**
   * The op-stream exec path: the SAME `ExecRequest`, streamed (see
   * op-stream.ts). The durable op id comes from the tool-call correlation
   * context (`{callId}:{ordinal}` — B1) when this exec runs inside an SDK tool
   * invocation; a non-tool caller falls back to a random unique id (never
   * collides, merely not stable across a turn re-dispatch). Emits the standard
   * per-op observation, with `replyBytes` filled from the reassembled stream
   * (the field the framed transport was designed to own).
   */
  private async execViaOpStream(
    client: OpStreamExecClient,
    admission: Awaited<ReturnType<SelfhostedSession["admitCommand"]>>,
    execReq: ExecRequest,
    executionTimeoutMs: number,
    backgroundYieldMs: number,
    command: string,
    opId: string,
    /** Earlier attempts whose start reached no agent before its connection
     * was replaced. While another is allowed, such a failure is admitted
     * again, not reported as a failed operation; a success after them is
     * reported as recovered. */
    readmissions: number,
    /** Who takes custody once it yields or its machine stops answering: the
     * session's visible command ledger, or (`internal`) retainInternalJob. */
    custody: SelfhostedExecCustody,
    /** The caller shows only `maxOutputTokens` of the output: hold no more
     * than it takes to do that. */
    shown?: { units: number; maxOutputTokens: number | undefined },
  ): Promise<SelfhostedExecResult> {
    const startedAt = Date.now();
    const readmitsReplacedStart = readmissions < SELFHOSTED_EXEC_READMISSIONS_MAX;
    let adoptedCommandId: string | null = null;
    let ownershipTransferPending = false;
    let terminalProof = false;
    let foregroundFinished = false;
    let abandonment: Promise<void> | null = null;
    // The start reached no agent before its connection was replaced: it
    // never ran.
    let notDispatched = false;
    const retainedOutput: RetainedOpStreamOutput = {
      stdout: new BoundedOutput(shown?.units ?? Number.POSITIVE_INFINITY),
      stderr: new BoundedOutput(shown?.units ?? Number.POSITIVE_INFINITY),
      maxOutputTokens: shown?.maxOutputTokens,
      applied: { stdout: 0n, stderr: 0n },
    };
    this.inFlightOpStreamClients.set(opId, client);
    this.inFlightOpStreamOutput.set(opId, retainedOutput);
    const internalJob = custody === "internal";
    const retainInternalJob = this.retainInternalJob;
    // An internal job is recorded only as internal, never as a visible command.
    const recordAbandoned: SelfhostedSessionDeps["abandonCommand"] = internalJob
      ? retainInternalJob
        ? async (abandoned) =>
            await retainInternalJob({
              ...abandoned,
              purpose: "workspace_transfer",
              abandoned: true,
            })
        : undefined
      : this.abandonCommand;
    const yieldBackground =
      backgroundYieldMs > 0 &&
      (internalJob ? retainInternalJob !== undefined : this.adoptBackgroundCommand !== undefined);
    const earlyYield = new AbortController();
    const abandon = async (): Promise<void> => {
      if (adoptedCommandId) return;
      if (!recordAbandoned) throw new Error("No durable command custody is available");
      abandonment ??= (async () => {
        notifyDurableOpOwnershipTransferStarted(opId);
        try {
          const abandoned = await recordAbandoned({
            controlWorkspaceId: admission.controlWorkspaceId,
            enrollmentId: this.agentId,
            connectionInstanceId: admission.connectionInstanceId,
            opId,
            command,
          });
          adoptedCommandId = abandoned.commandId;
          notifyDurableOpOwnershipTransferred(opId);
          if (this.inFlightOpStreamClients.get(opId) === client) {
            this.inFlightOpStreamClients.delete(opId);
            this.inFlightOpStreamOutput.delete(opId);
          }
        } catch (error) {
          notifyDurableOpOwnershipTransferFailed(opId);
          throw error;
        }
      })();
      try {
        await abandonment;
      } finally {
        abandonment = null;
      }
    };
    const remoteControl: RemoteOperationControl = {
      abandonExecCommand: async (requestedOpId, options) => {
        if (
          requestedOpId !== opId ||
          (!foregroundFinished && options?.consumerEnding !== true) ||
          terminalProof ||
          notDispatched ||
          // A background yield is adopting this operation right now; its own
          // commit releases the caller's fence.
          ownershipTransferPending
        )
          return false;
        if (!recordAbandoned) return false;
        // The command's original consumer has ended, or is ending with its
        // worker. Reuse its exact launch identity even if the machine never
        // answers again or an earlier adoption failed. No OpStart, route
        // lookup, or output ACK is needed. A foreground wait still pending
        // keeps running; if it completes, it settles the adopted command.
        await abandon();
        return true;
      },
      yieldExecCommand: (requestedOpId) => {
        if (requestedOpId !== opId || !yieldBackground) return false;
        earlyYield.abort();
        return true;
      },
      cancelExecCommand: async (requestedOpId) => {
        if (requestedOpId !== opId) return false;
        // Never admitted again after this, should this start prove never sent.
        this.commandsStopping.get(opId)?.abort();
        await client.cancel(opId);
        return true;
      },
      observeExecCommand: async (requestedOpId) => {
        if (requestedOpId !== opId) {
          throw new Error("Remote operation observer received a different operation id");
        }
        return await this.observeExecCommandWithClient(opId, client, retainedOutput);
      },
    };
    notifyRemoteOperationTransportSelected(remoteControl);
    try {
      const wallMs =
        executionTimeoutMs > 0 ? executionTimeoutMs + SELFHOSTED_EXEC_REPLY_GRACE_MS : 0;
      const result = yieldBackground
        ? await client.execWithYield(
            opId,
            execReq,
            executionTimeoutMs,
            wallMs,
            {
              yieldMs: backgroundYieldMs,
              yieldSignal: earlyYield.signal,
              captureOutput: async (frames) => {
                // An internal job's output is nobody's to read.
                if (adoptedCommandId && !internalJob)
                  await this.captureBackgroundCommandOutput?.(adoptedCommandId, frames);
              },
              onYield: async () => {
                // The ending attempt already handed this operation to the
                // command ledger (abandonExecCommand): one record per operation.
                if (abandonment) await abandonment.catch(() => undefined);
                if (adoptedCommandId) return;
                ownershipTransferPending = true;
                notifyDurableOpOwnershipTransferStarted(opId);
                if (internalJob) {
                  // Internal custody: the reconciler settles it silently, and
                  // no model reads it, so it gets no output reader.
                  const retained = await retainInternalJob!({
                    controlWorkspaceId: admission.controlWorkspaceId,
                    enrollmentId: this.agentId,
                    connectionInstanceId: admission.connectionInstanceId,
                    opId,
                    command,
                    purpose: "workspace_transfer",
                  });
                  adoptedCommandId = retained.commandId;
                  ownershipTransferPending = false;
                  notifyDurableOpOwnershipTransferred(opId);
                  return;
                }
                const adopted = await this.adoptBackgroundCommand!({
                  controlWorkspaceId: admission.controlWorkspaceId,
                  enrollmentId: this.agentId,
                  connectionInstanceId: admission.connectionInstanceId,
                  opId,
                  command,
                });
                adoptedCommandId = adopted.commandId;
                this.ownedCommandReaders.set(adopted.commandId, async () => {
                  let replay: Awaited<ReturnType<OpStreamExecClient["readExisting"]>>;
                  try {
                    replay = await client.readExisting(opId, 250, async (frames) => {
                      await this.captureBackgroundCommandOutput?.(adopted.commandId, frames);
                    });
                  } catch (error) {
                    // Its collection already stored and released the result:
                    // the command record answers the read, not the runner.
                    if (!isReleasedOpError(error)) throw error;
                    this.ownedCommandReaders.delete(adopted.commandId);
                    return;
                  }
                  const terminal = replay.status === "completed" ? replay : replay.terminal;
                  const outputReceipt =
                    replay.outputReceipt ??
                    (replay.status === "running" ? replay.terminal?.outputReceipt : undefined);
                  if (terminal) {
                    await this.settleBackgroundCommand?.({
                      commandId: adopted.commandId,
                      controlWorkspaceId: admission.controlWorkspaceId,
                      enrollmentId: this.agentId,
                      connectionInstanceId: admission.connectionInstanceId,
                      opId,
                      outcome: "exited",
                      ...(this.captureBackgroundCommandOutput && outputReceipt
                        ? { outputReceipt }
                        : {}),
                      exitCode: terminal.outcome.response.exitCode,
                      backgroundChildrenStopped:
                        terminal.outcome.response.backgroundChildrenStopped,
                      reason: terminal.outcome.failure
                        ? `op_failure_${terminal.outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128)}`
                        : "op_exit",
                      ...(terminal.outcome.failure
                        ? {
                            failure: {
                              code: terminal.outcome.failure.failureCode
                                .replace(/[^A-Za-z0-9_-]/g, "_")
                                .slice(0, 128),
                              detail: terminal.outcome.failure.failureDetail,
                              retryable: false as const,
                            },
                          }
                        : {}),
                    });
                    this.ownedCommandReaders.delete(adopted.commandId);
                    if (terminal.outcome.failure)
                      throw runnerFailureToControlError(terminal.outcome.failure);
                  }
                });
                ownershipTransferPending = false;
                notifyDurableOpOwnershipTransferred(opId);
              },
            },
            shown?.units,
          )
        : {
            status: "completed" as const,
            outcome: await client.exec(opId, execReq, executionTimeoutMs, wallMs, shown?.units),
          };
      if (result.status === "running") {
        terminalProof = result.terminal !== undefined;
        if (result.terminal && adoptedCommandId) {
          await Promise.resolve(
            this.settleBackgroundCommand?.({
              commandId: adoptedCommandId,
              controlWorkspaceId: admission.controlWorkspaceId,
              enrollmentId: this.agentId,
              connectionInstanceId: admission.connectionInstanceId,
              opId,
              outcome: "exited",
              ...(this.captureBackgroundCommandOutput && result.terminal.outputReceipt
                ? { outputReceipt: result.terminal.outputReceipt }
                : {}),
              exitCode: result.terminal.outcome.response.exitCode,
              backgroundChildrenStopped: result.terminal.outcome.response.backgroundChildrenStopped,
              reason: result.terminal.outcome.failure
                ? `op_failure_${result.terminal.outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128)}`
                : "op_exit",
              ...(result.terminal.outcome.failure
                ? {
                    failure: {
                      code: result.terminal.outcome.failure.failureCode
                        .replace(/[^A-Za-z0-9_-]/g, "_")
                        .slice(0, 128),
                      detail: result.terminal.outcome.failure.failureDetail,
                      retryable: false as const,
                    },
                  }
                : {}),
            }),
          ).catch(() => undefined);
        }
        const retries = result.heals + result.startRetries + readmissions;
        this.emitOp({
          op: "exec",
          outcome: "ok",
          healed: retries > 0,
          retries,
          durationMs: Date.now() - startedAt,
          machineId: this.agentId,
          replyBytes: result.replyBytes,
          ...(retries > 0
            ? { faultClass: result.heals + readmissions > 0 ? "reconnecting" : "draining" }
            : {}),
        });
        const stdout = decoder.decode(result.stdout);
        const stderr = decoder.decode(result.stderr);
        return {
          output: stdout,
          stdout,
          stderr,
          exitCode: null,
          timedOut: false,
          backgroundCommandId: adoptedCommandId!,
          backgroundOpId: result.opId,
          ...(result.boundedOutput ? { boundedOutput: result.boundedOutput } : {}),
        };
      }
      terminalProof = true;
      const outcome = result.outcome;
      if (adoptedCommandId) {
        await Promise.resolve(
          this.settleBackgroundCommand?.({
            commandId: adoptedCommandId,
            controlWorkspaceId: admission.controlWorkspaceId,
            enrollmentId: this.agentId,
            connectionInstanceId: admission.connectionInstanceId,
            opId,
            outcome: "exited",
            exitCode: outcome.response.exitCode,
            backgroundChildrenStopped: outcome.response.backgroundChildrenStopped,
            reason: outcome.failure
              ? `op_failure_${outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128)}`
              : "op_exit",
            ...(outcome.failure
              ? {
                  failure: {
                    code: outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128),
                    detail: outcome.failure.failureDetail,
                    retryable: false as const,
                  },
                }
              : {}),
          }),
        ).catch(() => undefined);
      }
      const retries = outcome.heals + outcome.startRetries + readmissions;
      this.emitOp({
        op: "exec",
        outcome: "ok",
        healed: retries > 0,
        retries,
        durationMs: Date.now() - startedAt,
        machineId: this.agentId,
        replyBytes: outcome.replyBytes,
        // A healed op's class: attach heals and re-admissions after a replaced
        // agent are link blips (reconnecting); start retries without them were
        // admission backpressure (draining).
        ...(retries > 0
          ? { faultClass: outcome.heals + readmissions > 0 ? "reconnecting" : "draining" }
          : {}),
      });
      const nativeResult = execResultToChannelA(
        outcome.response,
        executionTimeoutMs,
        outcome.boundedOutput,
      );
      retainedOutput.completed = {
        status: "completed",
        result: withBoundedOutputText(nativeResult, shown?.maxOutputTokens),
      };
      return nativeResult;
    } catch (error) {
      if (
        !terminalProof &&
        !adoptedCommandId &&
        !ownershipTransferPending &&
        !(error instanceof OpStreamUnavailableError && error.unavailableKind === "transport") &&
        !(
          error instanceof SelfhostedControlError &&
          (error.neverSent || error.agentOffline || error.reason === "agent_reconnecting")
        )
      ) {
        // A refused spawn can leave a terminal registry record without any
        // output pump or exit frame. An RPC error alone proves nothing; ask the
        // exact launch runner before releasing the turn's physical writer. A
        // start or attach that already met the runner's cancel-before-start
        // tombstone carries that same proof, so it needs no second query.
        try {
          if (
            error instanceof OpTombstonedError ||
            isZeroFrameTerminalOperation(await client.query(opId), opId)
          ) {
            terminalProof = true;
            notifyRemoteOperationNotDispatched(opId);
          }
        } catch {
          // Preserve both custody and the original failure when proof is lost.
        }
      }
      if (ownershipTransferPending && !adoptedCommandId) {
        // The live consumer's failed-adoption cleanup has also rejected. Its
        // exact client remains retained below, so turn cleanup must rejoin it.
        ownershipTransferPending = false;
        notifyDurableOpOwnershipTransferFailed(opId);
      }
      if (error instanceof OpStreamUnavailableError) throw error;
      let controlError =
        error instanceof SelfhostedControlError
          ? error
          : new SelfhostedControlError({
              message: errorMessage(error),
              code: ErrorCode.ERROR_CODE_PROTOCOL,
              reason: null,
              retryable: false,
            });
      // Whether this catch durably recorded a stop request for the command.
      let stopRecorded = false;
      if (
        !terminalProof &&
        !adoptedCommandId &&
        !controlError.neverSent &&
        (machineStoppedAnswering(controlError) || controlError.connectionReplaced) &&
        recordAbandoned
      ) {
        // The machine went away mid-operation, or its agent came back on a new
        // connection. The command may still run on the old one (a new
        // connection does not prove the old process is gone), but only that
        // agent can stop or report it, so this caller must not wait for it.
        // Hand it to the session's command ledger with a stop request bound to
        // the exact old connection; the reconciler stops it if that agent
        // answers again, or settles it once its runner is retired. If recording
        // fails, cleanup keeps ownership.
        try {
          await abandon();
          stopRecorded = true;
        } catch {
          // Retained exact control retries durable custody during finalization.
        }
      }
      const startConfirmed = controlError.detail[START_CONFIRMED_DETAIL_KEY];
      if (controlError.connectionReplaced && startConfirmed !== undefined) {
        // Say a stop was requested only when the ledger has recorded one.
        controlError = agentErrorToControlError(
          commandOutcomeUnknownAfterReplacementAgentError({
            startConfirmed: startConfirmed === "1",
            stopRequested: stopRecorded,
          }),
        );
      }
      if (!(readmitsReplacedStart && startReachedNoReplacedAgent(controlError))) {
        this.emitExecFailure(controlError, startedAt);
      }
      // The op stream marks a failure never-sent only when no OpStart
      // reached any agent: nothing of it ran, so nothing needs custody.
      if (controlError.neverSent) notDispatched = true;
      if (controlError.detail[AGENT_UNRESPONSIVE_DETAIL_KEY] !== undefined) {
        // The agent answered nothing for the bound: say what kind of machine
        // stopped answering and what was done about it, after the command's
        // custody is settled above.
        const recovery = await this.recoverUnresponsiveAgent().catch(
          () => "restart_failed" as const,
        );
        controlError = withDetail(controlError, {
          [AGENT_UNRESPONSIVE_MACHINE_DETAIL_KEY]:
            this.backendId === "compute" ? "compute" : "connected_machine",
          [AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]: recovery ?? "none",
        });
      }
      throw controlError;
    } finally {
      foregroundFinished = true;
      // An observer failure does not prove that the exact provider operation
      // stopped. Keep its launch client available for cancellation and
      // readExisting recovery; only terminal proof or durable adoption releases
      // this process-local custody entry.
      if (terminalProof || adoptedCommandId || notDispatched) {
        this.inFlightOpStreamClients.delete(opId);
        this.inFlightOpStreamOutput.delete(opId);
      }
    }
  }

  /**
   * The result/turn-end durability hook: persists each settled op's frontier
   * to the journal, then final-acks it on the wire (licensing the runner to GC
   * its retained frames). A tool-scoped call releases only that tool's output
   * after its result is durably recorded. Omit scope only once every settled
   * result has been accepted at the complete turn or one-off API boundary.
   * A no-op for sessions without the op-stream transport.
   */
  async finalizeOpStreamOps(toolCallIds?: readonly string[]): Promise<void> {
    for (const client of this.opStreamClients.values()) {
      await client.finalizeSettledOps(toolCallIds);
    }
  }

  // ── The agent-turn provided-session contract (over the SAME NATS primitives) ──
  // These are what the @openai/agents shell/filesystem/skills capabilities call on
  // the ACTIVE session once the routing proxy resolves selfhosted. They reuse the
  // exec/fs ops above; the machine owns its filesystem (materialization is a no-op).

  /** SDK shell capability `execCommand`: the `exec_command` tool. Selfhosted exec
   *  is non-interactive (no PTY) — `tty` is ignored; `supportsPty()` is false so
   *  the SDK never offers a stdin session.
   *
   *  Docker/unix-local return `formatExecResponse` (exit code + combined
   *  stdout/stderr). This path must match that contract: returning raw stdout
   *  made `ls` ENOENT and `npx --help` look like success with empty output.
   *  The structured `exec()` result stays split for Channel-A parsers; the
   *  deadline hint already lands on stderr there and is included in this body.
   *
   *  `maxOutputTokens` bounds the body in both branches with the same head-and-
   *  tail `truncateOutput` (and "Original token count" line) that the SDK local
   *  shell and Modal use. The status header, the background handles
   *  and the child-cleanup notice stay outside the bound so they are never cut. */
  async execCommand(args: SelfhostedExecArgs): Promise<string> {
    const startedAt = Date.now();
    const result = await this.execWithYield(
      this.withExecCommandDefaultShell(args),
      boundedOutputUnits(args.maxOutputTokens),
    );
    const output = result.boundedOutput
      ? truncateBoundedOutput(
          joinBoundedExecCommandOutput(result.boundedOutput),
          args.maxOutputTokens,
        )
      : truncateOutput(joinExecCommandOutput(result.stdout, result.stderr), args.maxOutputTokens);
    if (result.backgroundCommandId && result.backgroundOpId) {
      return [
        `Command running in background with command ID ${result.backgroundCommandId}.`,
        `Connected Machine operation ${result.backgroundOpId} remains pinned to its launch daemon.`,
        ...(output.originalTokenCount !== undefined
          ? [`Original token count: ${output.originalTokenCount}`]
          : []),
        ...(output.text ? ["", "Output:", output.text] : []),
      ].join("\n");
    }
    const exitCode =
      typeof result.exitCode === "number" && Number.isSafeInteger(result.exitCode)
        ? result.exitCode
        : 1;
    const formatted = formatExecResponse({
      output: output.text,
      wallTimeSeconds: Math.max(0, Date.now() - startedAt) / 1000,
      exitCode,
      ...(output.originalTokenCount !== undefined
        ? { originalTokenCount: output.originalTokenCount }
        : {}),
    });
    return result.backgroundChildrenStopped
      ? `${formatted}\n\n${CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE}`
      : formatted;
  }

  /**
   * `exec_command` with no `shell` runs PowerShell on a Windows machine.
   *
   * The machine's own default there is `cmd.exe` (`ComSpec`), but agents writing
   * commands for Windows write PowerShell, and the rest of this session already
   * treats PowerShell as the Windows dialect (secret splicing forces it). Choosing
   * it here, as direct argv, makes the default the same for every enrolled agent
   * version. An explicit `shell` is always honoured, and internal Channel-A
   * callers (`exec`) keep the machine default they were written for.
   */
  private withExecCommandDefaultShell(args: SelfhostedExecArgs): SelfhostedExecArgs {
    if (args.shell?.trim() || this.hostOs() !== "windows") return args;
    return { ...args, shell: WINDOWS_EXEC_COMMAND_SHELL };
  }

  /**
   * Physical turn-cancellation seam used by the runtime tool fence. Only the
   * op-stream transport has a process-tree cancellation protocol; a legacy
   * runner returns false and the caller remains fail-closed until its exec
   * deadline rather than claiming the machine is quiescent.
   */
  async cancelExecCommand(opId: string): Promise<boolean> {
    // A command still being admitted, or one whose start may yet reach no
    // agent and be admitted again, is never started after this.
    this.commandsStopping.get(opId)?.abort();
    const inFlight = this.inFlightOpStreamClients.get(opId);
    const client = inFlight ?? this.defaultOpStreamClient;
    if (!client) return false;
    await client.cancel(opId);
    return true;
  }

  /** Reconcile the exact retained foreground exec without OpStart or final ACK.
   * Running/unobservable results keep the pinned client for another attempt. */
  async observeExecCommand(opId: string): Promise<RemoteOperationObservation> {
    const client = this.inFlightOpStreamClients.get(opId);
    if (!client) throw new Error("No retained observer is available for this operation");
    const output = this.inFlightOpStreamOutput.get(opId);
    if (!output) throw new Error("No retained output custody is available for this operation");
    return await this.observeExecCommandWithClient(opId, client, output);
  }

  private async observeExecCommandWithClient(
    opId: string,
    client: OpStreamExecClient,
    output: RetainedOpStreamOutput,
  ): Promise<RemoteOperationObservation> {
    if (output.completed?.status === "completed") return output.completed;
    // Batches arrive while the read runs; keep them only once it succeeds, so
    // a rejected read (for example a digest mismatch) leaves nothing behind.
    const read = {
      stdout: output.stdout.clone(),
      stderr: output.stderr.clone(),
      applied: { ...output.applied },
    };
    const observed = await client.readExisting(opId, 250, async (frames) => {
      for (const frame of frames) {
        // A read after an earlier successful one may replay from the start, so
        // each stream keeps a frame only once, by its sequence.
        const sequence = BigInt(frame.sequence);
        if (sequence <= read.applied[frame.stream]) continue;
        read.applied[frame.stream] = sequence;
        read[frame.stream].append(frame.chunk);
      }
    });
    Object.assign(output, read);
    const stdout = boundedOutputText(output.stdout, output.maxOutputTokens);
    const stderr = boundedOutputText(output.stderr, output.maxOutputTokens);
    if (observed.status === "running") {
      return {
        status: "running",
        result: { stdout, stderr, exitCode: null },
      };
    }
    const result = execResultToChannelA(observed.outcome.response, this.effectiveExecDeadlineMs);
    const completed: RemoteOperationObservation = {
      status: "completed",
      result: {
        ...result,
        stdout,
        stderr,
        output: stdout,
      },
      ...(observed.outcome.failure
        ? { failure: runnerFailureToControlError(observed.outcome.failure) }
        : {}),
    };
    output.completed = completed;
    if (this.inFlightOpStreamClients.get(opId) === client) {
      this.inFlightOpStreamClients.delete(opId);
      this.inFlightOpStreamOutput.delete(opId);
    }
    return completed;
  }
}
