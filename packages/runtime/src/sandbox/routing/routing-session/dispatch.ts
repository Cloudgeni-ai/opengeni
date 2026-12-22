import { isDeepStrictEqual } from "node:util";
import { ChannelAPartialMutationError } from "../../channel-a/errors";
import { isCallerPathRejection, isReadOnlyPathProbeMiss } from "../../operation-purpose";
import {
  ProviderCommandStartOutcomeUnknownError,
  ProviderCommandStartRejectedError,
  withCommandSupervisionReady,
  withProviderCommandHandle,
  withSupervisedLaunchReservation,
} from "../../provider-command-session";
import {
  ModalCommandStartNotDispatchedError,
  ModalCommandStartPreDispatchUnavailableError,
} from "../../providers/modal-command-router-wire";
import { SynchronousCommandOutcomeUnknownError } from "../../synchronous-command";
import { noteRoutedCallRouteResolved } from "../routed-call-scope";
import {
  RoutingBackendRecoveryRequiredError,
  RoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
  openMutationAdmission,
} from "./errors";
import { assertNoCaughtMutationOutputRejection } from "./mutation-outcomes";
import {
  type EarlyProviderCallAdmission,
  type RoutingSandboxFirstOperationTiming,
  type RoutingSandboxPhaseOutcome,
  type RoutingSandboxWaitObservation,
  recordFirstOperationPhase,
} from "./observations";
import {
  type PendingParentPromotion,
  type RetainedProcessIntent,
  providerSessionIdFromResult,
  retainedProcessIntentFields,
} from "./retained-process-records";
import { RoutingRetainedProcesses } from "./retained-processes";
import { isFenceError } from "./routes";
import type {
  ActivePointer,
  ResolvedActiveBackend,
  RoutableBackendSession,
  RoutingRetainedProcess,
} from "./types";

/** Runs one operation on the resolved machine, again after a move or a lost machine when that is safe. @internal */
export class RoutingDispatch extends RoutingRetainedProcesses {
  /**
   * Dispatch an op to the currently-active backend, retrying on a stale-epoch
   * fence. The sequence per attempt:
   *   1. re-read the pointer + resolve the active backend (cached by epoch),
   *   2. run `fn(activeSession)`,
   *   3. on a FENCE error (the pointer moved under us / the backend rejected a
   *      stale epoch), INVALIDATE the cache and retry against the re-resolved
   *      active sandbox — up to `maxFenceRetries`.
   * A non-fence error propagates immediately (it is a real op failure, not a swap
   * race).
   */
  protected async dispatch<T>(
    op: string,
    mutatesWorkspace: boolean,
    fn: (session: RoutableBackendSession, backend: ResolvedActiveBackend) => Promise<T>,
    supervisionEligible = false,
    onMutationAdmissionRefused?: (error: unknown) => void,
    pinnedBackend?: ResolvedActiveBackend,
    retainedProcessIntent?: RetainedProcessIntent,
  ): Promise<T> {
    return await this.observeRoutedOperation(op, pinnedBackend?.kind, async (timing) => {
      const dispatchOnce = async (): Promise<T> =>
        await this.withEarlyProviderCallAdmission(
          mutatesWorkspace ? op : null,
          async (earlyAdmission) =>
            await this.dispatchObserved(
              op,
              mutatesWorkspace,
              fn,
              supervisionEligible,
              onMutationAdmissionRefused,
              pinnedBackend,
              retainedProcessIntent,
              earlyAdmission,
              timing,
            ),
        );
      const track = mutatesWorkspace ? this.deps.trackWorkspaceMutation : undefined;
      return track ? await track(dispatchOnce) : await dispatchOnce();
    });
  }

