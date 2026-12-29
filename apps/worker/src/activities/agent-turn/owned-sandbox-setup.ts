import {
  discardHeldSoftSetupFailureNotices,
  recordDeliveredDirectories,
  runOwnedSandboxSetup,
  withRunCredentialsSession,
  type CodemodeTokenWriterSession,
  type GitCredentialTokenWriterSession,
  type PreparedAgentInput,
  type RunCredentialCommandSession,
} from "@opengeni/runtime";
import { normalizeResourceMountPath } from "@opengeni/contracts";
import { recordSandboxSharedPreparation } from "../../observability-metrics/sandbox-provision";
import { recordTurnStartupPhase } from "../../observability-metrics/turn-startup";
import { createSharedRigSetupCoordinator } from "./sandbox-shared-preparation";
import {
  countSessionTurnSandboxProcessStartRestarts,
  SANDBOX_PROCESS_START_RESTART_OPERATION,
} from "@opengeni/db";
import {
  createSandboxSetupReplayGuard,
  modalSandboxBoxReplacer,
  recoverSandboxSetupFailure,
} from "./sandbox-setup-agent-failure";
import type { TurnStreamAttemptDeps } from "./stream-attempt/turn-stream";
import { ownedTurnSandboxForAgent } from "./turn-sandbox-access";
import { sandboxStartupPhaseObserver } from "./sandbox-startup-phase";

export type EagerOwnedSandboxSetupDeps = Pick<
  TurnStreamAttemptDeps,
  | "input"
  | "attempt"
  | "db"
  | "observability"
  | "runtimeCancellationSignal"
  | "sandboxState"
  | "eventing"
  | "leases"
  | "runWorkspaceMutationForSandbox"
  | "attachGitCredentialRenewal"
  | "prepareCodemodeTokenSeed"
  | "attachCodemodeTokenRenewal"
  | "attachRunCredentialRenewal"
  | "activeSandboxBackend"
  | "groupBoxBackend"
  | "turnExecutionPolicy"
  | "agent"
  | "runSettings"
  | "initialRunCredentialMaterial"
  | "initialGitCredentials"
  | "sandboxEnvironment"
  | "fileResourceDownloads"
>;

export type EagerOwnedSandboxSetupOptions = {
  /** The worker delivers this turn's file resources itself. */
  fileDownloadsMaterialized: boolean;
  /** Receives the runtime's file-failure note when the runtime delivers files. */
  preparedInput?: PreparedAgentInput;
};

/** File-download directories the worker created in one box this attempt. */
export type DeliveredSandboxDirectories = {
  /** The box they were delivered into (`leaseEpoch:instanceId`). */
  box: string;
  /** Normalized manifest paths. */
  paths: ReadonlySet<string>;
};

/** The identity file delivery records alongside the directories it created. */
export function eagerSandboxIdentity(
  sandboxState: EagerOwnedSandboxSetupDeps["sandboxState"],
): string | null {
  return sandboxIdentity(sandboxState);
}

/**
 * The directories one file delivery created in `box`: each successfully
 * delivered download's mount path, as a normalized manifest path. The delivery
 * command creates every segment of it as a real directory. A path a failed
 * download shares stays with the SDK.
 */
export function deliveredSandboxDirectories(
  box: string | null,
  downloads: readonly { fileId: string; mountPath: string }[],
  failedFileIds: ReadonlySet<string>,
): DeliveredSandboxDirectories | undefined {
  if (!box) return undefined;
  try {
    const failedPaths = new Set(
      downloads
        .filter((download) => failedFileIds.has(download.fileId))
        .map((download) => normalizeResourceMountPath(download.mountPath)),
    );
    const paths = new Set(
      downloads
        .filter((download) => !failedFileIds.has(download.fileId))
        .map((download) => normalizeResourceMountPath(download.mountPath))
        .filter((path) => !failedPaths.has(path)),
    );
    return paths.size > 0 ? { box, paths } : undefined;
  } catch {
    // Delivery normalizes the same paths first; this only ever skips the
    // shortcut, never changes how the turn goes.
    return undefined;
  }
}

/**
 * Whether this turn's platform setup runs eagerly against an owned box the
 * worker already holds. Lazy boxes run the same setup in their first-operation
 * provisioner, and connected machines receive no platform setup.
 */
export function hasEagerOwnedSandboxSetup(
  sandboxState: EagerOwnedSandboxSetupDeps["sandboxState"],
): boolean {
  return Boolean(
    sandboxState.resolvedSandbox &&
    !sandboxState.lazyOwnedSandbox &&
    ownedTurnSandboxForAgent(sandboxState),
  );
}

/**
 * Run the turn's platform setup (rig setup, credential hooks, repository
 * clones) against the eager owned box. The setup settles its workspace
 * admission before returning, so no admission stays open into the model stream.
 */
