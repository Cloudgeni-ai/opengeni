import { type Settings, sandboxProviderMaxRemainingLifetimeMs } from "@opengeni/config";
import {
  backgroundCommandWakeSender,
  captureConnectedCommandOutput,
  directRequestInternalJobCustody,
  waitingConnectionInstance,
} from "@opengeni/core";
import {
  adoptConnectedMachineSessionBackgroundCommand,
  getSandbox,
  getSandboxForAttempt,
  markWarmLeaseInstanceLost,
  readActiveSandbox,
  retainedProviderCommandPersistence,
  settleConnectedMachineSessionBackgroundCommand,
  signalBackgroundCommandWakes,
} from "@opengeni/db";
import { supervisedCommandProtocolReady } from "@opengeni/db/retained-provider-commands";
import {
  type EstablishedSandboxSession,
  PROVIDER_REGISTRY,
  type ResolvedActiveBackend,
  type RoutableBackendSession,
  type RoutableSandbox,
  type RoutingRetainedProcess,
  type RoutingSandboxFirstOperationObserver,
  RoutingSandboxSession,
  isProviderSandboxGoneDuringRoutedOperation,
  makeActiveBackendResolver,
  sandboxBackendForSdkBackendId,
} from "@opengeni/runtime";
import { publishDurableSessionEvents } from "../session-event-fanout";
import {
  admittedCommandHandle,
  afterPersistableHomeMutation,
  beforePersistableHomeMutation,
} from "./home-mutations";
import { resolveCurrentHomeBackend } from "./home-route";
import {
  adoptRetainedProcessAsBackgroundCommandForTurn,
  afterRetainedProcessMutation,
  beforeRetainedProcessMutation,
  captureRetainedProcessOutputForTurn,
  findSessionProcessForTurn,
  isRetainedProcessSettledForTurn,
  observeRetainedProcessTerminalForTurn,
  settleRetainedProcessForTurn,
} from "./retained-processes";
import {
  connectionBindingFor,
  controlRpcFactory,
  relayConfigFromSettings,
  resolveRoutedMachineConnection,
  selfhostedResolverTimeouts,
} from "./selfhosted-session";
import {
  type RoutingWiringIds,
  type TurnRoutingWiringServices,
  routedOperationPhaseObserver,
} from "./wiring";
import { routingEnabled } from "./wrap-turn-box";

/** The routing proxy's placeholder backend before a lazy turn's first
 * operation provisions the real box. */
export const UNPROVISIONED_BACKEND_KIND = "unprovisioned";

