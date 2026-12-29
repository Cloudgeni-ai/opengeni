import type {
  ChannelAExecArgs,
  ChannelAExecResult,
  ChannelASession,
  SynchronousCommandRunner,
  WorkspaceTransferJobOptions,
} from "../../channel-a/types";
import { durableProcessLostResult, hasDurableShellProcesses } from "../../durable-shell-process";
import { hasTypedExecHandleLoss } from "../../exec-banner";
import {
  isNativeSynchronousCommandHandle,
  withNativeSynchronousCommandCollection,
  withoutNativeSynchronousCommandCollection,
} from "../../native-synchronous-collection";
import { notifyRemoteOperationTransportSelected } from "../../op-correlation";
import {
  type ProviderCommandSession,
  withoutProviderCommandHandle,
} from "../../provider-command-session";
import {
  type SecretFileWriter,
  carryHasReferences,
  clearSecretFilesCommand,
  profileEnvironmentOf,
  runWithSecretCarryForRewrittenCommand,
  secretEnvFileContent,
  secretEnvFilePath,
  secretExecCarryFor,
  secretExecEnvironment,
  spliceCarry,
  withSecretEnvFilePrefix,
  withSecretStdin,
} from "../../secret-delivery";
import { sandboxBackendForSdkBackendId } from "../../select";
import {
  type SynchronousCommandPage,
  type SynchronousCommandResult,
  executeSynchronousCommand,
} from "../../synchronous-command";
import { SynchronousCommandOutcomeUnknownError } from "../../errors";
import { noteRoutedCallRouteResolved } from "../routed-call-scope";
import { RoutingDispatch } from "./dispatch";
import {
  RoutingMutationOutcomeUnknownError,
  RoutingRetainedProcessNotFoundError,
  RoutingUnsupportedError,
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
  renderRoutingMutationOutcomeUnknownToolResult,
} from "./errors";
import { formatExecResult, structuredExecResultFromBanner } from "./exec-results";
import { writeSecretFileOnBackend } from "./private-files";
import { positiveProviderSessionId, providerSessionIdFromArgs } from "./retained-process-records";
import {
  ROUTING_COMMAND_DISPATCH_OPTIONS,
  type ResolvedActiveBackend,
  type RoutableBackendSession,
  type RoutingCommandDispatchOptions,
  type RoutingRetainedProcess,
  eligibleForSupervision,
  withManagedBackendCommandPrefix,
} from "./types";

/** Starts commands, talks to them and stops them. @internal */
export class RoutingCommands extends RoutingDispatch {
  // ── The forwarded structural surface ──────────────────────────────────────
  // Every method is PRESENT on the proxy (the SDK binds presence once) and
  // dispatches to the active backend at call-time. A missing backend method
  // degrades via the natural fallback or RoutingUnsupportedError.

  get [ROUTING_COMMAND_DISPATCH_OPTIONS](): true {
    return true;
  }

  async exec(args: unknown, options?: RoutingCommandDispatchOptions): Promise<unknown> {
    return this.dispatch(
      "exec",
      true,
      async (s, backend) => {
        notifyRemoteOperationTransportSelected(s);
        const providerArgs = withManagedBackendCommandPrefix(
          args,
          backend,
          options?.managedBackendCommandPrefix,
        );
        if (s.exec) {
          return s.exec(providerArgs);
        }
        // Some backends (selfhosted) only expose exec; others only execCommand.
        if (s.execCommand) {
          return structuredExecResultFromBanner(await s.execCommand(providerArgs));
        }
        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
      },
      eligibleForSupervision(args),
    );
  }

  /**
   * Start one internal job that outlives its request, such as a workspace
   * file transfer. It runs through the provider command channel like any
   * background command: once it yields, it is retained under its own process
   * holder, which keeps the box warm without heartbeats until the existing
   * reconciler settles its exit or loss, and idle command containment bounds
   * it once nobody uses the session. It is not a model-visible session
   * background command, and it is never natively supervised, so containment
   * applies to it. Returns the structured result of the launch's yield.
   */
  async execRetainedJob(
    args: ChannelAExecArgs,
    options?: WorkspaceTransferJobOptions,
  ): Promise<ChannelAExecResult> {
    return await this.execRetainedJobOnBackend(args, undefined, options);
  }

