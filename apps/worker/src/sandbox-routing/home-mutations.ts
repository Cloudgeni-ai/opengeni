import { sandboxLifecycleTransitionWaitMs } from "@opengeni/config";
import {
  SandboxRetainedProcessPromotionFencedError,
  type SandboxWorkspaceMutationAdmission,
  SandboxWorkspaceMutationOutputRejectedError,
  advanceWorkspaceGeneration,
  retainWorkspaceMutationProcess,
  verifyWorkspaceMutationSettlement,
} from "@opengeni/db";
import { createProviderCommandRetainer } from "@opengeni/db/retained-provider-commands";
import {
  type ResolvedActiveBackend,
  RoutingMutationOutputRejectedError,
  type RoutingMutationSettlementResult,
  type RoutingRetainedProcess,
  type RoutingSandboxWaitObservation,
  isInSandboxSupervisedProcess,
  resolveModalCheckpointProviderBindingForSession,
} from "@opengeni/runtime";
import { sandboxLeaseHolderIdForAttempt } from "../sandbox-resume/services";
import type { RoutingWiringIds, RoutingWiringServices } from "./wiring";

const retainWorkspaceProviderCommand = createProviderCommandRetainer(
  retainWorkspaceMutationProcess,
  (error) => (error instanceof SandboxRetainedProcessPromotionFencedError ? error.process : null),
);

type PersistableMutationAdmission = {
  admission: SandboxWorkspaceMutationAdmission;
  providerBinding: Awaited<
    ReturnType<typeof resolveModalCheckpointProviderBindingForSession>
  > | null;
};

export function admittedCommandHandle(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  return (value as PersistableMutationAdmission).admission?.workspaceGeneration;
}

export function beforePersistableHomeMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
  home: { accountId: string; sandboxGroupId: string; backend: string } | undefined,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      onCaptureWait?: (observation: RoutingSandboxWaitObservation) => void;
    }) => Promise<PersistableMutationAdmission | null>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!home || !fence) return undefined;
  return async ({ op, backend, onCaptureWait }) => {
    // A connected-machine target is intentionally non-persistable: its writes
    // do not dirty the session home's archive. Exact home identity metadata is
    // present only on a verified durable home route.
    if (
      backend.sandboxId !== null ||
      backend.leaseEpoch === undefined ||
      backend.providerInstanceId === undefined
    ) {
      return null;
    }
    const providerBinding =
      home.backend === "modal"
        ? await resolveModalCheckpointProviderBindingForSession(services.settings, backend.session)
        : null;
    const admission = await advanceWorkspaceGeneration(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      turnId: fence.turnId,
      executionGeneration: fence.executionGeneration,
      attemptId: fence.attemptId,
      holderId: sandboxLeaseHolderIdForAttempt(fence.attemptId),
      sandboxGroupId: home.sandboxGroupId,
      expectedEpoch: backend.leaseEpoch,
      expectedInstanceId: backend.providerInstanceId,
      operation: op,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(services.settings),
      ...(services.waitSignal ? { waitSignal: services.waitSignal } : {}),
      ...(onCaptureWait ? { onCaptureWait } : {}),
    });
    return { admission, providerBinding };
  };
}