export function wrapLazyTurnBoxWithRouting(
  services: TurnRoutingWiringServices,
  ids: RoutingWiringIds,
  args: {
    client: EstablishedSandboxSession["client"];
    backendId: string;
    agentDefaultManifest: unknown;
    provisioner: {
      get(): Promise<{
        established: EstablishedSandboxSession;
        leaseEpoch?: number;
      }>;
    };
    homeLeaseIdentity?: {
      accountId: string;
      sandboxGroupId: string;
      backend: string;
    };
    onFirstOperation?: RoutingSandboxFirstOperationObserver;
  },
): EstablishedSandboxSession {
  const { db, settings, bus, onOp } = services;
  const backgroundCommandAccountId = ids.workspaceMutationFence?.accountId;
  const backgroundCommandAttempt = ids.workspaceMutationFence;
  const beforeMutation = beforePersistableHomeMutation(services, ids, args.homeLeaseIdentity);
  const afterMutation = afterPersistableHomeMutation(services, ids, args.homeLeaseIdentity);
  const beforeProcessMutation = beforeRetainedProcessMutation(services, ids);
  const afterProcessMutation = afterRetainedProcessMutation(services, ids);
  const settleProcess = settleRetainedProcessForTurn(services, ids);
  const isProcessSettled = isRetainedProcessSettledForTurn(services, ids);
  const adoptProcessAsBackgroundCommand = adoptRetainedProcessAsBackgroundCommandForTurn(
    services,
    ids,
  );
  const defaultBackend = sandboxBackendForSdkBackendId(args.backendId);
  // The lazily provisioned home's epoch and instance are known only after
  // provisioning; the routing session binds the lookup to that exact backend.
  const findSessionProcess = args.homeLeaseIdentity
    ? findSessionProcessForTurn(services, ids, args.backendId)
    : undefined;
  const defaultSupportsPty = defaultBackend
    ? PROVIDER_REGISTRY[defaultBackend].sessionSupportsPty
    : false;
  const syntheticSession: RoutableBackendSession = {
    state: { manifest: args.agentDefaultManifest },
    // The SDK binds shell tools synchronously before lazy provisioning, so this
    // answer decides whether the turn offers write_stdin. It is the provider's
    // own live-session answer: a turn whose box was resolved before binding (an
    // attached file, a resumed box) must offer exactly the same tools as one
    // that binds first, or the tool list flips and the prompt cache misses. The
    // async cancellation transport below still resolves the exact live route
    // before executing a command.
    supportsPty: () => defaultSupportsPty,
  };
  const routedResolver = makeActiveBackendResolver({
    workspaceId: ids.workspaceId,
    defaultBackend: syntheticSession,
    defaultKind: UNPROVISIONED_BACKEND_KIND,
    getSandbox: async (sandboxId): Promise<RoutableSandbox | null> => {
      const sandbox = ids.personalMachineAttempt
        ? await getSandboxForAttempt(
            db,
            {
              ...ids.personalMachineAttempt,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
            },
            sandboxId,
          )
        : await getSandbox(
            db,
            ids.resourceAccountId && ids.resourceSubjectId
              ? {
                  accountId: ids.resourceAccountId,
                  workspaceId: ids.workspaceId,
                  subjectId: ids.resourceSubjectId,
                }
              : ids.workspaceId,
            sandboxId,
          );
      return sandbox
        ? {
            id: sandbox.id,
            workspaceId: sandbox.workspaceId,
            kind: sandbox.kind,
            name: sandbox.name,
            ...(sandbox.scope ? { scope: sandbox.scope } : {}),
            enrollmentId: sandbox.enrollmentId,
          }
        : null;
    },
    controlRpcFactory: controlRpcFactory(bus),
    resolveSelfhostedConnection: async (sandbox) => {
      if (!sandbox.enrollmentId) return null;
      const enrollment = await resolveRoutedMachineConnection(services, ids, sandbox);
      return connectionBindingFor(services, enrollment);
    },
    waitingSelfhostedConnectionInstance: async (sandbox) =>
      sandbox.enrollmentId
        ? await waitingConnectionInstance(db, {
            workspaceId: sandbox.workspaceId,
            enrollmentId: sandbox.enrollmentId,
          })
        : null,
    relay: relayConfigFromSettings(settings),
    ...selfhostedResolverTimeouts(settings),
    ...(onOp !== undefined ? { selfhostedOnOp: onOp } : {}),
    // A workspace file transfer job on a swap or pin target: internal
    // custody, never a visible command, and no turn fence.
    ...(backgroundCommandAccountId
      ? {
          selfhostedRetainInternalJob: directRequestInternalJobCustody(db, {
            accountId: backgroundCommandAccountId,
            workspaceId: ids.workspaceId,
            sessionId: ids.sessionId,
          }),
        }
      : {}),
    ...(backgroundCommandAccountId && backgroundCommandAttempt
      ? {
          selfhostedAdoptBackgroundCommand: async (command) => {
            const adopted = await adoptConnectedMachineSessionBackgroundCommand(db, {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              turnId: backgroundCommandAttempt.turnId,
              executionGeneration: backgroundCommandAttempt.executionGeneration,
              attemptId: backgroundCommandAttempt.attemptId,
              commandId: crypto.randomUUID(),
              controlWorkspaceId: command.controlWorkspaceId,
              enrollmentId: command.enrollmentId,
              connectionInstanceId: command.connectionInstanceId,
              opId: command.opId,
              command: command.command,
              ...(command.abandoned ? { abandoned: true } : {}),
            });
            return { commandId: adopted.id };
          },
          selfhostedSettleBackgroundCommand: async (command) => {
            const settlement = await settleConnectedMachineSessionBackgroundCommand(db, {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              commandId: command.commandId,
              controlWorkspaceId: command.controlWorkspaceId,
              enrollmentId: command.enrollmentId,
              connectionInstanceId: command.connectionInstanceId,
              opId: command.opId,
              outcome: command.outcome,
              exitCode: command.exitCode,
              reason: command.reason,
              backgroundChildrenStopped: command.backgroundChildrenStopped,
              ...(command.failure ? { failure: command.failure } : {}),
            });
            if (settlement && bus) {
              await bus
                .publish(ids.workspaceId, ids.sessionId, settlement.events)
                .catch(() => undefined);
            }
            if (settlement) {
              await signalBackgroundCommandWakes(
                settlement.wakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
            }
          },
          selfhostedCaptureBackgroundCommandOutput: captureConnectedCommandOutput(
            db,
            {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
            },
            bus,
          ),
        }
      : {}),
    ...(ids.environment !== undefined ? { environment: ids.environment } : {}),
    ...(ids.transientExecEnvironment !== undefined
      ? { transientExecEnvironment: ids.transientExecEnvironment }
      : {}),
  });

  const proxy = new RoutingSandboxSession({
    // Before the first op the SDK reads `state.manifest`; the synthetic backend
    // points at agent.defaultManifest BY REFERENCE so the provided-session delta is
    // empty. The first default-pointer op resolves the real box through the
    // provisioner and `state` switches to that real backend by reference.
    defaultResolved: {
      session: syntheticSession,
      sandboxId: null,
      kind: UNPROVISIONED_BACKEND_KIND,
    },
    readPointer: async () => {
      const pointer = await readActiveSandbox(db, ids.workspaceId, ids.sessionId);
      return pointer ?? { activeSandboxId: null, activeEpoch: 0 };
    },
    resolveActiveBackend: async (pointer) => {
      if (pointer.activeSandboxId === null || !routingEnabled(settings)) {
        const provisioned = await args.provisioner.get();
        if (args.homeLeaseIdentity && provisioned.leaseEpoch !== undefined) {
          return resolveCurrentHomeBackend(
            services,
            {
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              accountId: args.homeLeaseIdentity.accountId,
              sandboxGroupId: args.homeLeaseIdentity.sandboxGroupId,
              backend: args.homeLeaseIdentity.backend,
            },
            provisioned.established,
          );
        }
        return {
          session: provisioned.established.session as RoutableBackendSession,
          sandboxId: null,
          kind: provisioned.established.backendId,
        };
      }
      return routedResolver(pointer);
    },
    ...(services.onSandboxOperation ? { onOperation: services.onSandboxOperation } : {}),
    ...(services.onSandboxCaptureWait ? { onCaptureWait: services.onSandboxCaptureWait } : {}),
    ...routedOperationPhaseObserver(services),
    ...(args.onFirstOperation ? { onFirstOperation: args.onFirstOperation } : {}),
    providerCommandHandle: admittedCommandHandle,
    providerSupervisionReady: async () =>
      settings.modalCommandSupervisionEnabled && (await supervisedCommandProtocolReady(db)),
    ...(ids.workspaceMutationFence
      ? {
          providerCommandPersistence: (process: RoutingRetainedProcess) =>
            retainedProviderCommandPersistence(
              db,
              {
                accountId: ids.workspaceMutationFence!.accountId,
                workspaceId: ids.workspaceId,
                sessionId: ids.sessionId,
                processId: process.id,
              },
              services.bus
                ? (events) => services.bus!.publish(ids.workspaceId, ids.sessionId, events)
                : undefined,
            ),
        }
      : {}),
    ...(beforeMutation ? { beforeMutation } : {}),
    ...(afterMutation ? { afterMutation } : {}),
    ...(beforeProcessMutation ? { beforeProcessMutation } : {}),
    ...(afterProcessMutation ? { afterProcessMutation } : {}),
    ...(settleProcess ? { settleProcess } : {}),
    ...(isProcessSettled ? { isProcessSettled } : {}),
    ...(ids.workspaceMutationFence
      ? { observeProcessTerminal: observeRetainedProcessTerminalForTurn(services, ids)! }
      : {}),
    ...(ids.workspaceMutationFence
      ? { captureProcessOutput: captureRetainedProcessOutputForTurn(services, ids)! }
      : {}),
    ...(adoptProcessAsBackgroundCommand ? { adoptProcessAsBackgroundCommand } : {}),
    ...(findSessionProcess ? { findSessionProcess } : {}),
    ...(args.homeLeaseIdentity
      ? {
          onDefaultBackendError: async ({
            error,
            backend,
          }: {
            error: unknown;
            backend: ResolvedActiveBackend;
          }) => {
            const home = args.homeLeaseIdentity!;
            if (!isProviderSandboxGoneDuringRoutedOperation(home.backend, error)) return null;
            if (backend.leaseEpoch === undefined || backend.providerInstanceId === undefined) {
              return null;
            }
            const marked = await markWarmLeaseInstanceLost(db, {
              accountId: home.accountId,
              workspaceId: ids.workspaceId,
              sandboxGroupId: home.sandboxGroupId,
              expectedEpoch: backend.leaseEpoch,
              expectedInstanceId: backend.providerInstanceId,
              expectedBackend: home.backend,
              diagnostic: "provider_not_found_during_routed_operation",
              providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
                settings,
                home.backend as Settings["sandboxBackend"],
              ),
            });
            if (marked.status === "marked") {
              await publishDurableSessionEvents(
                services.bus,
                ids.workspaceId,
                marked.backgroundCommandEvents,
              );
              await services.onHomeSandboxLost?.({
                sandboxGroupId: home.sandboxGroupId,
                instanceId: backend.providerInstanceId,
                leaseEpoch: marked.lease.leaseEpoch,
              });
              await signalBackgroundCommandWakes(
                marked.backgroundCommandWakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
            }
            const lease = marked.lease;
            const restore = lease?.recovery.restore.status;
            return {
              leaseEpoch: lease?.leaseEpoch ?? backend.leaseEpoch,
              recovery:
                marked.status === "stale"
                  ? ("superseded" as const)
                  : restore === "pending"
                    ? ("pending" as const)
                    : restore === "degraded"
                      ? ("degraded" as const)
                      : ("unrecoverable" as const),
            };
          },
        }
      : {}),
  });

  return {
    client: args.client,
    session: proxy,
    sessionState: undefined,
    instanceId: "unprovisioned",
    backendId: args.backendId,
  };
}