  protected async execRetainedJobOnBackend(
    args: ChannelAExecArgs,
    pinnedBackend?: ResolvedActiveBackend,
    options?: WorkspaceTransferJobOptions,
  ): Promise<ChannelAExecResult> {
    const raw = await this.dispatch(
      "exec",
      true,
      async (s, backend) => {
        notifyRemoteOperationTransportSelected(s);
        // A Connected Machine or compute home runs the agent protocol, whose
        // plain exec waits for the end: it yields into its own internal
        // custody instead (and refuses without it), never into a visible
        // command and never as a blocking exec.
        const agentSession = s as RoutableBackendSession & {
          execRetainedJob?: (args: ChannelAExecArgs) => Promise<ChannelAExecResult>;
        };
        if (typeof agentSession.execRetainedJob === "function")
          return await agentSession.execRetainedJob(args);
        // A managed provider's native exec yields with its provider session:
        // the same command channel as internal filesystem commands, on Modal
        // its durable command locator. The raw receipt goes back unchanged,
        // for atomic output capture.
        if (backend.kind === "modal" && s.execCommand) return await s.execCommand(args);
        if (s.exec) return await s.exec(args);
        if (s.execCommand) return await s.execCommand(args);
        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
      },
      // Never natively supervised: idle command containment bounds it.
      false,
      undefined,
      pinnedBackend,
      {
        purpose: "workspace_transfer",
        ...(options?.transferPartialPath
          ? { transferPartialPath: options.transferPartialPath }
          : {}),
      },
    );
    return typeof raw === "string"
      ? structuredExecResultFromBanner(raw)
      : (raw as ChannelAExecResult);
  }

  /** Internal filesystem execution. Keep the raw receipt through promotion
   * and atomic output capture, then observe only its copied process route. */
  async execSynchronous(
    args: ChannelAExecArgs,
    runner: SynchronousCommandRunner = executeSynchronousCommand,
  ): Promise<SynchronousCommandResult> {
    return await this.execSynchronousOnBackend(args, runner);
  }