  private async dispatchObserved<T>(
    op: string,
    mutatesWorkspace: boolean,
    fn: (session: RoutableBackendSession, backend: ResolvedActiveBackend) => Promise<T>,
    supervisionEligible = false,
    onMutationAdmissionRefused?: (error: unknown) => void,
    pinnedBackend?: ResolvedActiveBackend,
    retainedProcessIntent?: RetainedProcessIntent,
    earlyAdmission?: EarlyProviderCallAdmission,
    routedTiming?: RoutingSandboxFirstOperationTiming,
  ): Promise<T> {
    const firstOperationObserver = this.deps.onFirstOperation;
    if (this.firstOperationClaimed || !firstOperationObserver) {
      return await this.dispatchWithRetries(
        op,
        mutatesWorkspace,
        fn,
        routedTiming,
        supervisionEligible,
        onMutationAdmissionRefused,
        pinnedBackend,
        retainedProcessIntent,
        earlyAdmission,
      );
    }
    this.firstOperationClaimed = true;
    const startedAt = performance.now();
    // The first operation's phases are also the routed observation's.
    const timing: RoutingSandboxFirstOperationTiming = routedTiming ?? { phases: {} };
    let outcome: RoutingSandboxPhaseOutcome = "failed";
    try {
      const result = await this.dispatchWithRetries(
        op,
        mutatesWorkspace,
        fn,
        timing,
        supervisionEligible,
        onMutationAdmissionRefused,
        pinnedBackend,
        retainedProcessIntent,
        earlyAdmission,
      );
      outcome = "completed";
      return result;
    } catch (error) {
      if (isReadOnlyPathProbeMiss(op, error) || isCallerPathRejection(op, error)) {
        outcome = "completed";
      }
      throw error;
    } finally {
      try {
        firstOperationObserver({
          op,
          outcome,
          durationMs: Math.max(0, performance.now() - startedAt),
          phases: timing.phases,
        });
      } catch {
        // Diagnostics never participate in routing or settlement authority.
      }
    }
  }

  /** Classify loss on the copied backend, including read-only preflight. This
   * path never admits work or retries the failed operation on a new route. */
  private async throwProviderError(
    op: string,
    backend: ResolvedActiveBackend,
    error: unknown,
  ): Promise<never> {
    if (!isFenceError(error) && backend.sandboxId === null && this.deps.onDefaultBackendError) {
      const loss = await this.deps.onDefaultBackendError({
        op,
        error,
        kind: backend.kind,
        backend,
      });
      if (loss) {
        this.invalidate(backend);
        throw new RoutingBackendRecoveryRequiredError(op, loss.leaseEpoch, loss.recovery);
      }
    }
    throw error;
  }

