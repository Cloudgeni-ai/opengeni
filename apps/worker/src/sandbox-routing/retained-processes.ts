import { sandboxLifecycleTransitionWaitMs } from "@opengeni/config";
import { backgroundCommandWakeSender } from "@opengeni/core";
import {
  SandboxRetainedProcessTerminalError,
  type SandboxWorkspaceMutationAdmission,
  SandboxWorkspaceMutationOutputRejectedError,
  adoptManagedSessionBackgroundCommand,
  advanceWorkspaceGenerationForRetainedProcess,
  findRunningSessionBackgroundProcess,
  getRetainedProcess,
  retainedProcessSettlementIdentity,
  retainedProviderCommandPersistence,
  settleRetainedProcess,
  signalBackgroundCommandWakes,
  verifyRetainedProcessMutationSettlement,
} from "@opengeni/db";
import { getRetainedProviderCommand } from "@opengeni/db/retained-provider-commands";
import { observeSessionBackgroundCommandCompletion } from "@opengeni/db/session-background-commands";
import { appendSessionCommandOutput } from "@opengeni/db/session-command-output";
import {
  type ResolvedActiveBackend,
  RoutingMutationOutputRejectedError,
  type RoutingRetainedProcess,
  type RoutingRetainedProcessAdoption,
  type RoutingRetainedProcessTerminalProof,
  sandboxBackendForSdkBackendId,
} from "@opengeni/runtime";
import { isDeepStrictEqual } from "node:util";
import type { RoutingWiringIds, RoutingWiringServices } from "./wiring";

export function beforeRetainedProcessMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
    }) => Promise<SandboxWorkspaceMutationAdmission>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ op, process }) =>
    await advanceWorkspaceGenerationForRetainedProcess(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
      operation: op,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(services.settings),
      ...(services.waitSignal ? { waitSignal: services.waitSignal } : {}),
    });
}

export function afterRetainedProcessMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
      admission: unknown;
      outcome: "resolved" | "rejected";
      result?: unknown;
    }) => Promise<void>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ op, process, admission, outcome }) => {
    if (
      !admission ||
      typeof admission !== "object" ||
      typeof (admission as Partial<SandboxWorkspaceMutationAdmission>).id !== "string" ||
      typeof (admission as Partial<SandboxWorkspaceMutationAdmission>).workspaceGeneration !==
        "number"
    ) {
      throw new Error("Retained-process mutation settlement lacked its exact admission");
    }
    try {
      await verifyRetainedProcessMutationSettlement(services.db, {
        accountId: fence.accountId,
        workspaceId: ids.workspaceId,
        sessionId: ids.sessionId,
        processId: process.id,
        admission: admission as SandboxWorkspaceMutationAdmission,
        operation: op,
        outcome,
      });
    } catch (error) {
      if (
        error instanceof SandboxWorkspaceMutationOutputRejectedError &&
        error.matchesPhysicalSettlement({
          accountId: fence.accountId,
          workspaceId: ids.workspaceId,
          admission: admission as SandboxWorkspaceMutationAdmission,
          operation: op,
          outcome,
        })
      ) {
        if (error.retainedProcessTerminal) {
          // Another authority (the reaper's exact-proof reconciliation) settled
          // this retained process terminal between admission and settlement.
          // The admission is physically settled and its output stays rejected;
          // surface the durable terminal truth so routing reports completion
          // instead of failing the turn. Nothing is replayed.
          throw new SandboxRetainedProcessTerminalError(
            error.retainedProcessTerminal.state,
            error.retainedProcessTerminal.exitCode,
          );
        }
        throw new RoutingMutationOutputRejectedError(op, error.code, { cause: error });
      }
      throw error;
    }
  };
}

export function captureRetainedProcessOutputForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
) {
  const accountId = ids.workspaceMutationFence?.accountId;
  if (!accountId) return undefined;
  return async ({
    process,
    chunkId,
    chunk,
    stream,
    streamFidelity,
  }: {
    process: RoutingRetainedProcess;
    chunkId: string;
    chunk: string;
    stream: "stdout" | "stderr";
    streamFidelity: "separate" | "merged";
  }) => {
    const events = await appendSessionCommandOutput(services.db, {
      accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      commandId: process.id,
      chunkId,
      chunk,
      stream,
      streamFidelity,
    });
    if (events.length && services.bus)
      await services.bus.publish(ids.workspaceId, ids.sessionId, events).catch(() => undefined);
  };
}

export function observeRetainedProcessTerminalForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
) {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ process }: { process: RoutingRetainedProcess }) => {
    await observeSessionBackgroundCommandCompletion(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      commandId: process.id,
    });
  };
}