  protected async execSynchronousOnBackend(
    args: ChannelAExecArgs,
    runner: SynchronousCommandRunner,
    pinnedBackend?: ResolvedActiveBackend,
  ): Promise<SynchronousCommandResult> {
    // Cancellation transport selection, pending-start control, and the launch
    // must refer to one physical backend, even before a handle is returned.
    const backend = pinnedBackend ?? (await this.resolve());
    noteRoutedCallRouteResolved();
    const pages = new Map<
      unknown,
      ReturnType<NonNullable<ProviderCommandSession["getProviderCommandOutput"]>>
    >();
    const nativePages = new Map<unknown, SynchronousCommandPage>();
    const snapshot = (session: RoutableBackendSession, result: unknown) => {
      const page = session.getProviderCommandOutput?.(result);
      if (page) pages.set(result, page);
      const nativePage = session.getSynchronousCommandOutput?.(result);
      if (nativePage) nativePages.set(result, nativePage);
    };
    const session: ChannelASession = {
      exec: async (input) => {
        const raw = await this.dispatch(
          "exec",
          true,
          async (provider) => {
            notifyRemoteOperationTransportSelected(provider);
            const result =
              backend.kind === "modal"
                ? provider.execCommand
                  ? await provider.execCommand(input)
                  : provider.exec
                    ? await provider.exec(input)
                    : (() => {
                        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
                      })()
                : provider.exec
                  ? await provider.exec(input)
                  : provider.execCommand
                    ? await provider.execCommand(input)
                    : (() => {
                        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
                      })();
            snapshot(provider, result);
            return result;
          },
          eligibleForSupervision(input),
          undefined,
          backend,
          { purpose: "synchronous_filesystem" },
        );
        const result =
          typeof raw === "string"
            ? structuredExecResultFromBanner(raw)
            : (raw as ChannelAExecResult);
        const page = pages.get(raw);
        if (page) pages.set(result, page);
        const nativePage = nativePages.get(raw);
        if (nativePage) nativePages.set(result, nativePage);
        if (!page && !nativePage && typeof raw === "string") {
          // A banner can supply a locator/status, never complete separate
          // streams. Do not make its projection look like native raw output.
          delete result.stdout;
          delete result.stderr;
        }
        return result;
      },
      writeStdin: async (input) =>
        await this.dispatchProcessControl(input, false, (result, page, nativePage) => {
          if (page) pages.set(result, page);
          if (nativePage) nativePages.set(result, nativePage);
        }),
      getProviderCommandOutput: (result) => pages.get(result) ?? null,
      getSynchronousCommandOutput: (result) => nativePages.get(result) ?? null,
      supportsPty: () => Boolean(backend.session.supportsPty?.()),
      commandCancellationTransport: async () => {
        if (backend.session.commandCancellationTransport)
          return await backend.session.commandCancellationTransport();
        return backend.session.cancelExecCommand && backend.session.supportsPty?.() === false
          ? "remote_operation"
          : "shell_session";
      },
      cancelExecCommand: async (opId) => (await backend.session.cancelExecCommand?.(opId)) ?? false,
      ...(backend.session.observeExecCommand
        ? {
            observeExecCommand: async (opId: string) =>
              await this.withProviderCallAdmission(
                "observeExecCommand",
                async () => await backend.session.observeExecCommand!(opId),
              ),
          }
        : {}),
      cancelPendingExecCommand: async () => {
        if (!backend.session.cancelPendingExecCommand) return;
        await this.withProviderCallAdmission(
          "cancelPendingExecCommand",
          async () => await backend.session.cancelPendingExecCommand?.(),
        );
      },
      cancelSupervisedCommand: (handle, reason) => this.cancelSupervisedCommand(handle, reason),
      hasRetainedProcess: (handle) => this.hasRetainedProcess(handle),
      reconcileRetainedProcess: (handle) => this.reconcileRetainedProcess(handle),
      retainedProcessHasTypedHandleLoss: (handle) => this.retainedProcessHasTypedHandleLoss(handle),
      writeStdinForProcessControl: (input) =>
        this.dispatchProcessControl(input, false, (result, page, nativePage) => {
          if (page) pages.set(result, page);
          if (nativePage) nativePages.set(result, nativePage);
        }),
      execCommandForProcessControl: (handle, input) =>
        this.execCommandForProcessControl(handle, input),
    };
    try {
      return await withNativeSynchronousCommandCollection(backend.session as ChannelASession, () =>
        runner(session, args),
      );
    } catch (error) {
      if (
        error instanceof SynchronousCommandOutcomeUnknownError &&
        isRoutingMutationOutputRejectedError(error.cause)
      )
        throw error.cause;
      throw error;
    } finally {
      pages.clear();
      nativePages.clear();
    }
  }

  async execCommand(args: unknown, options?: RoutingCommandDispatchOptions): Promise<string> {
    // The backend each provider error came from, keyed by the error itself so
    // a fault is never attributed to an earlier attempt's backend: a Connected
    // Machine's offline copy differs from a compute box's.
    const faultBackendKinds = new WeakMap<object, string>();
    try {
      return await this.dispatch(
        "execCommand",
        true,
        async (s, backend) => {
          try {
            const providerArgs = withManagedBackendCommandPrefix(
              args,
              backend,
              options?.managedBackendCommandPrefix,
            );
            if (providerArgs === args) return await this.execOnBackend(s, backend, args);
            // A credential profile bound to exactly this command follows it
            // past the prefix, as it does past a session decorator's.
            return await runWithSecretCarryForRewrittenCommand(
              (args as { cmd?: unknown }).cmd,
              (providerArgs as { cmd: string }).cmd,
              () => this.execOnBackend(s, backend, providerArgs),
            );
          } catch (error) {
            if (typeof error === "object" && error !== null) {
              faultBackendKinds.set(error, backend.kind);
            }
            throw error;
          }
        },
        eligibleForSupervision(args),
        options?.onMutationAdmissionRefused,
      );
    } catch (error) {
      // Render a terminal selfhosted fault as the tool's result (four fields, correct
      // verdict) instead of letting the SDK mislabel it "Please try again".
      return this.renderSelfhostedFaultOrThrow(
        error,
        typeof error === "object" && error !== null ? faultBackendKinds.get(error) : undefined,
      );
    }
  }

