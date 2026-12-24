import {
  sandboxComputePolicy,
  sandboxLifecycleTransitionWaitMs,
  sandboxPlanLimitForStanding,
  sandboxPlanLimits,
  settingsForSandboxPlanTier,
} from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import { rigProviderImageSourceImage } from "@opengeni/core";
import {
  type Database,
  acquireLease,
  commitWarmingToWarm,
  failWarmingToCold,
  markWarmLeaseInstanceLost,
  recordWarmingSandboxCreated,
  releaseLeaseHolder,
  resolveSandboxComputeStanding,
  sandboxOrganizationBoxLimitMessage,
  touchLeaseHolder,
} from "@opengeni/db";
import {
  type EstablishedSandboxSession,
  type TurnSandboxCommandArgs,
  type TurnSandboxCommandSession,
  createTurnToolCancellationController,
  establishSandboxSessionFromEnvelope,
  serializeEstablishedSandboxEnvelope,
  tagModalSandbox,
  terminateManagedSandboxSession,
  verifySandboxExecReadiness,
} from "@opengeni/runtime/sandbox";
import type { ControlActivityServices } from "../types";
import {
  RIG_VERIFICATION_HOLDER_TOUCH_INTERVAL_MS,
  RIG_VERIFICATION_OWNERS_DISABLED_MESSAGE,
  RIG_VERIFICATION_OWNER_TTL_MS,
  RIG_VERIFICATION_RELEASE_GRACE_MS,
  type RigVerificationActivityLifecycle,
  abortReason,
  cleanupWaitMs,
  settleWithin,
  throwIfAborted,
  waitForAbortable,
} from "./lifecycle";

export type SandboxLifecycleCommandRunner = (
  session: TurnSandboxCommandSession,
  args: TurnSandboxCommandArgs,
) => Promise<unknown>;

async function terminateThrowaway(established: EstablishedSandboxSession | null): Promise<boolean> {
  if (!established) return true;
  try {
    await terminateManagedSandboxSession(
      established.client,
      established.sessionState,
      established.session,
    );
    return true;
  } catch {
    return false;
  }
}

export type RigVerificationOwnershipDependencies = {
  acquire: typeof acquireLease;
  establish: typeof establishSandboxSessionFromEnvelope;
  recordCreated: typeof recordWarmingSandboxCreated;
  commitWarm: typeof commitWarmingToWarm;
  touchHolder: typeof touchLeaseHolder;
  releaseHolder: typeof releaseLeaseHolder;
  failWarming: typeof failWarmingToCold;
  markWarmLost: typeof markWarmLeaseInstanceLost;
  serialize: typeof serializeEstablishedSandboxEnvelope;
  tag: typeof tagModalSandbox;
  terminate: typeof terminateThrowaway;
  createCancellationController: typeof createTurnToolCancellationController;
  randomUUID: () => string;
};

const defaultOwnershipDependencies: RigVerificationOwnershipDependencies = {
  acquire: acquireLease,
  establish: establishSandboxSessionFromEnvelope,
  recordCreated: recordWarmingSandboxCreated,
  commitWarm: commitWarmingToWarm,
  touchHolder: touchLeaseHolder,
  releaseHolder: releaseLeaseHolder,
  failWarming: failWarmingToCold,
  markWarmLost: markWarmLeaseInstanceLost,
  serialize: serializeEstablishedSandboxEnvelope,
  tag: tagModalSandbox,
  terminate: terminateThrowaway,
  createCancellationController: createTurnToolCancellationController,
  randomUUID: () => crypto.randomUUID(),
};

export type RigVerificationSandboxRunContext = {
  signal: AbortSignal;
  commandRunner: SandboxLifecycleCommandRunner;
  ownership: {
    leaseId: string;
    leaseEpoch: number;
    workspaceGeneration: number;
    instanceId: string;
  };
};

/** The organization's plan, standing or fleet bounds left no sandbox for a
 * verification. The message is person-facing. */
