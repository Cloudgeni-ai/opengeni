import { type Settings, sandboxProviderMaxRemainingLifetimeMs } from "@opengeni/config";
import { isRetiredSandboxBackend } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { backgroundCommandWakeSender } from "@opengeni/core";
import {
  type SandboxRetainedProcess,
  bindRetainedProcessProviderIdentity,
  claimTerminalRetainedProcesses,
  deferRetainedProcessReconciliation,
  markWarmLeaseInstanceLost,
  readLease,
  recordRetainedProcessReconciliationProof,
  recoverManagedSessionBackgroundCommand,
  retainedProcessReconciliationProof,
  retainedProcessSettlementIdentity,
  retainedProviderCommandPersistence,
  settleRetainedProcess,
  signalBackgroundCommandWakes,
} from "@opengeni/db";
import { requestRetainedProcessDeadlineCancellation } from "@opengeni/db/retained-provider-commands";
import { getStoppingManagedCommandProcessGroupMarker } from "@opengeni/db/session-background-commands";
import { appendSessionCommandOutput } from "@opengeni/db/session-command-output";
import { isExecSessionLostBanner, stripExecBanner } from "@opengeni/runtime/sandbox";
import {
  type RetainedProcessReconciliationOutcome,
  recordRetainedProcessReconciliation,
} from "../../observability-metrics/retained-processes";
import {
  warnRetainedProcessObservationFailure,
  warnRetainedProcessProofFailure,
  warnRetainedProcessSettlementFailure,
} from "../../retained-process-diagnostics";
import { retainedProcessDeadlineRetryMs } from "../../retained-process-retry";
import { publishDurableSessionEvents } from "../../session-event-fanout";
import type { ControlActivityServices as ActivityServices } from "../types";
import { retiredBoxMayStillRunWriters } from "./drain-box";
import {
  RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS,
  RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS,
  RETAINED_PROCESS_OUTPUT_DRAIN_SWEEP_BUDGET_MS,
  RETAINED_PROCESS_RECONCILIATION_CLAIM_TTL_MS,
  RETAINED_PROCESS_RECONCILIATION_LIMIT,
} from "./limits";
import { RETAINED_PROCESS_PROBE_TIMEOUT, withRetainedProcessProbeTimeout } from "./probe-session";
import { wakeSignalWarning } from "./sweep-support";
import type {
  HistoricalModalSandboxLifecycleProbeFn,
  RetainedProcessDrainBudget,
  RetainedProcessProbeFn,
  RetainedProcessProbeResult,
} from "./types";
import { workspaceTransferSaveSettler } from "./workspace-transfers";