  private async execOnBackend(
    s: RoutableBackendSession,
    backend: ResolvedActiveBackend,
    args: unknown,
  ): Promise<string> {
    notifyRemoteOperationTransportSelected(s);
    // Secret delivery happens here, below every recorder: connected
    // machines deliver natively in their own session; every other
    // backend gets a sourced-then-deleted env file.
    if (backend.kind === "selfhosted") this.noteNativeSecretScope(s, args);
    const providerArgs =
      backend.kind === "selfhosted" ? args : await this.withSecretEnvFile(s, backend, args);
    if (s.execCommand) {
      return s.execCommand(providerArgs);
    }
    if (s.exec) {
      const r = (await s.exec(providerArgs)) as { stdout?: string; output?: string };
      return r.stdout ?? r.output ?? "";
    }
    throw new RoutingUnsupportedError("execCommand", this.cached?.kind ?? "unknown");
  }

  /**
   * Env-file delivery (design §10.3 step 5) for one command carrying resolved
   * references: write `export OPENGENI_SECRET_n=…` lines to a 0600 file under
   * the attempt's 0700 secret directory through a writer whose bytes never
   * pass through argv or command text, then prefix the command to source and
   * delete it. Returns `args` unchanged for every other command (DL-8).
   */
  private async withSecretEnvFile(
    session: RoutableBackendSession,
    backend: ResolvedActiveBackend,
    args: unknown,
  ): Promise<unknown> {
    if (!args || typeof args !== "object") return args;
    const cmd = (args as { cmd?: unknown }).cmd;
    const carry = secretExecCarryFor(cmd);
    if (!carry || typeof cmd !== "string") return args;
    // Record before the first write, including a partially failed delivery.
    this.noteSecretScope(session, carry.scope);
    const writer: SecretFileWriter = async (file) =>
      await withoutProviderCommandHandle(() =>
        writeSecretFileOnBackend(session, file, backend.kind),
      );
    let command = cmd;
    let env: Record<string, string> = {};
    if (carryHasReferences(carry)) {
      // Managed sandboxes run commands through POSIX sh. A carry the tool
      // wrapper could not splice (no turn-cancellation wrapper) is spliced here.
      const spliced = spliceCarry(carry, "posix");
      command = carry.spliced ? cmd : cmd.split(carry.command).join(spliced.text);
      env = await secretExecEnvironment(carry, spliced, writer);
    }
    // Credential profile variables ride the same file, ahead of the command,
    // so variables the command sets itself still win.
    const envFile = secretEnvFilePath(carry.scope);
    const content = new TextEncoder().encode(
      secretEnvFileContent(env, profileEnvironmentOf(carry)),
    );
    if (!carryHasReferences(carry)) {
      // Profile variables only: a sandbox that cannot receive the file (a
      // backend without private writes, or a failed write) runs the command
      // without them. A profile never fails a command. Attempt-end cleanup
      // covers the scope even if a write fails part-way.
      try {
        await writer({ path: envFile, content });
      } catch {
        if (!this.profileDeliveryNoted.has(carry.scope)) {
          this.profileDeliveryNoted.add(carry.scope);
          carry.deliveryNotes?.push(
            "credential profile not applied: this sandbox could not receive it",
          );
        }
        return args;
      }
      return { ...(args as Record<string, unknown>), cmd: withSecretEnvFilePrefix(cmd, envFile) };
    }
    await writer({ path: envFile, content });
    return { ...(args as Record<string, unknown>), cmd: withSecretEnvFilePrefix(command, envFile) };
  }

  /** Write attempt-scoped secret files (apply_patch / view_image `secretfile`). */
  async writeSecretFiles(
    scope: string,
    files: ReadonlyArray<{ path: string; content: Uint8Array }>,
  ): Promise<void> {
    await this.dispatch("writeSecretFiles", false, async (session, backend) => {
      this.noteSecretScope(session, scope);
      for (const file of files) {
        await withoutProviderCommandHandle(() =>
          writeSecretFileOnBackend(session, file, backend.kind),
        );
      }
    });
  }