export async function runEagerOwnedSandboxSetup(
  deps: EagerOwnedSandboxSetupDeps,
  options: EagerOwnedSandboxSetupOptions,
): Promise<void> {
  const { input, sandboxState, eventing, leases, observability } = deps;
  const eagerResolvedSandbox = sandboxState.resolvedSandbox;
  const ownedEstablished = ownedTurnSandboxForAgent(sandboxState);
  if (!eagerResolvedSandbox || sandboxState.lazyOwnedSandbox || !ownedEstablished) return;
  const measure = sandboxStartupPhaseObserver({
    observability,
    provider: deps.turnExecutionPolicy.providerId,
    backend: deps.activeSandboxBackend ?? deps.groupBoxBackend,
    publish: eventing.publish,
    publishInBackground: eventing.publishInBackground,
  });
  const ownedSandboxSetupStartedAt = performance.now();
  let ownedSandboxSetupOutcome: "completed" | "failed" = "completed";
  const setupReplayGuard = createSandboxSetupReplayGuard();
  try {
    const eagerSetupSession = sandboxState.setupBoxSession ?? ownedEstablished.session;
    // The worker owns platform setup for owned boxes, so the runtime skips its
    // credential session callback. Materialize host-managed run credentials
    // before any setup command (including provider login hooks), then decorate
    // setup commands so they source the active generation.
    const runCredentialSoftFailure = await measure("credential_materialization", () =>
      deps.attachRunCredentialRenewal(
        eagerSetupSession as RunCredentialCommandSession,
        deps.initialRunCredentialMaterial,
        eagerResolvedSandbox,
      ),
    );
    const eagerCredentialSetupSession = deps.initialRunCredentialMaterial
      ? withRunCredentialsSession(eagerSetupSession as object, input.sessionId)
      : eagerSetupSession;
    // Each model stream of the attempt runs this setup again, which rewrites
    // the Codemode token file. Write the attempt's newest bearer (never the one
    // captured when the agent was built, which expires an hour after the
    // attempt started) and keep renewing exactly that bearer afterwards.
    const codemodeTokenSeed = await deps.prepareCodemodeTokenSeed();
    // Every setup write runs as a command through this fence, which lets the
    // attempt writer drain settle the setup admission even when the setup
    // itself never returns (an unanswered agent).
    const setupCommandFence = eventing.toolCancellationFenceRef.current;
    await deps.runWorkspaceMutationForSandbox(
      eagerResolvedSandbox,
      "eagerOwnedSandboxSetup",
      async () =>
        await runOwnedSandboxSetup(
          deps.agent,
          ownedEstablished.session as never,
          eagerCredentialSetupSession as never,
          {
            settings: deps.runSettings,
            environment: deps.sandboxEnvironment,
            measureSetup: measure,
            ...(codemodeTokenSeed ? { codemodeTokenSeedOverride: codemodeTokenSeed.token } : {}),
            ...(runCredentialSoftFailure
              ? { priorSoftSetupFailures: [runCredentialSoftFailure] }
              : {}),
            ...(options.preparedInput ? { preparedInput: options.preparedInput } : {}),
            ...(options.fileDownloadsMaterialized ? { fileDownloadsMaterialized: true } : {}),
            onRuntimeEvent: async (event) => {
              await leases.renewServing("runtime_event");
              if (leases.servingLost()) {
                throw new Error("Provider credential lease expired during sandbox setup");
              }
              await eventing.publish([{ type: event.type, payload: event.payload }], true);
            },
            runRigSetupScript: setupReplayGuard.runRigSetupScript,
            ...(setupCommandFence
              ? {
                  commandRunner: setupCommandFence.runSandboxCommand.bind(setupCommandFence),
                  runCancellable: setupCommandFence.runCancellable?.bind(setupCommandFence),
                }
              : {}),
            ...(sandboxState.sandboxGroupId && sandboxState.sandboxHolderId
              ? {
                  coordinateSharedRigSetup: createSharedRigSetupCoordinator({
                    db: deps.db,
                    accountId: input.accountId,
                    workspaceId: input.workspaceId,
                    sandboxGroupId: sandboxState.sandboxGroupId,
                    attemptId: input.attemptId,
                    holderId: sandboxState.sandboxHolderId,
                    sandbox: eagerResolvedSandbox,
                    ...(deps.runtimeCancellationSignal
                      ? { signal: deps.runtimeCancellationSignal }
                      : {}),
                    observe: (measurement) =>
                      recordSandboxSharedPreparation(observability, measurement),
                  }),
                }
              : {}),
          },
        ),
      undefined,
      setupCommandFence ? { commandFence: setupCommandFence } : {},
    );
    if (codemodeTokenSeed) {
      await deps.attachCodemodeTokenRenewal(
        eagerSetupSession as CodemodeTokenWriterSession,
        codemodeTokenSeed,
        eagerResolvedSandbox,
      );
    }
    await deps.attachGitCredentialRenewal(
      eagerSetupSession as GitCredentialTokenWriterSession,
      deps.initialGitCredentials,
    );
  } catch (error) {
    ownedSandboxSetupOutcome = "failed";
    // The model stream has not started, and every setup step is idempotent,
    // so an unanswered agent lets the same turn retry instead of failing it,
    // and a box that cannot start programs is restarted once per turn.
    throw await recoverSandboxSetupFailure(setupReplayGuard, error, {
      session: ownedEstablished.session,
      backend: deps.activeSandboxBackend ?? deps.groupBoxBackend,
      boxReplacement: modalSandboxBoxReplacer(deps.db, {
        backend: deps.activeSandboxBackend ?? deps.groupBoxBackend,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: sandboxState.sandboxGroupId,
        box: eagerResolvedSandbox,
        session: ownedEstablished.session,
      }),
      restartsThisTurn: async () => {
        const turnId = deps.attempt.turnId;
        // eslint-disable-next-line preserve-caught-error -- runs later as a callback, not a rethrow of the enclosing catch
        if (!turnId) throw new Error("the attempt has no turn");
        return await countSessionTurnSandboxProcessStartRestarts(deps.db, input.workspaceId, {
          sessionId: input.sessionId,
          turnId,
        });
      },
      publish: async (events) => {
        await eventing.publish(events, true);
      },
      operationName: SANDBOX_PROCESS_START_RESTART_OPERATION,
    });
  } finally {
    await measure.flush();
    recordTurnStartupPhase(observability, {
      phase: "owned_sandbox_setup",
      provider: deps.turnExecutionPolicy.providerId,
      backend: deps.activeSandboxBackend ?? deps.groupBoxBackend,
      outcome: ownedSandboxSetupOutcome,
      durationSeconds: (performance.now() - ownedSandboxSetupStartedAt) / 1_000,
      count: deps.fileResourceDownloads.length,
    });
  }
}