export async function reconcileTerminalRetainedProcesses(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  probe: RetainedProcessProbeFn,
  inspectHistoricalModalSandbox: HistoricalModalSandboxLifecycleProbeFn,
  bus: ActivityServices["bus"],
  wakeSessionWorkflow?: ActivityServices["wakeSessionWorkflow"],
): Promise<void> {
  const claimId = crypto.randomUUID();
  let claims: Awaited<ReturnType<typeof claimTerminalRetainedProcesses>>;
  try {
    claims = await claimTerminalRetainedProcesses(db, {
      claimId,
      limit: RETAINED_PROCESS_RECONCILIATION_LIMIT,
      claimTtlMs: RETAINED_PROCESS_RECONCILIATION_CLAIM_TTL_MS,
    });
  } catch (error) {
    recordRetainedProcessReconciliation(observability, "claim_failed");
    observability.warn("sandbox reaper: retained-process claim failed", {
      error: errorMessage(error),
    });
    return;
  }

  const drainBudget: RetainedProcessDrainBudget = {
    until: Date.now() + RETAINED_PROCESS_OUTPUT_DRAIN_SWEEP_BUDGET_MS,
  };
  // Boxes already retired as lost in this batch: their other commands were
  // settled by that same transaction and need no probe of their own.
  const lostBoxes = new Set<string>();
  for (const claim of claims) {
    let process = claim.process;
    if (lostBoxes.has(`${process.leaseId}:${process.leaseEpoch}:${process.providerInstanceId}`))
      continue;
    const expected = retainedProcessSettlementIdentity(process);
    let proof = retainedProcessReconciliationProof(process);
    // The exact current box itself answered NotFound to this probe: that is
    // loss proof for the whole box, not just this command.
    let wholeBoxGone = false;
    const processScope = {
      accountId: process.accountId,
      workspaceId: process.workspaceId,
      sessionId: process.sessionId,
      processId: process.id,
    };
    // Recover a yield whose observation failed before normal receipt adoption.
    // Do this before provider I/O: an unavailable observer must not fence every
    // subsequent turn. Physical retention and unknown outcome stay unchanged.
    if (
      process.ownerActorKind === "turn" &&
      process.providerBackend === "modal" &&
      !proof &&
      !claim.ownerState.startsWith("background_")
    ) {
      try {
        const command = await recoverManagedSessionBackgroundCommand(db, {
          ...processScope,
          expected,
          reconciliationClaimId: claim.claimId,
        });
        if (command) {
          claim.ownerState = `background_${command.state}`;
          recordRetainedProcessReconciliation(observability, "background_recovered");
        }
      } catch (error) {
        observability.warn("sandbox reaper: retained-command background recovery failed", {
          processId: process.id,
          error: errorMessage(error),
        });
      }
    }
    const storedCommandPersistence = retainedProviderCommandPersistence(
      db,
      processScope,
      bus ? (events) => bus.publish(process.workspaceId, process.sessionId, events) : undefined,
    );
    const commandPersistence = {
      ...storedCommandPersistence,
      requestCancellation: async (reason: "provider_deadline" | "explicit_stop") => {
        if (reason === "provider_deadline") {
          await requestRetainedProcessDeadlineCancellation(db, processScope);
          if (!(await storedCommandPersistence.cancellationRequested()))
            throw new Error(
              "Supervised deadline cancellation no longer owns its original rotating lease",
            );
        } else await storedCommandPersistence.requestCancellation(reason);
      },
    };
    if (proof && process.providerBackend === "modal") {
      try {
        const command = await commandPersistence.load();
        if (
          command?.kind === "modal-router-v1" &&
          command.supervision &&
          (!(await commandPersistence.loadSupervisionReceipt()) ||
            ![command.streams.stdout, command.streams.stderr].every(
              (stream) => stream.eof && stream.exitCode === 0,
            ))
        )
          proof = null;
      } catch {
        // An earlier terminal observation cannot make missing control/output
        // proof unreachable. Reprobe the original binding; DB remains the gate.
        proof = null;
      }
    }
    if (!proof) {
      let observation: RetainedProcessProbeResult | null = null;

      // Legacy rows created before provider bindings existed are adoptable only
      // when the exact historical sandbox resolves in the configured Modal
      // namespace. NotFound is ambiguous here: it can mean either deletion or
      // credential rotation, so it never creates ownership or loss proof.
      if (
        process.providerBackend === "modal" &&
        process.routeTargetId === null &&
        !process.providerBindingKey
      ) {
        try {
          const lifecycle = await withRetainedProcessProbeTimeout(
            inspectHistoricalModalSandbox(settings, process.providerInstanceId, null),
          );
          if (lifecycle.status === "not_found") {
            observation = {
              status: "deferred",
              reason: "provider_binding_missing",
            };
          } else {
            process = await bindRetainedProcessProviderIdentity(db, {
              accountId: process.accountId,
              workspaceId: process.workspaceId,
              sessionId: process.sessionId,
              processId: process.id,
              expected,
              claimId: claim.claimId,
              providerBindingKey: lifecycle.providerBindingKey,
              providerBinding: lifecycle.providerBinding,
            });
            recordRetainedProcessReconciliation(observability, "provider_binding_adopted");
            if (lifecycle.status === "terminated") {
              observation = {
                status: "proved",
                proof: {
                  outcome: "lost",
                  exitCode: null,
                  reason: "provider_instance_terminated",
                },
              };
            }
          }
        } catch (error) {
          observation = {
            status: "deferred",
            reason:
              error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
          };
        }
      }

      if (
        observation?.status === "deferred" &&
        process.providerBackend === "modal" &&
        !process.providerBindingKey &&
        !process.deadlineCancellationRequestedAt
      ) {
        // An unbound historical command cannot be signalled safely. Still
        // record deadline intent when its lease matches: a failed observer
        // must not block capture until the provider expires.
        try {
          await requestRetainedProcessDeadlineCancellation(db, processScope);
        } catch (error) {
          observability.warn("sandbox reaper: legacy deadline cancellation intent failed", {
            processId: process.id,
            error: errorMessage(error),
          });
        }
      }

      if (observation === null) {
        const lease = await readLease(db, process.workspaceId, process.sandboxGroupId).catch(
          () => null,
        );
        const currentLeaseIdentityMatches =
          Boolean(lease) &&
          lease!.id === process.leaseId &&
          lease!.leaseEpoch === process.leaseEpoch &&
          lease!.backend === process.providerBackend &&
          lease!.instanceId === process.providerInstanceId &&
          process.routeTargetId === null;
        if (!currentLeaseIdentityMatches) {
          // The lease may already be cold or belong to a successor. Its current
          // resume envelope cannot interrogate the historical process, but a
          // bound process can safely inspect the exact old Modal sandbox id.
          if (process.providerBackend !== "modal" || process.routeTargetId !== null) {
            observation = { status: "deferred", reason: "identity_mismatch" };
          } else {
            try {
              const lifecycle = await withRetainedProcessProbeTimeout(
                inspectHistoricalModalSandbox(
                  settings,
                  process.providerInstanceId,
                  process.providerBindingKey,
                ),
              );
              observation =
                lifecycle.status === "not_found"
                  ? {
                      status: "proved",
                      proof: {
                        outcome: "lost",
                        exitCode: null,
                        reason: "provider_instance_not_found",
                      },
                    }
                  : lifecycle.status === "terminated"
                    ? {
                        status: "proved",
                        proof: {
                          outcome: "lost",
                          exitCode: null,
                          reason: "provider_instance_terminated",
                        },
                      }
                    : { status: "deferred", reason: "identity_mismatch" };
            } catch (error) {
              observation = {
                status: "deferred",
                reason:
                  error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
              };
            }
          }
        } else if (isRetiredSandboxBackend(process.providerBackend)) {
          // Nothing can reach a box on a removed backend. Its command is lost
          // with the box once the box can no longer be running.
          try {
            const retired = await retiredBoxMayStillRunWriters(db, settings, {
              accountId: process.accountId,
              workspaceId: process.workspaceId,
              sandboxGroupId: process.sandboxGroupId,
              leaseEpoch: process.leaseEpoch,
              instanceId: process.providerInstanceId,
              backend: process.providerBackend,
            });
            wholeBoxGone = !retired.mayStillRun;
            observation = retired.mayStillRun
              ? { status: "deferred", reason: "provider_running" }
              : {
                  status: "proved",
                  proof: { outcome: "lost", exitCode: null, reason: "provider_instance_not_found" },
                };
          } catch (error) {
            observability.warn("sandbox reaper: retired-backend command check failed", {
              processId: process.id,
              providerBackend: process.providerBackend,
              error: errorMessage(error),
            });
            observation = { status: "deferred", reason: "provider_error" };
          }
        } else {
          try {
            const command = await commandPersistence.load();
            const supervised = command?.kind === "modal-router-v1" && Boolean(command.supervision);
            const supervisionMetric = (outcome: string) =>
              observability.incrementCounter({
                name: "opengeni_command_supervision_total",
                help: "Native retained command supervision reconciliation outcomes.",
                labels: { outcome },
              });
            if (
              supervised &&
              (lease!.rotationReason === "provider_deadline" ||
                claim.ownerState === "background_stopping")
            ) {
              await commandPersistence.requestCancellation(
                lease!.rotationReason === "provider_deadline"
                  ? "provider_deadline"
                  : "explicit_stop",
              );
              supervisionMetric("cancellation_intent");
            }
            // An unsupervised stopping command has no supervisor to cancel
            // through. Its persisted wrapper marker lets the cancelling probe
            // signal its process group, instead of only waiting for an exit
            // that a command ignoring INT/TERM may never make.
            const processGroupMarker =
              !supervised && claim.ownerState === "background_stopping"
                ? await getStoppingManagedCommandProcessGroupMarker(db, {
                    accountId: process.accountId,
                    workspaceId: process.workspaceId,
                    sessionId: process.sessionId,
                    retainedProcessId: process.id,
                  }).catch((error: unknown) => {
                    observability.warn(
                      "sandbox reaper: stopping command process-group marker unavailable",
                      { processId: process.id, error: errorMessage(error) },
                    );
                    return null;
                  })
                : null;
            const legacyDeadlineStop =
              lease!.rotationReason === "provider_deadline" &&
              !supervised &&
              !process.deadlineCancellationRequestedAt;
            const probeOutcome = await probe(
              settings,
              lease!,
              process,
              (claim.ownerState === "background_stopping" &&
                !process.deadlineCancellationRequestedAt) ||
                legacyDeadlineStop
                ? "cancel"
                : "observe",
              async (result, chunkId, stream, streamFidelity) => {
                if (
                  typeof result !== "string" ||
                  (!stream && isExecSessionLostBanner(result, process.providerSessionId))
                )
                  return;
                const events = await appendSessionCommandOutput(db, {
                  accountId: process.accountId,
                  workspaceId: process.workspaceId,
                  sessionId: process.sessionId,
                  commandId: process.id,
                  chunkId,
                  stream: stream ?? "stdout",
                  streamFidelity: streamFidelity ?? (stream ? "separate" : "merged"),
                  chunk: stream ? result : stripExecBanner(result),
                });
                if (events.length && bus)
                  await bus
                    .publish(process.workspaceId, process.sessionId, events)
                    .catch(() => undefined);
              },
              commandPersistence,
              drainBudget,
              processGroupMarker,
              process.purpose === "workspace_transfer"
                ? workspaceTransferSaveSettler(db, observability, process.workspaceId)
                : undefined,
            ).then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            );
            // Legacy PTY input reserves Ctrl-C before the cancellation fence.
            // Non-PTY has no command signal in the Modal SDK: probe it without
            // injecting Ctrl-C as data, then fence and save after the grace.
            if (
              legacyDeadlineStop &&
              !(await requestRetainedProcessDeadlineCancellation(db, processScope))
            )
              throw new Error("Deadline cancellation no longer owns its rotating lease");
            if (!probeOutcome.ok) throw probeOutcome.error;
            observation = probeOutcome.value;
            wholeBoxGone =
              observation.status === "proved" &&
              observation.proof.outcome === "lost" &&
              observation.proof.reason === "provider_instance_not_found";
            if (supervised) {
              supervisionMetric(
                (await commandPersistence.loadSupervisionReceipt())
                  ? "proof_retained"
                  : "proof_missing",
              );
              if (observation.status === "deferred")
                supervisionMetric(
                  observation.reason === "provider_running"
                    ? "checkpoint_blocked"
                    : "provider_failure",
                );
            }
          } catch (error) {
            observability.warn("sandbox reaper: retained-process provider probe failed", {
              processId: process.id,
              providerBackend: process.providerBackend,
              error: errorMessage(error),
            });
            observation = { status: "deferred", reason: "provider_error" };
          }
        }
      }
      if (observation.status === "binding") {
        try {
          process = await bindRetainedProcessProviderIdentity(db, {
            accountId: process.accountId,
            workspaceId: process.workspaceId,
            sessionId: process.sessionId,
            processId: process.id,
            expected,
            claimId: claim.claimId,
            providerBindingKey: observation.providerBindingKey,
            providerBinding: observation.providerBinding,
          });
          recordRetainedProcessReconciliation(observability, "provider_binding_adopted");
          observation = { status: "deferred", reason: "provider_running" };
        } catch (error) {
          observability.warn("sandbox reaper: retained-process binding adoption failed", {
            processId: process.id,
            error: errorMessage(error),
          });
          observation = { status: "deferred", reason: "provider_error" };
        }
      }
      if (observation.status === "deferred") {
        if (observation.failure)
          warnRetainedProcessObservationFailure(observability, observation.failure, process);
        await deferRetainedProcessClaim(
          db,
          settings,
          observability,
          process,
          expected,
          claim.claimId,
          observation.reason,
          observation.outputBacklog === true,
          claim.ownerState === "background_stopping",
        );
        continue;
      }
      try {
        process = await recordRetainedProcessReconciliationProof(db, {
          accountId: process.accountId,
          workspaceId: process.workspaceId,
          sessionId: process.sessionId,
          processId: process.id,
          expected,
          claimId: claim.claimId,
          proof: observation.proof,
        });
        proof = observation.proof;
        recordRetainedProcessReconciliation(observability, `proof_${proof.outcome}`);
      } catch (error) {
        recordRetainedProcessReconciliation(observability, "proof_checkpoint_failed");
        warnRetainedProcessProofFailure(observability, error, process);
        continue;
      }
    }

    if (wholeBoxGone) {
      // Settle every blocker of the exact lost box in one transaction: all its
      // commands, open requests, PTYs and process holders, then cold the lease
      // and wake waiters. Settling one command per probe took a 20-per-sweep
      // queue 11 minutes for 35 commands in staging session 5040c525 and kept
      // the session waiting on a box that was already gone.
      // Commands of this box that a closed turn never adopted get their
      // session background record first, exactly as their own claim would
      // have, so the agent hears about them when the box settles below.
      const boxKey = `${process.leaseId}:${process.leaseEpoch}:${process.providerInstanceId}`;
      for (const other of claims) {
        const sibling = other.process;
        if (
          other === claim ||
          `${sibling.leaseId}:${sibling.leaseEpoch}:${sibling.providerInstanceId}` !== boxKey ||
          sibling.ownerActorKind !== "turn" ||
          sibling.providerBackend !== "modal" ||
          other.ownerState.startsWith("background_") ||
          retainedProcessReconciliationProof(sibling)
        )
          continue;
        try {
          await recoverManagedSessionBackgroundCommand(db, {
            accountId: sibling.accountId,
            workspaceId: sibling.workspaceId,
            sessionId: sibling.sessionId,
            processId: sibling.id,
            expected: retainedProcessSettlementIdentity(sibling),
            reconciliationClaimId: other.claimId,
          });
        } catch (error) {
          observability.warn("sandbox reaper: retained-command background recovery failed", {
            processId: sibling.id,
            error: errorMessage(error),
          });
        }
      }
      try {
        const marked = await markWarmLeaseInstanceLost(db, {
          accountId: process.accountId,
          workspaceId: process.workspaceId,
          sandboxGroupId: process.sandboxGroupId,
          expectedEpoch: process.leaseEpoch,
          expectedInstanceId: process.providerInstanceId,
          expectedBackend: process.providerBackend,
          providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
            settings,
            process.providerBackend as Settings["sandboxBackend"],
          ),
        });
        if (marked.status === "marked") {
          lostBoxes.add(`${process.leaseId}:${process.leaseEpoch}:${process.providerInstanceId}`);
          recordRetainedProcessReconciliation(observability, "provider_lost_whole_box");
          if (marked.backgroundCommandEvents?.length) {
            await publishDurableSessionEvents(
              bus,
              process.workspaceId,
              marked.backgroundCommandEvents,
              (error) => {
                observability.warn("sandbox reaper: lost-box command event fanout failed", {
                  sandboxGroupId: process.sandboxGroupId,
                  error: errorMessage(error),
                });
              },
            );
          }
          await signalBackgroundCommandWakes(
            marked.backgroundCommandWakes,
            backgroundCommandWakeSender(wakeSessionWorkflow),
            { onError: wakeSignalWarning(observability, "lost-box command") },
          );
          continue;
        }
      } catch (error) {
        observability.warn("sandbox reaper: whole-box loss settlement failed", {
          processId: process.id,
          error: errorMessage(error),
        });
      }
      // Stale (a draining drain or another observer owns the box): fall back
      // to this command's own exact settlement below.
    }
    try {
      const settlement = await settleRetainedProcess(db, {
        accountId: process.accountId,
        workspaceId: process.workspaceId,
        sessionId: process.sessionId,
        processId: process.id,
        expected,
        reconciliationClaimId: claim.claimId,
        outcome: proof.outcome,
        exitCode: proof.exitCode,
        reason: proof.reason,
        idleGraceMs: settings.sandboxIdleGraceMs,
      });
      if (settlement.process.state === "active") {
        throw new Error("Retained-process reconciliation returned an active durable process");
      }
      if (settlement.backgroundCommandEvents.length > 0) {
        try {
          await bus.publish(
            process.workspaceId,
            process.sessionId,
            settlement.backgroundCommandEvents,
          );
        } catch (error) {
          observability.warn("sandbox reaper: retained-command event fanout failed", {
            processId: process.id,
            error: errorMessage(error),
          });
        }
      }
      await signalBackgroundCommandWakes(
        settlement.backgroundCommandWakes,
        backgroundCommandWakeSender(wakeSessionWorkflow),
        { onError: wakeSignalWarning(observability, "retained command") },
      );
      recordRetainedProcessReconciliation(observability, `settled_${proof.outcome}`);
    } catch (error) {
      recordRetainedProcessReconciliation(observability, "settlement_failed");
      warnRetainedProcessSettlementFailure(observability, error, process);
      await deferRetainedProcessClaim(
        db,
        settings,
        observability,
        process,
        expected,
        claim.claimId,
        "settlement_failed",
      );
    }
  }
}