  /**
   * Write one file of the secret leak guard's ledger (docs/secrets.md,
   * "Keeping values out of commits"). Like a secret file it is private, but
   * it belongs to no attempt scope, so attempt-end cleanup keeps it.
   */
  async writeSecretLedger(file: { path: string; content: Uint8Array }): Promise<void> {
    await this.dispatch("writeSecretLedger", false, async (session, backend) => {
      await withoutProviderCommandHandle(() =>
        writeSecretFileOnBackend(session, file, backend.kind),
      );
    });
  }

  private noteSecretScope(session: RoutableBackendSession, scope: string): void {
    let scopes = this.secretScopes.get(session);
    if (!scopes) this.secretScopes.set(session, (scopes = new Set()));
    scopes.add(scope);
  }

  /**
   * Remove private files on each backend that received them. No routing,
   * provisioning, or workspace capture admission: these paths are outside the
   * workspace, and an ended attempt must not recover/clean a successor's route.
   * A no-op when nothing was written; failed targets remain retryable.
   */
  async clearSecretFilesForAttempt(scope?: string): Promise<void> {
    const targets = [...this.secretScopes].flatMap(([session, scopes]) =>
      [...scopes]
        .filter((entry) => scope === undefined || entry === scope)
        .map((entry) => ({ session, scopes, entry })),
    );
    await Promise.all(
      targets.map(async ({ session, scopes, entry }) => {
        if (session.clearSecretFilesForAttempt) {
          await session.clearSecretFilesForAttempt(entry);
        } else {
          await withoutProviderCommandHandle(async () => {
            const result = await executeSynchronousCommand(session as ChannelASession, {
              cmd: clearSecretFilesCommand(entry),
              yieldTimeMs: 30_000,
              maxOutputTokens: 1_000,
            });
            if (result.exitCode !== 0) throw new Error("secret file cleanup failed");
          });
        }
        scopes.delete(entry);
        if (scopes.size === 0) this.secretScopes.delete(session);
      }),
    );
  }

  /** Connected machines deliver natively (their own session writes any
   * `{{secretfile:…}}`); remember the scope so attempt-end cleanup reaches it. */
  private noteNativeSecretScope(session: RoutableBackendSession, args: unknown): void {
    const cmd = args && typeof args === "object" ? (args as { cmd?: unknown }).cmd : undefined;
    const carry = secretExecCarryFor(cmd);
    if (
      carry?.tokens.some(
        (token) => token.type === "reference" && token.reference.kind === "secretfile",
      )
    ) {
      this.noteSecretScope(session, carry.scope);
    }
  }

  /** Channel-A control-plane reads must not contend with durable workspace
   * capture admission, but provider sessions must receive only provider args. */
  async execReadOnly(
    args: ChannelAExecArgs,
    runner: SynchronousCommandRunner = executeSynchronousCommand,
  ): Promise<ChannelAExecResult> {
    return await this.dispatch("execReadOnly", false, async (s) => {
      // Includes SDK-local Modal setup aliases, which have no retained route.
      // The entire wait stays on this backend before pointer validation.
      return await withoutProviderCommandHandle(() => runner(s as ChannelASession, args));
    });
  }

  async writeStdin(args: unknown): Promise<string> {
    const providerSessionId = providerSessionIdFromArgs(args);
    let unattached = false;
    if (providerSessionId !== null && !this.retainedProcesses.has(providerSessionId))
      unattached = !(await this.attachSessionProcess(providerSessionId));
    if (providerSessionId !== null && this.retainedProcesses.has(providerSessionId)) {
      try {
        return await this.dispatchProcessMutation(args);
      } catch (error) {
        // The SDK's write_stdin tool has no configurable errorFunction. Render
        // genuine routing uncertainty here, before its generic retry advice.
        // Direct/control methods still throw; this is not an output receipt or
        // terminal proof and cannot acknowledge bytes or release the writer.
        if (isRoutingMutationOutcomeUnknownError(error))
          return renderRoutingMutationOutcomeUnknownToolResult(error);
        throw error;
      }
    }
    return this.dispatch("writeStdin", true, async (s) => {
      if (!s.writeStdin) {
        throw new RoutingUnsupportedError("writeStdin", this.cached?.kind ?? "unknown");
      }
      // A supervised handle this session does not own as a running background
      // command (settled, reaped, another route) must never be read around
      // the durable capture path: report it lost, exactly as the SDK would.
      if (
        unattached &&
        providerSessionId !== null &&
        this.deps.findSessionProcess &&
        hasDurableShellProcesses(s) &&
        s.isDurableProcessHandle(providerSessionId)
      )
        return durableProcessLostResult(providerSessionId);
      return s.writeStdin(await withSecretStdin(args));
    });
  }