export class RigVerificationComputeUnavailableError extends Error {
  readonly name = "RigVerificationComputeUnavailableError";
}

/**
 * Refuse a verification before any work when the organization's plan or
 * standing allows it no sandbox at all (a held or denied organization that
 * has not paid, including one restricted through its person). The lease
 * admission enforces the same bound again; a failed standing read admits
 * here and leaves the decision to it.
 */
export async function assertRigVerificationComputeAdmitted(
  db: Database,
  settings: ControlActivityServices["settings"],
  accountId: string,
  resolveStanding: typeof resolveSandboxComputeStanding = resolveSandboxComputeStanding,
): Promise<void> {
  if (settings.sandboxBackend === "selfhosted") return;
  const limits = sandboxPlanLimits(settings);
  const plans = { subscriptionPlansEnabled: settings.subscriptionPlansEnabled };
  let closed = false;
  try {
    const standing = await resolveStanding(db, { accountId, limits, ...plans });
    const limit = sandboxPlanLimitForStanding(limits, standing, plans);
    closed = limit.runningBoxesPerOrganization === 0;
  } catch {
    return;
  }
  if (closed) {
    throw new RigVerificationComputeUnavailableError(
      sandboxOrganizationBoxLimitMessage("closed", 0),
    );
  }
}

export class RigVerificationLeaseUnavailableError extends Error {
  readonly name = "RigVerificationLeaseUnavailableError";

  constructor(
    readonly sandboxGroupId: string,
    readonly role: "attached" | "blocked" | "rearmed" | "fenced",
  ) {
    super(
      `Sandbox Environment verification requires a new clean sandbox, but lease ${sandboxGroupId} was ${role}`,
    );
  }
}

/**
 * Run one verifier against one exactly attributed standalone sandbox.
 *
 * Every run owns a brand-new lease group. A verification must prove a clean
 * box, so it can never reuse an earlier run's lease: keying the lease by the
 * change, version or build request left a cold lease behind after the first
 * run, and every later verification of the same target then failed at once
 * as `rearmed`/`attached` instead of creating a fresh sandbox.
 *
 * Ordering is deliberate and source-of-truth safe:
 *   acquire spawner -> create callback -> warming instance record -> warm commit
 *   -> setup/checks. The canonical sandbox lease, not provider tags, is durable
 * ownership. Every exact create callback is retained before its DB write so an
 * ambiguous acknowledgement can still be terminated in finally. Provider
 * termination precedes clearing that exact durable pointer; when termination
 * fails the pointer is retained and the holder is released with a one-millisecond
 * drain grace so the normal reaper retries. Temporal cancellation first drains
 * every verifier command. Cleanup waits are bounded inside the server reserve;
 * lease expiry and the provider reaper remain the hard-worker-loss backstops.
 */
