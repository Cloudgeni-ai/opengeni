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
  type ResolvedActiveBackend,
  type RoutableBackendSession,
  type RoutableSandbox,
  type RoutingRetainedProcess,
  RoutingSandboxSession,
  isProviderSandboxGoneDuringRoutedOperation,
  makeActiveBackendResolver,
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

/**
 * Wrap an established group-box session in a `RoutingSandboxSession` so a mid-turn
 * swap routes the NEXT tool call to the new active sandbox. Returns the SAME
 * established handle with its `session` replaced by the stable proxy; the
 * client/sessionState/instanceId/backendId are preserved (the lease still owns
 * the group box's lifecycle — the proxy is a routing veneer, not an owner).
 *
 * The DEFAULT pointer (active_sandbox_id == null) routes to the established group
 * session unchanged (backward-compat). A swap to a selfhosted machine routes to a
 * SelfhostedSession bound to the target's enrollment agentId, fenced under the
 * swap's active_epoch.
 */
export function wrapTurnBoxWithRouting(
  services: TurnRoutingWiringServices,
  ids: RoutingWiringIds,
  established: EstablishedSandboxSession,
): EstablishedSandboxSession {
  const { db, settings, bus, onOp } = services;
  const backgroundCommandAccountId = ids.workspaceMutationFence?.accountId;
  const backgroundCommandAttempt = ids.workspaceMutationFence;
  const beforeMutation = beforePersistableHomeMutation(services, ids, ids.homeLease);
  const afterMutation = afterPersistableHomeMutation(services, ids, ids.homeLease);
  const beforeProcessMutation = beforeRetainedProcessMutation(services, ids);
  const afterProcessMutation = afterRetainedProcessMutation(services, ids);
  const settleProcess = settleRetainedProcessForTurn(services, ids);
  const isProcessSettled = isRetainedProcessSettledForTurn(services, ids);
  const adoptProcessAsBackgroundCommand = adoptRetainedProcessAsBackgroundCommandForTurn(
    services,
    ids,
  );
  const findSessionProcess = ids.homeLease
    ? findSessionProcessForTurn(services, ids, established.backendId, ids.homeLease)
    : undefined;
  const resolver = makeActiveBackendResolver({
    workspaceId: ids.workspaceId,
    defaultBackend: established.session as RoutableBackendSession,
    defaultKind: established.backendId,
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
    // A selfhosted swap target runs real commands too, so give it the same split
    // deadlines the machine-primary establish path uses (short control, long exec).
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
    // The turn's declared environment → a selfhosted swap target's manifest, so the
    // agent's manifest describes the routed machine. Mirrors the group
    // box, which is created WITH this same environment (resumeBoxForTurn).
    ...(ids.environment !== undefined ? { environment: ids.environment } : {}),
    ...(ids.transientExecEnvironment !== undefined
      ? { transientExecEnvironment: ids.transientExecEnvironment }
      : {}),
    // Stage D machine-primary: pin THIS established SelfhostedSession for the machine
    // pointer so the resolver returns the SAME instance (no two-instance manifest
    // divergence). `established.session` is the SelfhostedSession the establish branch
    // bound to (sandboxId, epoch).
    ...(ids.pinnedSelfhosted
      ? {
          pinnedSelfhosted: {
            sandboxId: ids.pinnedSelfhosted.sandboxId,
            epoch: ids.pinnedSelfhosted.epoch,
            session: established.session as RoutableBackendSession,
          },
        }
      : {}),
    // A modal swap target in the turn path would need its own lease resume-by-id;
    // that is a future cross-group-box concern. Until then a modal swap target is
    // unresolvable (the swap tool validates liveness, so this only triggers if a
    // session points at a sibling modal box the turn cannot resume here) and the
    // op surfaces unresolvable — never a silent wrong-box landing.
    //
    // A pinned machine is never this turn's home. A null pointer means the chat's
    // own managed box, for machine-home chats too: turn start never resolves null to
    // a machine. So a mid-turn move home must not keep dispatching to the pinned
    // machine (whose per-operation authority now refuses it, because the machine is
    // no longer the active sandbox). The null branch throws the typed
    // `home_unavailable_this_turn` transition, and failure settlement continues the
    // same logical turn on the home box in a fresh attempt.
    ...(ids.pinnedSelfhosted ? { defaultIsHome: false } : {}),
    ...(ids.homeLease
      ? {
          resolveDefaultBackend: () =>
            resolveCurrentHomeBackend(
              services,
              {
                workspaceId: ids.workspaceId,
                sessionId: ids.sessionId,
                accountId: ids.homeLease!.accountId,
                sandboxGroupId: ids.homeLease!.sandboxGroupId,
                backend: ids.homeLease!.backend,
              },
              established,
            ),
        }
      : {}),
  });

  const proxy = new RoutingSandboxSession({
    // Seed the DEFAULT backend (the established group box) at construction so
    // `session.state` is the real backend's state object BEFORE the first op. The
    // SDK reads `session.state.manifest` at turn START (and writes it back); an
    // empty `{}` there crashes serializeManifestEnvironment /
    // validateProvidedSessionManifestUpdate. This is byte-identical to what the
    // resolver returns for the default pointer (`activeSandboxId === null`).
    defaultResolved: {
      session: established.session as RoutableBackendSession,
      sandboxId: null,
      kind: established.backendId,
      ...(ids.homeLease
        ? {
            leaseEpoch: ids.homeLease.leaseEpoch,
            providerInstanceId: ids.homeLease.instanceId,
          }
        : {}),
    },
    readPointer: async () => {
      if (!routingEnabled(settings)) {
        return { activeSandboxId: null, activeEpoch: 0 };
      }
      const pointer = await readActiveSandbox(db, ids.workspaceId, ids.sessionId);
      return pointer ?? { activeSandboxId: null, activeEpoch: 0 };
    },
    resolveActiveBackend: resolver,
    ...(services.onSandboxOperation ? { onOperation: services.onSandboxOperation } : {}),
    ...(services.onSandboxCaptureWait ? { onCaptureWait: services.onSandboxCaptureWait } : {}),
    ...routedOperationPhaseObserver(services),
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
    ...(ids.homeLease
      ? {
          onDefaultBackendError: async ({
            error,
            backend,
          }: {
            error: unknown;
            backend: ResolvedActiveBackend;
          }) => {
            const home = ids.homeLease!;
            if (!isProviderSandboxGoneDuringRoutedOperation(home.backend, error)) return null;
            const expectedEpoch = backend.leaseEpoch ?? home.leaseEpoch;
            const expectedInstanceId = backend.providerInstanceId ?? home.instanceId;
            const marked = await markWarmLeaseInstanceLost(db, {
              accountId: home.accountId,
              workspaceId: ids.workspaceId,
              sandboxGroupId: home.sandboxGroupId,
              expectedEpoch,
              expectedInstanceId,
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
                instanceId: expectedInstanceId,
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
              leaseEpoch: lease?.leaseEpoch ?? expectedEpoch,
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

  return { ...established, session: proxy };
}

/** Whether the routing proxy should wrap the turn box: the hot-swap feature is
 *  gated by the selfhosted flag (the active pointer + swap tools are only
 *  meaningful when selfhosted is enabled). With the flag off the established
 *  group box is injected unchanged — byte-for-byte today. */
export function routingEnabled(settings: Settings): boolean {
  return settings.sandboxSelfhostedEnabled === true;
}