  /** Capture the exact pinned adapter's observation contract before a terminal
   * write removes its route. This is not process completion or liveness proof. */
  retainedProcessHasTypedHandleLoss(providerSessionId: number): boolean {
    const record = this.retainedProcesses.get(providerSessionId);
    return record !== undefined && hasTypedExecHandleLoss(record.backend.session);
  }

  /** Whether a positive provider session locator is still pinned to the exact
   * backend that yielded it. This synchronous probe is used only to select the
   * process-aware routing surface; it is not itself durable authority. */
  hasRetainedProcess(providerSessionId: number): boolean {
    return (
      positiveProviderSessionId(providerSessionId) !== null &&
      this.retainedProcesses.has(providerSessionId)
    );
  }

  /** A reaper may have settled the command while a local capture/control receipt
   * remained pending. Cleanup may consume that same durable proof without
   * replaying a provider operation or accepting pending output into the model. */
  async reconcileRetainedProcess(providerSessionId: number): Promise<boolean> {
    const record = this.retainedProcesses.get(providerSessionId);
    if (!record || !this.deps.isProcessSettled) return false;
    if (!(await this.deps.isProcessSettled({ backend: record.backend, process: record.process })))
      return false;
    // Do not erase a rival route installed while the durable read was pending.
    if (this.retainedProcesses.get(providerSessionId) !== record) return false;
    this.retainedProcesses.delete(providerSessionId);
    return true;
  }

  /** Docker and local commands run under the in-sandbox supervisor, whose
   * handles any later session object for the same container or workspace can
   * reach, so they become session background commands like Modal's. The SDK's
   * own in-memory handles (a `runAs` command, a sandbox without the
   * supervisor's tools) address one worker session object and stay turn-owned
   * until terminal or turn finalization. */
  canAdoptRetainedProcessAsBackgroundCommand(providerSessionId: number): boolean {
    const record = this.retainedProcesses.get(providerSessionId);
    if (
      record === undefined ||
      isNativeSynchronousCommandHandle(record.backend.session, providerSessionId)
    )
      return false;
    // The routing kind is the SDK client id, which is `unix_local` for the
    // local backend; compare the Opengeni backend it names.
    const backend = sandboxBackendForSdkBackendId(record.backend.kind) ?? record.backend.kind;
    if (backend !== "local" && backend !== "docker") return true;
    const session = record.backend.session;
    return hasDurableShellProcesses(session) && session.isDurableProcessHandle(providerSessionId);
  }

  /** Rebind a session background command started by an earlier turn, so this
   * turn reads and writes it through the same process-aware path (durable
   * output capture, process-scoped stdin admission) as the turn that started
   * it. It stays session-owned: this turn neither adopts nor finalizes it.
   * Returns false, changing nothing, when the handle is not such a command. */
  async attachSessionProcess(providerSessionId: number): Promise<boolean> {
    if (positiveProviderSessionId(providerSessionId) === null) return false;
    if (this.retainedProcesses.has(providerSessionId)) return true;
    if (!this.deps.findSessionProcess) return false;
    const found = await this.deps.findSessionProcess(providerSessionId);
    if (!found || found.process.providerSessionId !== providerSessionId) return false;
    // A concurrent call may have attached it while the lookup was pending.
    if (this.retainedProcesses.has(providerSessionId)) return true;
    // A lazily provisioned turn starts on a placeholder backend; the exact
    // home it resolves to is the only backend such a command may bind to.
    let seed = this.deps.defaultResolved;
    if (seed?.leaseEpoch === undefined || seed.providerInstanceId === undefined) {
      try {
        const resolved = await this.resolve();
        if (resolved.sandboxId === null) seed = resolved;
      } catch {
        return false;
      }
      if (this.retainedProcesses.has(providerSessionId)) return true;
    }
    try {
      this.bindDurableRetainedProcess(found, seed);
    } catch {
      return false;
    }
    const record = this.retainedProcesses.get(providerSessionId);
    if (!record) return false;
    record.backgroundAdoption = Promise.resolve();
    return true;
  }