export function afterPersistableHomeMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
  home: { accountId: string; sandboxGroupId: string; backend: string } | undefined,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      admission: unknown;
      outcome: "resolved" | "rejected" | "outcome_unknown";
      result?: unknown;
      retainedProcess?: RoutingRetainedProcess;
    }) => Promise<void | RoutingMutationSettlementResult>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!home || !fence) return undefined;
  return async ({ op, backend, admission, outcome, retainedProcess }) => {
    if (
      backend.sandboxId !== null ||
      backend.leaseEpoch === undefined ||
      backend.providerInstanceId === undefined ||
      !admission ||
      typeof admission !== "object"
    ) {
      return;
    }
    const boundAdmission = admission as Partial<PersistableMutationAdmission>;
    const exactAdmission = boundAdmission.admission;
    if (
      !exactAdmission ||
      typeof exactAdmission.id !== "string" ||
      typeof exactAdmission.workspaceGeneration !== "number" ||
      !("providerBinding" in boundAdmission)
    ) {
      throw new Error("Persistable home mutation settlement lacked its bound admission");
    }
    if ((outcome === "resolved" || outcome === "outcome_unknown") && retainedProcess) {
      try {
        await retainWorkspaceProviderCommand(services.db, {
          accountId: fence.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
          processId: retainedProcess.id,
          providerSessionId: retainedProcess.providerSessionId,
          ...(retainedProcess.providerCommand
            ? { providerCommand: retainedProcess.providerCommand }
            : {}),
          admissionId: exactAdmission.id,
          admittedWorkspaceGeneration: exactAdmission.workspaceGeneration,
          operation: op,
          providerBinding: boundAdmission.providerBinding ?? null,
          inSandboxSupervisor: isInSandboxSupervisedProcess(
            backend.session,
            retainedProcess.providerSessionId,
          ),
          owner: {
            kind: "turn",
            turnId: fence.turnId,
            executionGeneration: fence.executionGeneration,
            attemptId: fence.attemptId,
            holderId: sandboxLeaseHolderIdForAttempt(fence.attemptId),
            sandboxGroupId: home.sandboxGroupId,
            expectedEpoch: backend.leaseEpoch,
            expectedInstanceId: backend.providerInstanceId,
            routeKind: exactAdmission.routeKind,
            routeTargetId: exactAdmission.routeTargetId,
            routeEpoch: exactAdmission.routeEpoch,
          },
        });
      } catch (error) {
        if (!(error instanceof SandboxRetainedProcessPromotionFencedError)) throw error;
        const durable = error.process;
        if (
          durable.id !== retainedProcess.id ||
          durable.providerSessionId !== retainedProcess.providerSessionId ||
          durable.sessionId !== ids.sessionId ||
          durable.sandboxGroupId !== home.sandboxGroupId ||
          durable.parentAdmissionId !== exactAdmission.id ||
          durable.leaseEpoch !== backend.leaseEpoch ||
          durable.providerInstanceId !== backend.providerInstanceId ||
          durable.routeKind !== exactAdmission.routeKind ||
          durable.routeTargetId !== exactAdmission.routeTargetId ||
          durable.routeEpoch !== exactAdmission.routeEpoch ||
          durable.state !== "active"
        ) {
          throw new Error("Durable retained-process promotion returned a mismatched identity", {
            cause: error,
          });
        }
        return {
          status: "retained_process_durable_output_rejected",
          retainedProcess: {
            id: durable.id,
            providerSessionId: durable.providerSessionId,
          },
        };
      }
      return;
    }
    if (outcome === "outcome_unknown")
      throw new Error("Outcome-unknown command settlement requires its exact retained invocation");
    try {
      await verifyWorkspaceMutationSettlement(services.db, {
        accountId: fence.accountId,
        workspaceId: ids.workspaceId,
        sessionId: ids.sessionId,
        turnId: fence.turnId,
        executionGeneration: fence.executionGeneration,
        attemptId: fence.attemptId,
        holderId: sandboxLeaseHolderIdForAttempt(fence.attemptId),
        sandboxGroupId: home.sandboxGroupId,
        expectedEpoch: backend.leaseEpoch,
        expectedInstanceId: backend.providerInstanceId,
        admission: exactAdmission,
        operation: op,
        outcome,
      });
    } catch (error) {
      if (
        error instanceof SandboxWorkspaceMutationOutputRejectedError &&
        error.matchesPhysicalSettlement({
          accountId: fence.accountId,
          workspaceId: ids.workspaceId,
          admission: exactAdmission,
          operation: op,
          outcome,
        })
      ) {
        throw new RoutingMutationOutputRejectedError(op, error.code, { cause: error });
      }
      throw error;
    }
  };
}
