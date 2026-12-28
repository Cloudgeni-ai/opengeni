import {
  hasTypedExecHandleLoss,
  isExecSessionLostBanner,
  parseExecBannerExitCode,
  parseExecBannerSessionId,
} from "../exec-banner";
import type { RemoteOperationControl, RemoteOperationObservation } from "../op-correlation";
import { ProviderCommandStartRejectedError } from "../provider-command-session";
import {
  ModalCommandStartNotDispatchedError,
  ModalCommandStartPreDispatchUnavailableError,
} from "../providers/modal-command-router-wire";
import { RoutingMutationOutcomeUnknownError } from "../routing/routing-session/errors";
import { TurnToolCalls } from "./calls";
import { retainedProcessSession, shellHelperArgs, shellHelperInput } from "./command-results";
import { identityGuardScript, safeProcessIdentity } from "./process-identity";
import {
  RETAINED_SHELL_MARKER_PENDING_EXIT_CODE,
  SHELL_GRACEFUL_POLLS,
  SHELL_HELPER_YIELD_MS,
  SHELL_POLL_MS,
  pendingShellCancellationCommand,
  retainedShellCancellationCommand,
  shellCancellationPath,
  singleQuote,
} from "./shell-scripts";
import type {
  ActiveRemoteExec,
  ActiveShellSession,
  CommandCancellationSession,
  FunctionToolInvoke,
  PendingShellStart,
  ShellProcessIdentity,
} from "./types";

/** The shell processes a turn started: finding them again, proving who they are and stopping them. @internal */
export abstract class TurnShellProcesses extends TurnToolCalls {
  protected registerPendingShellStart(input: {
    markerPath: string;
    token: string;
    runContext: Parameters<FunctionToolInvoke>[0];
    execInvoke: FunctionToolInvoke;
    session: CommandCancellationSession | null;
    cancelProviderStart: (() => Promise<void>) | null;
  }): PendingShellStart {
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const entry: PendingShellStart = {
      ...input,
      supervision: { managed: false },
      cancellationPath: shellCancellationPath(input.markerPath),
      retainedHandoff: false,
      settled: false,
      settledPromise,
      settle: (retainedSessionId) => {
        if (entry.settled) return;
        // A returned banner or rejected transport is not physical proof. Only
        // registration on the original retained route transfers cancellation
        // to shellSessions; unknown starts still require the tombstone helper.
        entry.retainedHandoff =
          retainedSessionId !== undefined &&
          this.shellSessions.get(retainedSessionId)?.processSession != null;
        entry.settled = true;
        resolveSettled();
        this.pendingShellStarts.delete(entry);
      },
      cancellation: null,
    };
    this.pendingShellStarts.add(entry);
    return entry;
  }

  protected cancelPendingShellStart(state: PendingShellStart): Promise<void> {
    state.cancellation ??= this.cancelPendingShellStartOnce(state).finally(() => {
      state.cancellation = null;
    });
    return state.cancellation;
  }

  private async cancelPendingShellStartOnce(state: PendingShellStart): Promise<void> {
    if (state.cancelProviderStart && !state.settled) {
      // Modal rotates only the command-router transport, preserving the exact
      // sandbox. That makes the lost TaskExecStart promise reject instead of
      // retaining the turn forever. A failed rotation is ambiguous and retries.
      while (!state.settled) {
        try {
          await state.cancelProviderStart();
          break;
        } catch {
          await Promise.race([state.settledPromise, this.pause(SHELL_POLL_MS)]);
        }
      }
    }

    if (state.supervision.managed) {
      // A native start is idle until durable retention. Its exact locator is
      // handed to shellSessions even on ambiguous promotion/release; wait for
      // that handoff, then the ordinary drain invokes pidfd supervision. Never
      // select a numeric-PID helper for this invocation.
      await state.settledPromise;
      return;
    }

    // Give the SAME original start's registration a chance to finish before
    // issuing a new helper. Only retainedHandoff, never this elapsed interval,
    // permits skipping the tombstone/physical proof path.
    if (!state.settled) await Promise.race([state.settledPromise, this.pause(SHELL_POLL_MS)]);

    // The transport can be cancelled after Modal accepted the process. Publish
    // the token-specific in-box tombstone first, then terminate only the PGID
    // whose command line contains the same token. Exit 0 is exact absence;
    // every other result retries and keeps quiescence closed. Once this exact
    // start hands off to a retained route, shellSessions owns cancellation;
    // retrying a new ordinary mutation here can be fenced forever after Steer.
    // An already-issued helper must PHYSICALLY settle before making that handoff.
    while (!state.retainedHandoff) {
      try {
        const output = await this.invokePendingShellCancellationCommand(state);
        if (typeof output === "string" && parseExecBannerExitCode(output) === 0) break;
      } catch {
        // A replacement command-router connection can itself fail transiently.
      }
      await this.pause(SHELL_POLL_MS);
    }

    // Transport settlement is still mandatory. Process-group absence does not
    // turn a pending provider promise into completion.
    await state.settledPromise;
  }