  /** Return only Opengeni's durable UUID + provider locator. Backend/session
   * objects remain private so a caller cannot forge route authority from this
   * diagnostic handoff. */
  retainedProcessIdentity(providerSessionId: number): RoutingRetainedProcess | null {
    const record = this.retainedProcesses.get(providerSessionId);
    return record ? { ...record.process } : null;
  }

  async refreshOwnedCommand(commandId: string): Promise<boolean> {
    for (const record of this.retainedProcesses.values()) {
      if (record.process.id !== commandId || !record.backgroundAdoption) continue;
      await this.writeStdinForProcessControl({
        sessionId: record.process.providerSessionId,
        chars: "",
        // A near-zero provider long-poll can expire before even an already
        // completed command's terminal batch is delivered. Use the ordinary
        // bounded command-read window; never infer completion from silence.
        yieldTimeMs: 250,
      });
      return true;
    }
    // Only already-resolved live backends: never consult the active pointer or
    // create a provider session in response to a command UUID.
    for (const backend of this.commandOwnerBackends) {
      if (await backend.refreshOwnedCommand?.(commandId)) return true;
    }
    return false;
  }

  /** Make a retained process session-owned before exposing its live locator.
   * Provider yield alone is not adoption: short commands can still finish and
   * return inline during the model-facing eager-wait window. */
  async adoptRetainedProcessAsBackgroundCommand(
    providerSessionId: number,
    command?: string,
    processGroupMarker?: string,
  ): Promise<void> {
    const record = this.retainedProcess(providerSessionId);
    if (!this.canAdoptRetainedProcessAsBackgroundCommand(providerSessionId)) {
      throw new RoutingUnsupportedError("backgroundCommandAdoption", record.backend.kind);
    }
    await this.ensureParentPromotion(record);
    if (!this.deps.adoptProcessAsBackgroundCommand) {
      throw new RoutingMutationOutcomeUnknownError(
        "backgroundCommandAdoption",
        `Retained provider session ${providerSessionId} has no durable session-adoption authority`,
        { retainedProcess: record.process },
      );
    }
    await this.captureRetainedOutput(record);
    // A supervised Modal command is stopped through its native supervisor, so
    // its marker is not kept. Only the Modal supervised locator is recognised
    // here; for anything else the reconciler's own supervised-cancel check
    // decides, and runs the marker stop only when that did not happen.
    const supervised =
      record.process.providerCommand?.kind === "modal-router-v1" &&
      Boolean(record.process.providerCommand.supervision);
    record.backgroundAdoption ??= this.deps.adoptProcessAsBackgroundCommand({
      backend: record.backend,
      process: record.process,
      command,
      ...(processGroupMarker && !supervised ? { processGroupMarker } : {}),
    });
    try {
      await record.backgroundAdoption;
    } catch (error) {
      record.backgroundAdoption = null;
      throw new RoutingMutationOutcomeUnknownError(
        "backgroundCommandAdoption",
        `Retained provider session ${providerSessionId} could not transfer to session background ownership`,
        { cause: error, retainedProcess: record.process },
      );
    }
  }

  /** Model/user-visible stdin is a distinct workspace mutation admission under
   * the durable retained-process holder. It never re-reads the active pointer. */
  async writeStdinForProcessMutation(args: unknown): Promise<string> {
    return await this.dispatchProcessMutation(args);
  }

  supportsCommandInput(providerSessionId: number): boolean {
    const record = this.retainedProcess(providerSessionId);
    return (
      record.backend.kind !== "selfhosted" &&
      !isNativeSynchronousCommandHandle(record.backend.session, providerSessionId) &&
      typeof record.backend.session.writeStdin === "function"
    );
  }