async function deferRetainedProcessClaim(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  process: SandboxRetainedProcess,
  expected: ReturnType<typeof retainedProcessSettlementIdentity>,
  claimId: string,
  outcome: RetainedProcessDeferralOutcome,
  outputBacklog = false,
  stopping = false,
): Promise<void> {
  const deferral = retainedProcessReconciliationDeferral(
    settings,
    process,
    outcome,
    outputBacklog,
    stopping,
  );
  try {
    // A healthy long-lived command can already be on a five-minute backoff
    // when rotation becomes due. Wake it at the lead boundary, then at the
    // reaper cadence, so observation does not consume the capture window.
    const lease =
      process.providerBackend === "modal" && process.routeTargetId === null
        ? await readLease(db, process.workspaceId, process.sandboxGroupId)
        : null;
    await deferRetainedProcessReconciliation(db, {
      accountId: process.accountId,
      workspaceId: process.workspaceId,
      sessionId: process.sessionId,
      processId: process.id,
      expected,
      claimId,
      outcome: deferral.durableOutcome,
      retryAfterMs: retainedProcessDeadlineRetryMs(process, lease, settings, deferral.retryAfterMs),
    });
    recordRetainedProcessReconciliation(observability, deferral.metricOutcome);
  } catch (error) {
    recordRetainedProcessReconciliation(observability, "defer_failed");
    observability.warn("sandbox reaper: retained-process defer failed", {
      processId: process.id,
      error: errorMessage(error),
    });
  }
}