export async function runWithOwnedRigVerificationSandbox<T>(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    rigVersionId: string;
    sessionIdPrefix: string;
    lifecycle?: RigVerificationActivityLifecycle;
  },
  run: (
    established: EstablishedSandboxSession,
    context: RigVerificationSandboxRunContext,
  ) => Promise<T>,
  dependencies: RigVerificationOwnershipDependencies = defaultOwnershipDependencies,
): Promise<T> {
  // Phase B must remain inert throughout its code rollout. A disabled or
  // omitted flag rejects before establish() can invoke any provider create;
  // falling back to the legacy unowned verifier is never safe.
  if (!input.settings.rigVerificationLeaseOwnershipEnabled) {
    throw new Error(RIG_VERIFICATION_OWNERS_DISABLED_MESSAGE);
  }

  const holderId = `rig-verification:${dependencies.randomUUID()}`;
  const sandboxGroupId = dependencies.randomUUID();
  const fallbackController = new AbortController();
  const signal = input.lifecycle?.signal ?? fallbackController.signal;
  // Fired only when cleanup stops waiting for command quiescence: from then on
  // the controller's drain stops retrying instead of calling the provider
  // forever for a box this activity is about to terminate.
  const commandAbandonment = new AbortController();
  const commandController = dependencies.createCancellationController(signal, {
    abandonSignal: commandAbandonment.signal,
  });
  const commandRunner = commandController.runSandboxCommand.bind(commandController);
  let cleanupTarget: EstablishedSandboxSession | null = null;
  let acquired = false;
  let ownsWarmingEpoch = false;
  let expectedEpoch: number | null = null;
  let holderLivenessTimer: ReturnType<typeof setInterval> | null = null;
  let establishmentSettled = false;
  let establishmentPromise: Promise<EstablishedSandboxSession> | null = null;

  const warnCleanupTimeout = (operation: string, instanceId: string | null): void => {
    input.observability.warn("sandbox environment verifier: ownership cleanup timed out", {
      holderId,
      instanceId,
      operation,
      error:
        "cleanup did not settle inside the activity reserve; exact owner expiry and the global provider reaper are the bounded delayed backstop",
    });
  };

  const warnCleanupFailure = (
    operation: string,
    instanceId: string | null,
    error: unknown,
  ): void => {
    input.observability.warn("sandbox environment verifier: ownership cleanup failed", {
      holderId,
      instanceId,
      operation,
      error: errorMessage(error),
    });
  };

  const clearTerminatedLeasePointer = async (instanceId: string): Promise<void> => {
    if (expectedEpoch === null) return;
    const cleanupEpoch = expectedEpoch;
    // Exactly one transition can match. Running both covers a commit whose DB
    // acknowledgement was lost: expectedEpoch is still warming, while
    // expectedEpoch+1 is the only possible committed warm epoch.
    const results = await Promise.allSettled([
      Promise.resolve().then(() =>
        dependencies.markWarmLost(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          expectedEpoch: cleanupEpoch + 1,
          expectedInstanceId: instanceId,
        }),
      ),
      Promise.resolve().then(() =>
        dependencies.failWarming(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          expectedEpoch: cleanupEpoch,
        }),
      ),
    ]);
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        warnCleanupFailure(
          index === 0 ? "mark_warm_lost" : "fail_warming",
          instanceId,
          result.reason,
        );
      }
    }
  };

  const terminateAndClear = async (created: EstablishedSandboxSession): Promise<boolean> => {
    let terminated = false;
    try {
      terminated = await dependencies.terminate(created);
    } catch (error) {
      warnCleanupFailure("terminate", created.instanceId, error);
    }
    if (!terminated) {
      warnCleanupFailure(
        "terminate",
        created.instanceId,
        new Error("provider termination was not confirmed; durable lease cleanup remains pending"),
      );
      return false;
    }
    await clearTerminatedLeasePointer(created.instanceId);
    return true;
  };

  try {
    throwIfAborted(signal);
    const lease = await dependencies.acquire(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId,
      kind: "turn",
      holderId,
      subjectId: null,
      backend: input.settings.sandboxBackend,
      image: rigProviderImageSourceImage(input.settings, input.settings.sandboxBackend),
      rigVersionId: input.rigVersionId,
      leaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
      warmingLeaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(input.settings),
      waitSignal: signal,
      // A verification box is a box of the organization like any other: the
      // plan, standing and fleet bounds apply (a held or denied organization
      // gets none, Free shares its running boxes).
      computePolicy: sandboxComputePolicy(input.settings),
    });
    // The organization already runs as many boxes as its plan allows. No
    // holder exists and no box was created; the run fails with a clear
    // reason (verification is never retried in a loop).
    if (lease.role === "fenced" && lease.reason === "organization_sandbox_capacity") {
      throw new RigVerificationComputeUnavailableError(
        `Sandbox Environment verification needs a sandbox, and this organization already runs the ${
          lease.organizationBoxLimit ?? 0
        } its plan allows. Stop a running sandbox and verify again, or add credit or choose a paid plan.`,
      );
    }
    acquired = true;
    expectedEpoch = lease.lease.leaseEpoch;
    holderLivenessTimer = setInterval(() => {
      void dependencies
        .touchHolder(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          kind: "turn",
          holderId,
        })
        .catch(() => undefined);
    }, RIG_VERIFICATION_HOLDER_TOUCH_INTERVAL_MS);
    if ("unref" in holderLivenessTimer && typeof holderLivenessTimer.unref === "function") {
      holderLivenessTimer.unref();
    }
    if (lease.role !== "spawner") {
      throw new RigVerificationLeaseUnavailableError(sandboxGroupId, lease.role);
    }
    ownsWarmingEpoch = true;
    // A Free or unpaid organization's verification box gets the unpaid
    // resource ceilings, like its other boxes.
    const boxSettings = settingsForSandboxPlanTier(input.settings, lease.sandboxPlanTier, {
      paidHistory: lease.sandboxPaidHistory,
    });

    establishmentPromise = Promise.resolve().then(() =>
      dependencies.establish(boxSettings, null, {
        sessionId: `${input.sessionIdPrefix}-${holderId}`,
        recovery: "create-or-restore",
        admission: lease.createAdmission,
        environment: {},
        onSandboxCreated: async (created) => {
          // Retain the exact handle before the durable write. If registration
          // throws after commit, finally still has the provider identity.
          cleanupTarget = created;
          const resumeState =
            created.backendId === "modal" ? null : await dependencies.serialize(created);
          const recorded = await dependencies.recordCreated(input.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId,
            expectedEpoch: lease.lease.leaseEpoch,
            instanceId: created.instanceId,
            resumeBackendId: created.backendId,
            resumeState,
            leaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
            warmingLeaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
          });
          if (!recorded.recorded) {
            throw new RigVerificationLeaseUnavailableError(sandboxGroupId, "fenced");
          }

          if (created.backendId === "modal" && !signal.aborted) {
            try {
              await waitForAbortable(
                dependencies.tag(input.settings, created.instanceId, {
                  leaseId: lease.lease.id,
                  workspaceId: input.workspaceId,
                  sandboxGroupId,
                }),
                signal,
              );
            } catch (error) {
              if (!signal.aborted) {
                input.observability.warn(
                  "sandbox environment verifier: Modal ownership tag failed",
                  {
                    holderId,
                    instanceId: created.instanceId,
                    error: errorMessage(error),
                  },
                );
              }
            }
          }

          // Provider create is not abortable. If it returns after cancellation
          // won the outer race, the callback owns an independent exact cleanup
          // path before it throws and triggers the runtime's fail-closed delete.
          if (signal.aborted) {
            await terminateAndClear(created);
            throw abortReason(signal);
          }
        },
      }),
    );
    void establishmentPromise.then(
      () => {
        establishmentSettled = true;
      },
      () => {
        establishmentSettled = true;
      },
    );
    // The losing provider promise retains the callback above and a rejection
    // handler, so a late create can still deactivate/terminate without an
    // unhandled rejection after the activity has reported cancellation.
    void establishmentPromise.catch(() => undefined);
    const established = await waitForAbortable(establishmentPromise, signal);
    cleanupTarget = established;
    await waitForAbortable(verifySandboxExecReadiness(established), signal);
    const resumeState =
      established.backendId === "modal" ? null : await dependencies.serialize(established);
    const committed = await dependencies.commitWarm(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId,
      expectedEpoch: lease.lease.leaseEpoch,
      instanceId: established.instanceId,
      dataPlaneUrl: null,
      resumeBackendId: established.backendId,
      resumeState,
      leaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
    });
    if (!committed.committed || !committed.lease) {
      throw new RigVerificationLeaseUnavailableError(sandboxGroupId, "fenced");
    }
    const result = await run(established, {
      signal,
      commandRunner,
      ownership: {
        leaseId: committed.lease.id,
        leaseEpoch: committed.lease.leaseEpoch,
        workspaceGeneration: committed.lease.workspaceGeneration,
        instanceId: established.instanceId,
      },
    });
    throwIfAborted(signal);
    return result;
  } catch (error) {
    if (signal.aborted) throw abortReason(signal);
    throw error;
  } finally {
    if (signal.aborted && establishmentPromise && !establishmentSettled) {
      const lateEstablishment = await settleWithin(
        Promise.allSettled([establishmentPromise]),
        cleanupWaitMs(input.lifecycle),
      );
      if (lateEstablishment.status === "timed_out") {
        warnCleanupTimeout("establish_after_abort", cleanupTarget?.instanceId ?? null);
      }
    }

    if (holderLivenessTimer) {
      clearInterval(holderLivenessTimer);
      holderLivenessTimer = null;
    }

    // Physical command quiescence precedes provider teardown. If the provider
    // control plane itself hangs, bound the wait so termination still starts
    // inside the server reserve; terminating the throwaway box is then the
    // stronger final process fence.
    commandController.cancel(signal.aborted ? abortReason(signal) : new Error("Verifier complete"));
    const quiescence = commandController.waitForQuiescence();
    void quiescence.catch(() => undefined);
    const quiescenceResult = await settleWithin(quiescence, cleanupWaitMs(input.lifecycle));
    if (quiescenceResult.status === "timed_out") {
      // Terminating the throwaway box below is the final process fence. Stop
      // the drain first so it does not keep retrying against that box with
      // no owner left to wait for it.
      commandAbandonment.abort(
        new Error("rig verification stopped waiting for command quiescence"),
      );
      warnCleanupTimeout("command_quiescence", cleanupTarget?.instanceId ?? null);
    }

    const providerCleanup = Promise.resolve().then(async () => {
      if (!cleanupTarget) {
        // A provider create that rejects before onSandboxCreated leaves no box
        // pointer to terminate. Roll back only our exact warming epoch so the
        // next verification does not wait for the 20-minute death reaper. If a
        // non-abortable create returns after this transition, its callback is
        // fenced and the runtime's create-failure path terminates that box.
        if (ownsWarmingEpoch && expectedEpoch !== null) {
          await dependencies.failWarming(input.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId,
            expectedEpoch,
          });
        }
        return true;
      }
      return await terminateAndClear(cleanupTarget);
    });
    void providerCleanup.catch(() => undefined);
    const providerSettlement = await settleWithin(
      Promise.allSettled([providerCleanup]),
      cleanupWaitMs(input.lifecycle),
    );
    if (providerSettlement.status === "timed_out") {
      warnCleanupTimeout("terminate_and_clear", cleanupTarget?.instanceId ?? null);
    } else if (providerSettlement.value[0]?.status === "rejected") {
      warnCleanupFailure(
        "terminate_and_clear",
        cleanupTarget?.instanceId ?? null,
        providerSettlement.value[0].reason,
      );
    }

    // Release is independent from provider/DB cleanup. A failed direct
    // termination therefore leaves the exact pointer intact and immediately
    // makes the zero-holder lease eligible for the normal drain/reaper path.
    if (acquired) {
      const release = Promise.resolve().then(() =>
        dependencies.releaseHolder(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          kind: "turn",
          holderId,
          idleGraceMs: RIG_VERIFICATION_RELEASE_GRACE_MS,
        }),
      );
      void release.catch(() => undefined);
      const released = await settleWithin(
        Promise.allSettled([release]),
        cleanupWaitMs(input.lifecycle),
      );
      if (released.status === "timed_out") {
        warnCleanupTimeout("release_holder", cleanupTarget?.instanceId ?? null);
      } else if (released.value[0]?.status === "rejected") {
        warnCleanupFailure(
          "release_holder",
          cleanupTarget?.instanceId ?? null,
          released.value[0].reason,
        );
      }
    }
    // Cancellation may be delivered by a heartbeat while finally is already
    // draining. WAIT_CANCELLATION_COMPLETED must observe cancellation only
    // after cleanup, but it must not turn that late cancellation into success.
    throwIfAborted(signal);
  }
}