  /** Cancellation and drain polling are control operations. They stay pinned to
   * the process backend and may prove terminal state, but never advance the
   * workspace generation. */
  async writeStdinForProcessControl(args: unknown): Promise<string> {
    return await this.dispatchProcessControl(args);
  }

  async cancelSupervisedCommand(
    providerSessionId: number,
    reason: "provider_deadline" | "explicit_stop",
  ): Promise<boolean> {
    const record = this.retainedProcesses.get(providerSessionId);
    if (
      record &&
      hasDurableShellProcesses(record.backend.session) &&
      record.backend.session.isDurableProcessHandle(providerSessionId)
    ) {
      await this.ensureParentPromotion(record);
      const stop = record.backend.session.stopDurableProcess;
      return await this.withProviderCallAdmission(
        "stopDurableProcess",
        async () => await stop.call(record.backend.session, providerSessionId),
      );
    }
    if (
      !record ||
      record.process.providerCommand?.kind !== "modal-router-v1" ||
      !record.process.providerCommand.supervision
    )
      return false;
    await this.ensureParentPromotion(record);
    if (!record.backend.session.cancelSupervisedCommand)
      throw new Error("Supervised command control is unavailable");
    const cancel = record.backend.session.cancelSupervisedCommand;
    return await this.withProviderCallAdmission(
      "cancelSupervisedCommand",
      async () => await cancel.call(record.backend.session, providerSessionId, reason),
    );
  }

  /** Empty-input eager reads belong to the model's foreground wait, while
   * cancellation/drain reads use the non-observing control method above. */
  async writeStdinForProcessRead(args: unknown): Promise<string> {
    const chars =
      args && typeof args === "object" ? (args as { chars?: unknown }).chars : undefined;
    if (chars !== undefined && chars !== "") {
      throw new Error("Command reads cannot send stdin; use the command input capability");
    }
    return await this.dispatchProcessControl(args, true);
  }

  /** Run a PID/PGID marker or signal helper on the retained process's exact
   * backend. The helper is control-plane work and therefore has no workspace
   * mutation admission of its own. */
  async execCommandForProcessControl(providerSessionId: number, args: unknown): Promise<string> {
    const exactProviderSessionId = positiveProviderSessionId(providerSessionId);
    if (exactProviderSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const record = this.retainedProcess(exactProviderSessionId);
    if (
      record.process.providerCommand?.kind === "modal-router-v1" &&
      record.process.providerCommand.supervision
    )
      throw new Error(
        "Legacy process helpers are unavailable for a supervised command; use its native control protocol",
      );
    const priorTerminal = await this.flushPendingProcessMutation(record);
    if (priorTerminal !== null) return priorTerminal;
    if (record.pendingTerminal) {
      const terminal = record.pendingTerminal;
      await this.settleRetainedProcess(record, terminal.proof, terminal.result);
      return terminal.result;
    }
    await this.ensureParentPromotion(record);
    const execCommand = record.backend.session.execCommand;
    if (execCommand) {
      return await this.invokeProviderOperation("execCommand", record.backend, () =>
        withoutNativeSynchronousCommandCollection(() =>
          execCommand.call(record.backend.session, args),
        ),
      );
    }
    const exec = record.backend.session.exec;
    if (exec) {
      return formatExecResult(
        await this.invokeProviderOperation("execCommand", record.backend, () =>
          withoutNativeSynchronousCommandCollection(() => exec.call(record.backend.session, args)),
        ),
      );
    }
    throw new RoutingUnsupportedError("execCommand", record.backend.kind);
  }

  async cancelExecCommand(opId: string): Promise<boolean> {
    return await this.dispatch("cancelExecCommand", false, async (session) => {
      if (!session.cancelExecCommand) return false;
      return await session.cancelExecCommand(opId);
    });
  }

  async cancelPendingExecCommand(): Promise<void> {
    await this.dispatch("cancelPendingExecCommand", false, async (session) => {
      // Only Modal needs a command-router rotation. Other providers keep their
      // ordinary marker helper path and must not be turned into a retry loop.
      if (!session.cancelPendingExecCommand) return;
      await session.cancelPendingExecCommand();
    });
  }
}