/**
 * The eager platform setup for each model stream of one turn attempt.
 *
 * The first stream's setup may already be running: it needs nothing from the
 * model input, so the worker starts it with file delivery and input
 * preparation instead of after them. Each later stream of the attempt runs the
 * idempotent setup again, as before.
 */
export type EagerOwnedSandboxSetup = {
  /**
   * Run, or join the already started, setup for the next model stream. The
   * directories the worker delivered into the same box are then recorded in
   * its manifest, so the SDK does not create them again before the request.
   */
  beforeModelStream(
    options: EagerOwnedSandboxSetupOptions,
    delivered?: DeliveredSandboxDirectories,
  ): Promise<void>;
  /** Resolves once a started setup has finished, whatever its outcome. */
  settled(): Promise<void>;
};

export function createEagerOwnedSandboxSetup(
  deps: EagerOwnedSandboxSetupDeps,
  start?: { fileDownloadsMaterialized: boolean },
  runSetup: typeof runEagerOwnedSandboxSetup = runEagerOwnedSandboxSetup,
): EagerOwnedSandboxSetup {
  const startedFor = start ? sandboxIdentity(deps.sandboxState) : null;
  let started: Promise<void> | null = start
    ? runSetup(deps, {
        fileDownloadsMaterialized: start.fileDownloadsMaterialized,
      })
    : null;
  // Observing the outcome here keeps an early failure from being unhandled;
  // the first model stream still awaits the original promise and rethrows it.
  const settled = started ? started.then(noop, noop) : Promise.resolve();
  const recordDelivered = (delivered: DeliveredSandboxDirectories | undefined) => {
    if (!delivered || !hasEagerOwnedSandboxSetup(deps.sandboxState)) return;
    if (sandboxIdentity(deps.sandboxState) !== delivered.box) return;
    // Setup pins the agent's manifest environment to the box's own, so read
    // the manifest after it.
    const manifest = (
      deps.agent as { defaultManifest?: Parameters<typeof recordDeliveredDirectories>[1] }
    ).defaultManifest;
    const owned = ownedTurnSandboxForAgent(deps.sandboxState);
    if (!manifest || !owned) return;
    recordDeliveredDirectories(owned.session as never, manifest, delivered.paths);
  };
  return {
    beforeModelStream: async (options, delivered) => {
      if (started) {
        const prestarted = started;
        started = null;
        await prestarted;
        // A box rebound while the setup ran (rotation, recovery) gets its
        // own setup; the prestarted one only covered the earlier box.
        // Its held notices join this stream's input when the run starts.
        if (sandboxIdentity(deps.sandboxState) === startedFor) {
          recordDelivered(delivered);
          return;
        }
        // Its setup failure notices describe the earlier box; the new box's
        // setup reports its own.
        discardHeldSoftSetupFailureNotices(deps.agent);
      }
      await runSetup(deps, options);
      recordDelivered(delivered);
    },
    settled: () => settled,
  };
}

function sandboxIdentity(sandboxState: EagerOwnedSandboxSetupDeps["sandboxState"]): string | null {
  const resolved = sandboxState.resolvedSandbox;
  return resolved ? `${resolved.leaseEpoch}:${resolved.established.instanceId}` : null;
}

function noop(): void {}