  private invokePendingShellCancellationCommand(state: PendingShellStart): Promise<unknown> {
    // Original start registration can remove pendingShellStarts while this
    // helper is still live. Keep its independent physical join in inFlight,
    // including across a rejected drain/reconciliation of another command.
    return this.retainInFlight(this.settlePendingShellCancellationCommand(state));
  }

  private async settlePendingShellCancellationCommand(state: PendingShellStart): Promise<unknown> {
    const command = pendingShellCancellationCommand(state);
    const dispatchProof: { admissionRefusal?: { error: unknown } } = {};
    // SDK errorFunction may erase an exact retained locator. The same routing
    // session's direct exec preserves typed uncertainty and ordinary admission;
    // it does not bypass the writer fence or select a different backend.
    const observation = Promise.resolve()
      .then(async () =>
        state.session?.execCommand
          ? await state.session.execCommand(shellHelperArgs(command), {
              onMutationAdmissionRefused: (error) => {
                dispatchProof.admissionRefusal = { error };
              },
            })
          : await state.execInvoke(state.runContext, shellHelperInput(command), undefined),
      )
      .then(
        (output) => ({ kind: "fulfilled" as const, output }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );

    let providerCancellation: Promise<void> | null = null;
    let outcome = await Promise.race([
      observation,
      this.pause(SHELL_HELPER_YIELD_MS).then(() => null),
    ]);
    while (outcome === null && state.cancelProviderStart) {
      // The proof helper uses the same Modal TaskExecStart transport as the
      // command being cancelled. Rotate that isolated start too when it fails
      // to return within its requested helper yield; otherwise the cleanup
      // command can recreate the original pre-yield deadlock. The provider
      // request is rejection-contained, while both it and `observation` remain
      // inside the authoritative settlement fence.
      if (!providerCancellation) {
        const cancellation = state.cancelProviderStart().catch(() => undefined);
        providerCancellation = cancellation;
        void cancellation.then(() => {
          if (providerCancellation === cancellation) providerCancellation = null;
        });
      }
      await Promise.race([observation, providerCancellation, this.pause(SHELL_POLL_MS)]);
      outcome = await Promise.race([observation, this.pause(SHELL_POLL_MS).then(() => null)]);
    }

    outcome ??= await observation;
    if (providerCancellation) await providerCancellation;
    if (
      outcome.kind === "rejected" &&
      ((dispatchProof.admissionRefusal !== undefined &&
        Object.is(dispatchProof.admissionRefusal.error, outcome.error)) ||
        outcome.error instanceof ProviderCommandStartRejectedError ||
        outcome.error instanceof ModalCommandStartNotDispatchedError ||
        outcome.error instanceof ModalCommandStartPreDispatchUnavailableError)
    ) {
      // Call-scoped routing admission proof or typed provider rejection proves
      // THIS helper has no process. Error names/messages alone, another call's
      // refusal, generic transport rejection and rendered errors do not. This
      // releases only this helper join; exact original settlement still owns
      // quiescence, and a later retained handoff stops ordinary-helper retries.
      throw outcome.error;
    }
    if (
      outcome.kind === "fulfilled" &&
      typeof outcome.output === "string" &&
      parseExecBannerExitCode(outcome.output) !== null
    )
      return outcome.output;

    const sessionId =
      outcome.kind === "fulfilled" && typeof outcome.output === "string"
        ? parseExecBannerSessionId(outcome.output)
        : outcome.kind === "rejected" && outcome.error instanceof RoutingMutationOutcomeUnknownError
          ? (outcome.error.retainedProcess?.providerSessionId ?? null)
          : null;
    const session =
      sessionId === null ? null : retainedProcessSession(state.session ?? undefined, sessionId);
    if (sessionId === null || !session?.writeStdinForProcessControl) {
      // No trusted locator means no exact observation/cancellation authority.
      // Preserve the physical fence without replaying an ambiguous helper or
      // fabricating its exit. The worker containment gate remains responsible.
      return await new Promise<never>(() => {});
    }

    const identity = session.retainedProcessIdentity?.(sessionId)?.id;
    if (
      outcome.kind === "rejected" &&
      outcome.error instanceof RoutingMutationOutcomeUnknownError &&
      identity !== undefined &&
      identity !== outcome.error.retainedProcess?.id
    )
      return await new Promise<never>(() => {});
    const typedHandleLoss = hasTypedExecHandleLoss(session, sessionId);
    while (true) {
      if (
        session.hasRetainedProcess?.(sessionId) !== true ||
        (identity !== undefined && session.retainedProcessIdentity?.(sessionId)?.id !== identity)
      )
        return await new Promise<never>(() => {});
      try {
        if (await session.reconcileRetainedProcess?.(sessionId)) return undefined;
      } catch {
        // Reconciliation failure leaves this exact helper registered.
      }
      const read = Promise.resolve()
        .then(
          async () =>
            await session.writeStdinForProcessControl!({
              sessionId,
              chars: "",
              yieldTimeMs: SHELL_POLL_MS,
              maxOutputTokens: 128,
            }),
        )
        .then(
          (output) => ({ kind: "fulfilled" as const, output }),
          () => ({ kind: "rejected" as const }),
        );
      let result;
      do {
        result = await Promise.race([read, this.pause(SHELL_POLL_MS).then(() => null)]);
        if (result !== null) break;
        try {
          if (
            (identity === undefined ||
              session.retainedProcessIdentity?.(sessionId)?.id === identity) &&
            (await session.reconcileRetainedProcess?.(sessionId))
          )
            // Exact reaper proof settles only the helper. It supplies no exit
            // status/token-PGID absence proof for the original command.
            return undefined;
        } catch {
          // A failed durable observation does not settle the helper.
        }
      } while (result === null);
      if (result.kind === "fulfilled" && parseExecBannerExitCode(result.output) !== null)
        return result.output;
      if (
        result.kind === "fulfilled" &&
        !typedHandleLoss &&
        isExecSessionLostBanner(result.output, sessionId)
      )
        return undefined;
      // Retry only empty reads of THIS issued helper, never exec or stdin.
      await this.pause(SHELL_POLL_MS);
    }
  }

  protected registerRemoteExec(
    session: CommandCancellationSession,
    opId: string,
    options: { yieldsToSteer: boolean },
  ): ActiveRemoteExec {
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    let resolveCustody!: () => void;
    const custodyCommitted = new Promise<void>((resolve) => {
      resolveCustody = resolve;
    });
    let cancellation: Promise<void> | null = null;
    let cancellationRequest: Promise<void> | null = null;
    let abandonmentRequest: Promise<void> | null = null;
    let observation: Promise<RemoteOperationObservation | null> | null = null;
    let ownershipTransferPending = false;
    let minted = false;
    let transport: RemoteOperationControl | null =
      session.requiresPinnedRemoteOperationControl?.() === true ? null : session;
    const requestYield = () => {
      if (!options.yieldsToSteer || entry.settled || entry.ownershipTransferred) return;
      transport?.yieldExecCommand?.(opId);
    };
    const entry: ActiveRemoteExec = {
      settled: false,
      ownershipTransferred: false,
      observation: null,
      settledPromise,
      custodyCommitted,
      settle: () => {
        if (entry.settled) return;
        entry.settled = true;
        resolveSettled();
        this.remoteExecs.delete(entry);
      },
      bindTransport: (selected) => {
        if (selected.cancelExecCommand || selected.observeExecCommand) transport = selected;
        // A Steer that arrived before the provider selected this operation.
        if (this.foregroundWaitYield) requestYield();
      },
      requestYield,
      observe: async () => {
        if (entry.observation?.status === "completed") return entry.observation;
        if (ownershipTransferPending) return null;
        const exactTransport = transport;
        if (!exactTransport?.observeExecCommand) return null;
        if (!observation) {
          observation = exactTransport
            .observeExecCommand(opId)
            .then((observed) => {
              entry.observation = observed;
              if (observed.status === "completed") entry.settle();
              return observed;
            })
            .catch(() => null)
            .finally(() => {
              observation = null;
            });
        }
        return await observation;
      },
      startOwnershipTransfer: (transferringOpId) => {
        if (transferringOpId === opId && !entry.settled) ownershipTransferPending = true;
      },
      failOwnershipTransfer: (transferringOpId) => {
        if (transferringOpId === opId) ownershipTransferPending = false;
      },
      releaseCancellationAuthority: (transferredOpId: string) => {
        if (transferredOpId !== opId) return;
        ownershipTransferPending = false;
        entry.ownershipTransferred = true;
        entry.settle();
      },
      settleNotDispatched: (unstartedOpId) => {
        if (unstartedOpId === opId) entry.settle();
      },
      noteMinted: (mintedOpId) => {
        if (mintedOpId === opId) minted = true;
      },
      settleIfNeverMinted: () => {
        if (!minted) entry.settle();
      },
      cancel: () => {
        cancellation ??= (async () => {
          while (!entry.settled) {
            const exactTransport = transport;
            // The live client owns cancellation during adoption. Keep this
            // joined entry until commit or failed cleanup restores control;
            // transfer-start alone must never open the physical fence.
            if (exactTransport && !ownershipTransferPending) {
              if (!cancellationRequest && exactTransport.cancelExecCommand) {
                cancellationRequest = exactTransport
                  .cancelExecCommand(opId)
                  .then((requested) => {
                    // A successful OpCancel response is advisory only. It stops
                    // repeat requests, but never settles the physical fence.
                    if (!requested) cancellationRequest = null;
                  })
                  .catch(() => {
                    cancellationRequest = null;
                  });
              }
              if (!abandonmentRequest && exactTransport.abandonExecCommand) {
                abandonmentRequest = (
                  this.remoteHandOff
                    ? exactTransport.abandonExecCommand(opId, { consumerEnding: true })
                    : exactTransport.abandonExecCommand(opId)
                )
                  .then((committed) => {
                    if (!committed) return;
                    entry.releaseCancellationAuthority(opId);
                    resolveCustody();
                  })
                  .catch(() => undefined)
                  .finally(() => {
                    abandonmentRequest = null;
                  });
              }
              // Reconcile only the original operation. readExisting is
              // observation-only and never OpStarts or final-ACKs its output.
              // A stuck transport read cannot prevent independent durable
              // custody from committing. observe() already coalesces reads;
              // keep the registration until exit proof or committed handoff.
              void entry.observe().catch(() => undefined);
            }
            await Promise.race([entry.settledPromise, this.pause(SHELL_POLL_MS)]);
          }
        })();
        return cancellation;
      },
    };
    this.remoteExecs.add(entry);
    return entry;
  }

  protected cancelShellSession(state: ActiveShellSession): Promise<void> {
    state.cancellation ??= this.cancelShellSessionOnce(state).finally(() => {
      state.cancellation = null;
    });
    return state.cancellation;
  }

  private async reconcileSettledShellSession(state: ActiveShellSession): Promise<boolean> {
    try {
      if (await state.processSession?.reconcileRetainedProcess?.(state.sessionId)) {
        this.shellSessions.delete(state.sessionId);
        return true;
      }
    } catch {
      // A failed durable read is not exit proof; keep physical cancellation live.
    }
    return false;
  }

  private async awaitShellControl<T>(
    state: ActiveShellSession,
    operation: Promise<T>,
  ): Promise<{ reconciled: true } | { reconciled: false; value: T }> {
    if (!state.processSession?.reconcileRetainedProcess)
      return { reconciled: false, value: await operation };
    // These are idempotent control observations/cancellation, never the original
    // command. A late failure is contained if independent physical proof wins.
    const observed = operation.then(
      (value) => ({ kind: "resolved" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    while (true) {
      const result = await Promise.race([
        observed,
        this.pause(SHELL_POLL_MS).then(() => ({ kind: "pending" as const })),
      ]);
      if (result.kind === "resolved") return { reconciled: false, value: result.value };
      if (result.kind === "rejected") throw result.error;
      if (await this.reconcileSettledShellSession(state)) return { reconciled: true };
    }
  }

  private async cancelShellSessionOnce(state: ActiveShellSession): Promise<void> {
    if (await this.reconcileSettledShellSession(state)) return;
    // Native supervision is authoritative for supported commands. Never run a
    // numeric PID/PGID helper against a supervised invocation, even when its
    // original shell wrapper happened to create a legacy marker.
    const nativeCancellation = await this.awaitShellControl(
      state,
      Promise.resolve(
        state.processSession?.cancelSupervisedCommand?.(state.sessionId, "explicit_stop"),
      ),
    );
    if (nativeCancellation.reconciled) return;
    if (nativeCancellation.value) {
      while (state.processSession?.hasRetainedProcess?.(state.sessionId) === true) {
        if (await this.rawWrite(state, "", SHELL_POLL_MS)) {
          await this.forgetShellSessionAfterExactSettlement(state);
          return;
        }
        await this.pause(SHELL_POLL_MS);
      }
      this.shellSessions.delete(state.sessionId);
      return;
    }
    // A session inherited from an older/unwrapped invocation has no durable
    // process marker. Ctrl-C + provider completion is the only safe generic
    // authority available for that legacy shape.
    if (!state.markerPath) {
      while (true) {
        if (
          (state.writeInvoke || state.processSession?.writeStdinForProcessControl) &&
          (await this.rawWrite(state, "\u0003", SHELL_POLL_MS))
        ) {
          await this.forgetShellSessionAfterExactSettlement(state);
          return;
        }
        await this.pause(SHELL_POLL_MS);
      }
    }

    // Retained processes have an exact backend-pinned control surface and a
    // durable provider-session settlement. Collapse the marker read, token/PGID
    // validation, TERM/KILL escalation, and group-absence proof into one in-box
    // helper; then perform the one mandatory provider-session settlement poll.
    // This is the normal Modal path and avoids serial control-plane latency
    // without weakening either proof.
    if (
      state.token &&
      state.processSession?.execCommandForProcessControl &&
      state.processSession.writeStdinForProcessControl
    ) {
      while (state.processSession.hasRetainedProcess?.(state.sessionId) === true) {
        if (await this.reconcileSettledShellSession(state)) return;
        try {
          const control = await this.awaitShellControl(
            state,
            state.processSession.execCommandForProcessControl(
              state.sessionId,
              shellHelperArgs(retainedShellCancellationCommand(state)),
            ),
          );
          if (control.reconciled) return;
          const exitCode = parseExecBannerExitCode(control.value);
          if (exitCode === 0 || exitCode === RETAINED_SHELL_MARKER_PENDING_EXIT_CODE) {
            await this.forgetShellSessionAfterExactSettlement(state);
            return;
          }
        } catch {
          // Transport, inspection, or signalling ambiguity is never absence
          // proof. Keep the exact retained route and retry idempotently.
        }
        await this.pause(SHELL_POLL_MS);
      }
      this.shellSessions.delete(state.sessionId);
      return;
    }

    // Capture PID/PGID BEFORE Ctrl-C. A foreground child may ignore INT/TERM
    // while its supervising shell exits; provider-session completion alone is
    // therefore not proof that the whole process group stopped.
    while (!state.identity) {
      state.identity = await this.readIdentity(state);
      if (state.identity) break;
      if (state.writeInvoke || state.processSession?.writeStdinForProcessControl) {
        const completed = await this.rawWrite(state, "", SHELL_POLL_MS);
        if (completed) {
          await this.forgetShellSessionAfterExactSettlement(state);
          return;
        }
      }
      await this.pause(SHELL_POLL_MS);
    }

    if (!(await this.identityAlive(state))) {
      await this.forgetShellSessionAfterExactSettlement(state);
      return;
    }

    // A retained provider session must remain pinned until its process group is
    // absent. Polling it first could settle/delete the durable route while an
    // ignored-signal descendant still lives, making the exact helper backend
    // unavailable. Generic interactive sessions retain their Ctrl-C fast path;
    // pipe-mode commands never receive terminal control bytes.
    if (!state.processSession && state.writeInvoke && state.interactive) {
      await this.rawWrite(state, "\u0003", SHELL_POLL_MS);
      if (!(await this.identityAlive(state))) {
        await this.forgetShellSessionAfterExactSettlement(state);
        return;
      }
    }

    await this.signalIdentity(state, "TERM");
    for (let attempt = 0; attempt < SHELL_GRACEFUL_POLLS; attempt++) {
      if (!state.processSession && state.writeInvoke) {
        await this.rawWrite(state, "", SHELL_POLL_MS);
      }
      if (!(await this.identityAlive(state))) {
        await this.forgetShellSessionAfterExactSettlement(state);
        return;
      }
    }

    await this.signalIdentity(state, "KILL");
    while (await this.identityAlive(state)) {
      if (!state.processSession && state.writeInvoke) {
        await this.rawWrite(state, "", SHELL_POLL_MS);
      }
      // A transient helper failure must not turn the first KILL into a single
      // best-effort shot. Re-issue it until the process group is provably gone.
      await this.signalIdentity(state, "KILL");
      await this.pause(SHELL_POLL_MS);
    }
    await this.forgetShellSessionAfterExactSettlement(state);
  }

  private async forgetShellSessionAfterExactSettlement(state: ActiveShellSession): Promise<void> {
    // OS process-group absence is necessary but not sufficient for a routed
    // retained process. One final exact provider-session poll must publish an
    // exit/loss proof and durably settle the process holder before tracking is
    // removed. Settlement failure keeps hasRetainedProcess true and retries.
    while (state.processSession?.hasRetainedProcess?.(state.sessionId) === true) {
      if (await this.rawWrite(state, "", SHELL_POLL_MS)) break;
      await this.pause(SHELL_POLL_MS);
    }
    this.shellSessions.delete(state.sessionId);
  }

  private async rawWrite(
    state: ActiveShellSession,
    chars: string,
    yieldTimeMs: number,
  ): Promise<boolean> {
    if (await this.reconcileSettledShellSession(state)) return true;
    if (!state.writeInvoke && !state.processSession?.writeStdinForProcessControl) return false;
    try {
      const control = await this.awaitShellControl(
        state,
        state.processSession?.writeStdinForProcessControl
          ? state.processSession.writeStdinForProcessControl({
              sessionId: state.sessionId,
              chars,
              yieldTimeMs,
              maxOutputTokens: 128,
            })
          : state.writeInvoke!(
              state.runContext,
              JSON.stringify({
                session_id: state.sessionId,
                chars,
                yield_time_ms: yieldTimeMs,
                max_output_tokens: 128,
              }),
              undefined,
            ),
      );
      if (control.reconciled) return true;
      const output = control.value;
      if (typeof output !== "string") return false;
      // Preserve legacy missing-handle classification only where the adapter
      // has no typed loss contract. Otherwise only metadata can prove exit.
      if (!state.typedHandleLoss && isExecSessionLostBanner(output, state.sessionId)) return true;
      if (parseExecBannerSessionId(output) === state.sessionId) return false;
      if (parseExecBannerExitCode(output) !== null) return true;
    } catch {
      // A transient provider/control-plane failure is not evidence that the
      // remote process stopped. The identity probe/escalation remains the
      // authority and retries until it can prove quiescence.
    }
    return false;
  }

  private async readIdentity(state: ActiveShellSession): Promise<ShellProcessIdentity | null> {
    if (!state.markerPath) return null;
    try {
      const command = `command cat ${singleQuote(state.markerPath)} 2>/dev/null`;
      const output = state.processSession?.execCommandForProcessControl
        ? await state.processSession.execCommandForProcessControl(
            state.sessionId,
            shellHelperArgs(command),
          )
        : await state.execInvoke(state.runContext, shellHelperInput(command), undefined);
      return typeof output === "string" ? safeProcessIdentity(output) : null;
    } catch {
      return null;
    }
  }

  private async identityAlive(state: ActiveShellSession): Promise<boolean> {
    const script = state.identityValidated
      ? [
          `__opengeni_pgid=${state.identity?.processGroupId ?? 0}`,
          'command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit 75',
          "exit 0",
        ].join("\n")
      : identityGuardScript(
          state,
          'command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit 75\nexit 0',
          76,
        );
    try {
      const output = state.processSession?.execCommandForProcessControl
        ? await state.processSession.execCommandForProcessControl(
            state.sessionId,
            shellHelperArgs(script),
          )
        : await state.execInvoke(state.runContext, shellHelperInput(script), undefined);
      if (typeof output !== "string") return true;
      const exitCode = parseExecBannerExitCode(output);
      if (exitCode === 75) {
        state.identityValidated = true;
        return true;
      }
      return exitCode !== 0;
    } catch {
      return true;
    }
  }

  private async signalIdentity(state: ActiveShellSession, signal: "TERM" | "KILL"): Promise<void> {
    const script = state.identityValidated
      ? `command kill -${signal} "-${state.identity?.processGroupId ?? 0}" 2>/dev/null || exit 76`
      : identityGuardScript(
          state,
          `command kill -${signal} "-$__opengeni_pgid" 2>/dev/null || exit 76\nexit 0`,
          76,
        );
    try {
      if (state.processSession?.execCommandForProcessControl) {
        await state.processSession.execCommandForProcessControl(
          state.sessionId,
          shellHelperArgs(script),
        );
      } else {
        await state.execInvoke(state.runContext, shellHelperInput(script), undefined);
      }
    } catch {
      // Confirmation is performed by identityAlive(). A failed signal helper
      // never opens the fence; it is retried/escalated until the process is gone.
    }
  }
}