  private async dispatchWithRetries<T>(
    op: string,
    mutatesWorkspace: boolean,
    fn: (session: RoutableBackendSession, backend: ResolvedActiveBackend) => Promise<T>,
    firstOperationTiming?: RoutingSandboxFirstOperationTiming,
    supervisionEligible = false,
    onMutationAdmissionRefused?: (error: unknown) => void,
    pinnedBackend?: ResolvedActiveBackend,
    retainedProcessIntent?: RetainedProcessIntent,
    earlyAdmission?: EarlyProviderCallAdmission,
  ): Promise<T> {
    let attempt = 0;
    let lastError: unknown;
    while (attempt <= this.maxFenceRetries) {
      assertNoCaughtMutationOutputRejection();
      const resolutionStartedAt = performance.now();
      let resolutionOutcome: RoutingSandboxPhaseOutcome = "failed";
      let backend: ResolvedActiveBackend;
      try {
        backend = pinnedBackend ?? (await this.resolve());
        noteRoutedCallRouteResolved();
        resolutionOutcome = "completed";
        if (firstOperationTiming) firstOperationTiming.backend = backend.kind;
      } finally {
        recordFirstOperationPhase(
          firstOperationTiming,
          "resolution",
          performance.now() - resolutionStartedAt,
          resolutionOutcome,
        );
      }
      // Admission failures are NOT provider fence errors and must never enter
      // the retry/rebind loop. If this exact route cannot advance its durable
      // mutation generation, fail before the provider sees the operation.
      const supervisionReady =
        supervisionEligible &&
        backend.kind === "modal" &&
        ((await this.deps.providerSupervisionReady?.()) ?? false);
      let verifiedSupervision: { sandboxId: string; taskId: string } | undefined;
      if (supervisionReady) {
        if (
          !backend.session.verifyCommandSupervisionCapability ||
          !this.deps.afterMutation ||
          !this.deps.providerCommandPersistence
        )
          throw new Error(
            "Supervised command requires exact-instance verification and durable reservation wiring",
          );
        try {
          const verify = backend.session.verifyCommandSupervisionCapability;
          verifiedSupervision = await this.withProviderCallAdmission(
            "verifyCommandSupervisionCapability",
            async () => await verify.call(backend.session),
          );
        } catch (error) {
          // A missing helper is merely an incompatible instance. Only the
          // existing sandbox-scoped classifier may retire a missing provider.
          return await this.throwProviderError(op, backend, error);
        }
        if (
          backend.providerInstanceId &&
          verifiedSupervision.sandboxId !== backend.providerInstanceId
        )
          throw new Error("Supervision capability does not match the admitted provider instance");
      }
      let admission: unknown;
      let reservedProcess: RoutingRetainedProcess | undefined;
      if (mutatesWorkspace && this.deps.beforeMutation) {
        const admissionStartedAt = performance.now();
        let admissionWaitMs = 0;
        let admissionOutcome: RoutingSandboxPhaseOutcome = "failed";
        try {
          admission = await this.deps.beforeMutation({
            op,
            backend,
            onCaptureWait: (observation: RoutingSandboxWaitObservation) => {
              admissionWaitMs += Math.max(0, observation.durationMs);
              recordFirstOperationPhase(
                firstOperationTiming,
                "snapshotWait",
                observation.durationMs,
                observation.outcome,
              );
              this.observeCaptureWait(op, backend, "admission", observation);
            },
          });
          admissionOutcome = "completed";
        } catch (error) {
          // Only this boundary knows that the command never reached provider
          // dispatch. Keep proof local to this call and preserve the original
          // error's identity/type for every existing admission-fence consumer.
          try {
            onMutationAdmissionRefused?.(error);
          } catch {
            // A caller's proof observer cannot change admission or its error.
          }
          throw error;
        } finally {
          recordFirstOperationPhase(
            firstOperationTiming,
            "mutationAdmission",
            Math.max(0, performance.now() - admissionStartedAt - admissionWaitMs),
            admissionOutcome,
          );
        }
      }
      let result: T;
      try {
        const providerStartedAt = performance.now();
        let providerWaitMs = 0;
        let providerOutcome: RoutingSandboxPhaseOutcome = "failed";
        try {
          result = await this.invokeProviderOperation(
            op,
            backend,
            () =>
              withProviderCommandHandle(this.deps.providerCommandHandle?.(admission), () =>
                withCommandSupervisionReady(supervisionReady, () =>
                  withSupervisedLaunchReservation(
                    {
                      reserve: async (command) => {
                        const handle = this.deps.providerCommandHandle?.(admission);
                        if (!supervisionReady || !handle || reservedProcess || !command.supervision)
                          throw new Error("Invalid supervised launch reservation");
                        if (
                          command.sandboxId !== verifiedSupervision?.sandboxId ||
                          command.taskId !== verifiedSupervision.taskId
                        )
                          throw new Error(
                            "Modal task changed after supervision capability verification",
                          );
                        const process = {
                          id: crypto.randomUUID(),
                          providerSessionId: handle,
                          providerCommand: command,
                        };
                        reservedProcess = process;
                        const reservationResult = await this.deps.afterMutation!({
                          op,
                          backend,
                          admission,
                          outcome: "resolved",
                          retainedProcess: process,
                          ...retainedProcessIntentFields(retainedProcessIntent),
                        });
                        // Even a durable-but-authority-rejected reservation must
                        // never dispatch user work. Its exact row remains recoverable.
                        if (reservationResult)
                          throw new RoutingMutationOutcomeUnknownError(
                            op,
                            "Supervised launch reservation lost authority before dispatch",
                            { retainedProcess: process },
                          );
                        const persisted =
                          await this.deps.providerCommandPersistence!(process).load();
                        if (!persisted || !isDeepStrictEqual(persisted, command))
                          throw new Error(
                            "Supervised launch reservation did not retain the exact invocation",
                          );
                        const record = this.registerRetainedProcess(process, backend);
                        if (retainedProcessIntent)
                          record.retainedProcessIntent = retainedProcessIntent;
                        record.durable = true;
                      },
                    },
                    () =>
                      mutatesWorkspace && this.deps.beforeMutation
                        ? openMutationAdmission.run(true, () => fn(backend.session, backend))
                        : fn(backend.session, backend),
                  ),
                ),
              ),
            (observation) => {
              providerWaitMs += Math.max(0, observation.durationMs);
              recordFirstOperationPhase(
                firstOperationTiming,
                "snapshotWait",
                observation.durationMs,
                observation.outcome,
              );
              this.observeCaptureWait(op, backend, "provider", observation);
            },
            earlyAdmission?.take(),
          );
          providerOutcome = "completed";
        } catch (error) {
          if (isReadOnlyPathProbeMiss(op, error) || isCallerPathRejection(op, error)) {
            providerOutcome = "completed";
          }
          throw error;
        } finally {
          recordFirstOperationPhase(
            firstOperationTiming,
            "providerOperation",
            Math.max(0, performance.now() - providerStartedAt - providerWaitMs),
            providerOutcome,
          );
        }
      } catch (error) {
        // Composite imports retain each physical shell under a fresh child
        // admission. Their enclosing callback has stopped, but that child is
        // still the writer. Close only the enclosing fence, never its process.
        const child =
          op !== "exec" && op !== "execCommand"
            ? error instanceof RoutingMutationOutcomeUnknownError
              ? error.retainedProcess
              : error instanceof SynchronousCommandOutcomeUnknownError && error.sessionId !== null
                ? this.retainedProcesses.get(error.sessionId)?.process
                : undefined
            : undefined;
        if (mutatesWorkspace && child) {
          const childRecord = this.retainedProcesses.get(child.providerSessionId);
          const childIntent = childRecord?.retainedProcessIntent;
          try {
            await this.deps.afterMutation?.({
              op,
              backend,
              admission,
              outcome: "resolved",
              ...retainedProcessIntentFields(childIntent),
            });
          } catch (cause) {
            throw new RoutingMutationOutcomeUnknownError(
              op,
              "Composite execution remains unknown; its original child command and enclosing settlement remain retained",
              { cause, retainedProcess: child },
            );
          }
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Composite execution completion is pending or unknown; its original child command remains retained and was not replayed",
            { cause: error, retainedProcess: child },
          );
        }
        if (
          !reservedProcess &&
          error instanceof ProviderCommandStartOutcomeUnknownError &&
          mutatesWorkspace &&
          this.deps.afterMutation
        ) {
          const handle = this.deps.providerCommandHandle?.(admission);
          if (!handle) throw error;
          const process: RoutingRetainedProcess = {
            id: crypto.randomUUID(),
            providerSessionId: handle,
            providerCommand: error.command,
          };
          const record = this.registerRetainedProcess(process, backend);
          if (retainedProcessIntent) record.retainedProcessIntent = retainedProcessIntent;
          const settlement: PendingParentPromotion = {
            op,
            backend,
            admission,
            outcome: "outcome_unknown",
            retainedProcess: process,
            ...retainedProcessIntentFields(retainedProcessIntent),
          };
          record.pendingParentPromotion = settlement;
          try {
            const rejected = await this.deps.afterMutation(settlement);
            if (rejected) this.confirmDurableRejectedPromotion(record, rejected);
            else record.durable = true;
            record.pendingParentPromotion = null;
          } catch (cause) {
            throw new RoutingMutationOutcomeUnknownError(
              op,
              "Command Start outcome is unknown and exact invocation promotion remains unresolved; it was not replayed",
              { cause: new AggregateError([error, cause]), retainedProcess: process },
            );
          }
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Command Start outcome is unknown; its exact invocation is retained and was not replayed",
            { cause: error, retainedProcess: process },
          );
        }
        if (reservedProcess) {
          if (
            (error instanceof ProviderCommandStartRejectedError ||
              error instanceof ModalCommandStartNotDispatchedError ||
              error instanceof ModalCommandStartPreDispatchUnavailableError) &&
            reservedProcess.providerCommand?.kind === "modal-router-v1"
          ) {
            const persistence = this.deps.providerCommandPersistence?.(reservedProcess);
            if (persistence?.rejectSupervisedLaunch) {
              try {
                await persistence.rejectSupervisedLaunch(reservedProcess.providerCommand);
              } catch (cause) {
                throw new RoutingMutationOutcomeUnknownError(
                  op,
                  "Never-started provider call could not settle its exact reservation",
                  { cause, retainedProcess: reservedProcess },
                );
              }
              this.retainedProcesses.delete(reservedProcess.providerSessionId);
              throw error;
            }
          }
          // A retained pre-dispatch identity is never erased or converted into
          // ordinary rejected-admission settlement. Reconciliation owns it.
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Reserved supervised launch did not return; exact invocation retained and not replayed",
            { cause: error, retainedProcess: reservedProcess },
          );
        }
        const partialMutation = error instanceof ChannelAPartialMutationError;
        if (mutatesWorkspace && this.deps.afterMutation) {
          const settlementStartedAt = performance.now();
          let settlementOutcome: RoutingSandboxPhaseOutcome = "failed";
          try {
            await this.deps.afterMutation({
              op,
              backend,
              admission,
              outcome: partialMutation ? "resolved" : "rejected",
              ...retainedProcessIntentFields(retainedProcessIntent),
            });
            settlementOutcome = "completed";
          } catch (settlementError) {
            this.invalidate(backend);
            throw new RoutingMutationOutcomeUnknownError(
              op,
              partialMutation
                ? `Mutating sandbox operation "${op}" partially applied at the provider but lost its durable physical settlement; its outcome is unknown and it was not replayed`
                : `Mutating sandbox operation "${op}" rejected at the provider but lost its durable physical settlement; its outcome is unknown and it was not replayed`,
              { cause: settlementError },
            );
          } finally {
            recordFirstOperationPhase(
              firstOperationTiming,
              "mutationSettlement",
              performance.now() - settlementStartedAt,
              settlementOutcome,
            );
          }
        }
        if (partialMutation) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" partially applied before a later batch item failed; the complete operation was not replayed`,
            { cause: error },
          );
        }
        if (!isFenceError(error)) {
          return await this.throwProviderError(op, backend, error);
        }
        this.invalidate(backend);
        if (mutatesWorkspace) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" was fenced after provider admission; its outcome is unknown and it was not replayed`,
            { cause: error },
          );
        }
        // Stale-epoch fence: the active pointer moved mid-op. Drop the cache so
        // the next resolve re-reads the NEW pointer and the op lands on the new
        // active sandbox (the fenced-retry role). Bounded by maxFenceRetries.
        if (pinnedBackend) throw error;
        lastError = error;
        attempt += 1;
        continue;
      }

      const yieldedSessionId =
        mutatesWorkspace && (op === "exec" || op === "execCommand")
          ? providerSessionIdFromResult(result)
          : null;
      const providerCommand =
        yieldedSessionId === null ? null : backend.session.getProviderCommand?.(yieldedSessionId);
      const retainedProcess =
        reservedProcess ??
        (yieldedSessionId === null
          ? undefined
          : {
              id: crypto.randomUUID(),
              providerSessionId: yieldedSessionId,
              ...(providerCommand ? { providerCommand } : {}),
            });
      const retainedRecord = retainedProcess
        ? reservedProcess
          ? this.retainedProcess(reservedProcess.providerSessionId)
          : this.registerRetainedProcess(retainedProcess, backend)
        : null;
      if (retainedRecord && retainedProcessIntent)
        retainedRecord.retainedProcessIntent = retainedProcessIntent;

      if (mutatesWorkspace && this.deps.afterMutation && !reservedProcess) {
        const settlement: PendingParentPromotion = {
          op,
          backend,
          admission,
          outcome: "resolved",
          result,
          ...(retainedProcess ? { retainedProcess } : {}),
          ...retainedProcessIntentFields(retainedProcessIntent),
        };
        const settlementStartedAt = performance.now();
        let settlementOutcome: RoutingSandboxPhaseOutcome = "failed";
        try {
          const settlementResult = await this.deps.afterMutation(settlement);
          settlementOutcome = "completed";
          if (retainedRecord && settlementResult) {
            this.confirmDurableRejectedPromotion(retainedRecord, settlementResult);
            this.invalidate(backend);
            throw new RoutingMutationOutcomeUnknownError(
              op,
              `Mutating sandbox operation "${op}" yielded provider session ${retainedRecord.process.providerSessionId}; durable promotion succeeded but stale authority rejected its output, and the operation was not replayed`,
              { retainedProcess: retainedRecord.process },
            );
          }
          if (retainedRecord) retainedRecord.durable = true;
        } catch (error) {
          if (isRoutingMutationOutputRejectedError(error) && !retainedRecord) {
            this.invalidate(backend);
            throw error;
          }
          if (
            error instanceof RoutingMutationOutcomeUnknownError &&
            error.retainedProcess !== null
          ) {
            throw error;
          }
          if (retainedRecord) retainedRecord.pendingParentPromotion = settlement;
          this.invalidate(backend);
          throw new RoutingMutationOutcomeUnknownError(
            op,
            retainedRecord
              ? `Mutating sandbox operation "${op}" yielded provider session ${retainedRecord.process.providerSessionId} but lost durable process promotion; exact-backend tracking remains and the operation was not replayed`
              : `Mutating sandbox operation "${op}" returned from the provider but lost its durable route settlement; its outcome is unknown and it was not replayed`,
            {
              cause: error,
              // Promotion is not yet durable, so the rejected provider output
              // must not reach the caller. The locator is nevertheless bound
              // to this proxy's exact backend and pending parent promotion.
              // Hand it to turn finalization so process-control can retry that
              // same promotion and drain the already-running process without
              // replaying the workspace mutation.
              ...(retainedRecord ? { retainedProcess: retainedRecord.process } : {}),
            },
          );
        } finally {
          recordFirstOperationPhase(
            firstOperationTiming,
            "mutationSettlement",
            performance.now() - settlementStartedAt,
            settlementOutcome,
          );
        }
      }

      // Durable process promotion validated this exact route under the same
      // transaction that retained the parent admission. Later pointer movement
      // cannot invalidate or redirect that process, so return its locator and
      // let process-aware methods use the copied backend identity.
      if (retainedRecord) {
        await this.captureRetainedOutput(retainedRecord, result);
        try {
          await backend.session.releaseSupervisedCommand?.(
            retainedRecord.process.providerSessionId,
          );
        } catch (cause) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Supervisor release is unresolved after durable retention; the exact command remains tracked and was not replayed",
            { cause, retainedProcess: retainedRecord.process },
          );
        }
        return result;
      }

      // Reject output produced by a route that changed while the provider call
      // was in flight. Reads can safely retry on the new route. Mutations cannot:
      // their provider effect may already have happened on the old route.
      let current: ActivePointer;
      try {
        current = await this.deps.readPointer();
      } catch (error) {
        if (mutatesWorkspace) {
          this.invalidate(backend);
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" returned from the provider but its route could not be revalidated; its outcome is unknown and it was not replayed`,
            { cause: error },
          );
        }
        throw error;
      }
      if (
        current.activeEpoch !== backend.activeEpoch ||
        current.activeSandboxId !== backend.sandboxId
      ) {
        this.invalidate(backend);
        if (mutatesWorkspace) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" completed on a superseded route; its output was rejected and it was not replayed`,
          );
        }
        lastError = new Error(`sandbox route changed while "${op}" was in flight`);
        attempt += 1;
        continue;
      }
      return result;
    }
    // Exhausted retries against a relentless swap-storm: surface the fence so the
    // caller (turn) backs off — never loop forever.
    throw lastError ?? new Error(`routing op "${op}" exhausted fence retries`);
  }
}