export function settleRetainedProcessForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
      proof: RoutingRetainedProcessTerminalProof;
    }) => Promise<void>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ backend, process, proof }) => {
    const durable = await getRetainedProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    if (
      !durable ||
      durable.providerSessionId !== process.providerSessionId ||
      durable.providerBackend !== (sandboxBackendForSdkBackendId(backend.kind) ?? backend.kind) ||
      durable.providerInstanceId !== backend.providerInstanceId ||
      durable.leaseEpoch !== backend.leaseEpoch ||
      durable.routeKind !== (backend.sandboxId === null ? "home" : "active") ||
      durable.routeTargetId !== backend.sandboxId ||
      durable.routeEpoch !== backend.activeEpoch
    ) {
      throw new Error("Retained-process settlement lost its exact durable backend identity");
    }
    const settlement = await settleRetainedProcess(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
      expected: retainedProcessSettlementIdentity(durable),
      outcome: proof.outcome,
      exitCode: proof.exitCode,
      reason: proof.reason,
      idleGraceMs: services.settings.sandboxIdleGraceMs,
    });
    if (settlement.process.state === "active") {
      throw new Error("Retained-process settlement returned an active durable process");
    }
    if (settlement.backgroundCommandEvents.length > 0 && services.bus) {
      await services.bus
        .publish(ids.workspaceId, ids.sessionId, settlement.backgroundCommandEvents)
        .catch(() => undefined);
    }
    await signalBackgroundCommandWakes(
      settlement.backgroundCommandWakes,
      backgroundCommandWakeSender(services.wakeSessionWorkflow),
    );
  };
}

/** Cleanup can observe the independently settled row even when this worker's
 * pending output receipt or original provider transport can no longer advance. */
export function isRetainedProcessSettledForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
) {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({
    backend,
    process,
  }: {
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
  }): Promise<boolean> => {
    const durable = await getRetainedProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    if (
      !durable ||
      durable.state === "active" ||
      durable.providerSessionId !== process.providerSessionId ||
      durable.providerBackend !== (sandboxBackendForSdkBackendId(backend.kind) ?? backend.kind) ||
      durable.providerInstanceId !== backend.providerInstanceId ||
      durable.leaseEpoch !== backend.leaseEpoch ||
      durable.routeKind !== (backend.sandboxId === null ? "home" : "active") ||
      durable.routeTargetId !== backend.sandboxId ||
      durable.routeEpoch !== backend.activeEpoch
    )
      return false;
    if (process.providerCommand) {
      // The general process projection deliberately omits the provider locator.
      // Load its immutable identity through the exact protected persistence seam.
      const command = await retainedProviderCommandPersistence(services.db, {
        accountId: fence.accountId,
        workspaceId: ids.workspaceId,
        sessionId: ids.sessionId,
        processId: process.id,
      }).load();
      if (
        !command ||
        command.kind !== process.providerCommand.kind ||
        command.execId !== process.providerCommand.execId ||
        command.taskId !== process.providerCommand.taskId ||
        command.sandboxId !== process.providerCommand.sandboxId ||
        Boolean(command.pty) !== Boolean(process.providerCommand.pty) ||
        (command.kind === "modal-router-v1" &&
          process.providerCommand.kind === "modal-router-v1" &&
          !isDeepStrictEqual(command.supervision, process.providerCommand.supervision))
      )
        return false;
    }
    // Terminal rows are written only through proof-gated physical settlement.
    return true;
  };
}

export function adoptRetainedProcessAsBackgroundCommandForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
      command?: string | undefined;
      processGroupMarker?: string | undefined;
    }) => Promise<void>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ backend, process, command, processGroupMarker }) => {
    const durable = await getRetainedProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    if (
      !durable ||
      durable.providerSessionId !== process.providerSessionId ||
      durable.providerBackend !== (sandboxBackendForSdkBackendId(backend.kind) ?? backend.kind) ||
      durable.providerInstanceId !== backend.providerInstanceId ||
      durable.leaseEpoch !== backend.leaseEpoch ||
      durable.routeKind !== (backend.sandboxId === null ? "home" : "active") ||
      durable.routeTargetId !== backend.sandboxId ||
      durable.routeEpoch !== backend.activeEpoch
    ) {
      throw new Error("Background command adoption lost its exact retained-process identity");
    }
    await adoptManagedSessionBackgroundCommand(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      turnId: fence.turnId,
      executionGeneration: fence.executionGeneration,
      attemptId: fence.attemptId,
      processId: process.id,
      expected: retainedProcessSettlementIdentity(durable),
      command: command ?? "Background command",
      ...(processGroupMarker ? { processGroupMarker } : {}),
    });
  };
}

/** A later turn reaches a background command an earlier turn of this session
 * started by the handle the model was given. The lookup is only a locator: the
 * routing session binds the result to its exact home backend or refuses it. */
export function findSessionProcessForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
  sdkBackendId: string,
  home?: { leaseEpoch: number; instanceId: string },
): ((providerSessionId: number) => Promise<RoutingRetainedProcessAdoption | null>) | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  const providerBackend = sandboxBackendForSdkBackendId(sdkBackendId) ?? sdkBackendId;
  return async (providerSessionId) => {
    const process = await findRunningSessionBackgroundProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      providerSessionId,
      providerBackend,
      ...(home ? { leaseEpoch: home.leaseEpoch, providerInstanceId: home.instanceId } : {}),
    });
    if (!process) return null;
    const providerCommand = await getRetainedProviderCommand(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    return {
      process: {
        id: process.id,
        providerSessionId: process.providerSessionId,
        ...(providerCommand ? { providerCommand } : {}),
      },
      backend: {
        sandboxId: null,
        leaseEpoch: process.leaseEpoch,
        providerInstanceId: process.providerInstanceId,
        activeEpoch: process.routeEpoch,
      },
    };
  };
}