type RetainedProcessDeferralOutcome =
  | Extract<RetainedProcessProbeResult, { status: "deferred" }>["reason"]
  | "settlement_failed";

export function retainedProcessReconciliationDeferral(
  settings: Pick<ActivityServices["settings"], "sandboxLeaseReaperPeriodMs">,
  process: Pick<SandboxRetainedProcess, "reconcileAttempts">,
  outcome: RetainedProcessDeferralOutcome,
  outputBacklog = false,
  /** A stop was requested: the command is expected to exit within seconds. */
  stopping = false,
): {
  durableOutcome: string;
  metricOutcome: RetainedProcessReconciliationOutcome;
  retryAfterMs: number;
  quarantined: boolean;
} {
  const bindingQuarantine =
    process.reconcileAttempts >= RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS &&
    (outcome === "provider_binding_missing" ||
      outcome === "provider_binding_mismatch" ||
      outcome === "process_observation_unavailable");
  if (bindingQuarantine) {
    return {
      durableOutcome: `quarantined_${outcome}`,
      metricOutcome:
        outcome === "provider_binding_missing"
          ? "quarantined_binding_missing"
          : outcome === "provider_binding_mismatch"
            ? "quarantined_binding_mismatch"
            : "quarantined_process_observation_unavailable",
      retryAfterMs: RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS,
      quarantined: true,
    };
  }
  const baseRetryMs = Math.max(settings.sandboxLeaseReaperPeriodMs, 30_000);
  // A backlog still being drained is progress, not an unhealthy provider, and
  // a stopped command that has not exited yet will within seconds:
  // come back at the reaper cadence, without backoff.
  const exponent =
    outcome === "provider_running" && (outputBacklog || stopping)
      ? 0
      : Math.min(4, Math.max(0, process.reconcileAttempts - 1));
  const retryAfterMs = Math.min(5 * 60_000, baseRetryMs * 2 ** exponent);
  return {
    durableOutcome: outcome,
    metricOutcome: outcome,
    retryAfterMs,
    quarantined: false,
  };
}
