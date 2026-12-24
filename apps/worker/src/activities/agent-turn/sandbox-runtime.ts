import {
  advanceWorkspaceGeneration,
  verifyWorkspaceMutationSettlement,
  heartbeatLeaseHolderStatus,
  readLease,
  accrueWarmSeconds,
  SandboxWorkspaceMutationFencedError,
  SandboxWorkspaceMutationOutputRejectedError,
  retainWorkspaceMutationProcess,
  retainedProviderCommandPersistence,
  SandboxRetainedProcessPromotionFencedError,
} from "@opengeni/db";
import { createProviderCommandRetainer } from "@opengeni/db/retained-provider-commands";
import {
  RoutingMutationOutcomeUnknownError,
  RoutingMutationOutputRejectedError,
  ProviderCommandStartOutcomeUnknownError,
  ProviderCommandObservationUnavailableError,
  isModalCommandStartOutcomeUnknownError,
  withModalCommandStartSignal,
  resolveModalCheckpointProviderBindingForSession,
  runManagedCodemodeClientHook,
  type EstablishedSandboxSession,
  type ProviderCommandSession,
  type RoutingRetainedProcess,
  type TurnToolCancellationFence,
} from "@opengeni/runtime";
import { ModalRouterProviderCommand } from "@opengeni/contracts";
import { isDeepStrictEqual } from "node:util";
import {
  sandboxLifecycleTransitionWaitMs,
  sandboxWarmRateMicrosPerSecond,
  type Settings,
} from "@opengeni/config";
import { createRuntimeBatcher, currentActivityContext } from "../streaming";
import type { TurnActivityServices as ActivityServices, RunAgentTurnInput } from "../types";
import { maybePersistWarmWorkspaceSnapshot } from "../../sandbox-resume/workspace-snapshot";
import { type ResumedTurnSandbox } from "../../sandbox-resume/services";
import { recordCreditMicros } from "../../observability-metrics/model-usage";
import { runtimeMetricsHooksForObservability } from "../../observability-metrics/runtime-hooks";
import {
  ChannelAPartialMutationError,
  type RunCredentialCommandSession,
} from "@opengeni/runtime/sandbox";

import { boxSnapshotsWholeMachine } from "./background-credential-handoff";
import { safeErrorDiagnostic } from "./errors/diagnostics";
import {
  shouldStartPeriodicWorkspaceSnapshot,
  releaseTurnSandboxAfterWriterDrain,
  finalizeDurableTurnOpStreams,
} from "./quiescence";
import { SandboxDeadlineRotationError } from "./sandbox-provision";
import type { AttemptIdentityState, EventingState, SandboxRuntimeState } from "./turn-context";

export type SandboxTurnRuntimeDeps = {
  input: RunAgentTurnInput;
  settings: Settings;
  db: ActivityServices["db"];
  objectStorage: ActivityServices["objectStorage"];
  observability: ActivityServices["observability"];
  cancellationSignal: AbortSignal | undefined;
  activityContext: ReturnType<typeof currentActivityContext>;
  sandboxRotationController: AbortController;
  sandboxState: SandboxRuntimeState;
  eventing: EventingState;
  attempt: AttemptIdentityState;
};

export type SandboxTurnRuntime = ReturnType<typeof createSandboxTurnRuntime>;

export type WorkspaceMutationOptions = {
  /** Every write this mutation makes runs as a command through this fence
   * (platform setup passes it as its command runner). Once the attempt's
   * writer drain has cancelled and quiesced this same fence, the mutation can
   * no longer write, so the proof-bearing release may settle its admission
   * even while the mutation itself has not returned yet. */
  commandFence?: TurnToolCancellationFence;
};

type PendingWorkspaceMutation = {
  operation: string;
  /** Set once the provider outcome is unknown; such a mutation stays fenced. */
  cause?: unknown;
  commandFence?: TurnToolCancellationFence;
};

/** Whether the attempt's writer drain proves that none of these in-flight
 * mutations can still write: each writes only through the exact fence the
 * drain cancelled and quiesced, and none has an unknown provider outcome. */
export function pendingMutationsCoveredByWriterDrain(
  pending: Iterable<PendingWorkspaceMutation>,
  drainedCommandFence: TurnToolCancellationFence | null,
): boolean {
  if (!drainedCommandFence) return false;
  for (const mutation of pending) {
    if ("cause" in mutation || mutation.commandFence !== drainedCommandFence) return false;
  }
  return true;
}

const retainInternalProviderCommand = createProviderCommandRetainer(
  retainWorkspaceMutationProcess,
  (error) => (error instanceof SandboxRetainedProcessPromotionFencedError ? error.process : null),
);

/** Only the complete runtime producer boundary supplies a command descriptor.
 * A bare SDK boundary can veto rejection, but its task/exec fields alone cannot
 * establish its sandbox, PTY or complete original invocation. */
function internalMutationUnknownCommand(
  error: unknown,
  instanceId: string,
): { unknown: boolean; command: ModalRouterProviderCommand | null } {
  const pending = [{ value: error, depth: 0 }];
  const seen = new Set<object>();
  const commands: ModalRouterProviderCommand[] = [];
  let unknown = false;
  let incomplete = false;
  for (let inspected = 0; pending.length && inspected < 128; inspected++) {
    const { value, depth } = pending.shift()!;
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    try {
      if (
        value instanceof ProviderCommandStartOutcomeUnknownError ||
        value instanceof ProviderCommandObservationUnavailableError
      ) {
        unknown = true;
        // Zod reads ordinary properties. First make a bounded own-data-only
        // copy so neither validation nor equality executes descriptor getters.
        // This contract has no arrays, functions or symbol-keyed fields.
        let remaining = 64;
        const copyCommandData = (candidate: unknown, descriptorDepth = 0): unknown => {
          if (--remaining < 0 || descriptorDepth > 4)
            throw new Error("Internal command descriptor exceeded inspection bounds");
          if (
            candidate === null ||
            candidate === undefined ||
            typeof candidate === "string" ||
            typeof candidate === "number" ||
            typeof candidate === "boolean"
          )
            return candidate;
          if (typeof candidate !== "object" || Array.isArray(candidate))
            throw new Error("Internal command descriptor is not a data object");
          const keys = Reflect.ownKeys(candidate);
          if (keys.length > 16)
            throw new Error("Internal command descriptor exceeded field bounds");
          const copy: Record<string, unknown> = Object.create(null);
          for (const key of keys) {
            const property = Object.getOwnPropertyDescriptor(candidate, key);
            if (typeof key !== "string" || !property || !("value" in property))
              throw new Error("Internal command descriptor contains a non-data field");
            copy[key] = copyCommandData(property.value, descriptorDepth + 1);
          }
          return copy;
        };
        const parsed = ModalRouterProviderCommand.safeParse(
          copyCommandData(Object.getOwnPropertyDescriptor(value, "command")?.value),
        );
        if (!parsed.success || parsed.data.sandboxId !== instanceId) incomplete = true;
        else commands.push(parsed.data);
        // This complete producer boundary owns its original SDK cause. Do not
        // reinterpret that cause's partial locator as a second command.
        continue;
      }
      const sdkUnknown = isModalCommandStartOutcomeUnknownError(value);
      if (sdkUnknown || value instanceof RoutingMutationOutcomeUnknownError) unknown = true;
      const nested: unknown[] = [];
      for (const key of ["cause", "error", "errors"] as const) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property) continue;
        if (!("value" in property)) {
          incomplete = true;
          continue;
        }
        if (key === "errors" && Array.isArray(property.value)) {
          const length = Object.getOwnPropertyDescriptor(property.value, "length")?.value;
          if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
            incomplete = true;
            continue;
          }
          if (length > 64) incomplete = true;
          for (let index = 0; index < Math.min(length, 64); index++) {
            const element = Object.getOwnPropertyDescriptor(property.value, String(index));
            if (!element || !("value" in element)) incomplete = true;
            else nested.push(element.value);
          }
        } else if (property.value !== undefined) nested.push(property.value);
      }
      if (
        sdkUnknown &&
        (nested.length === 0 ||
          Object.getOwnPropertyDescriptor(value, "taskId") ||
          Object.getOwnPropertyDescriptor(value, "execId"))
      )
        incomplete = true;
      if (depth >= 12 && nested.length) incomplete = true;
      else for (const child of nested) pending.push({ value: child, depth: depth + 1 });
    } catch {
      incomplete = true;
    }
  }
  if (pending.length) incomplete = true;
  const command = commands[0] ?? null;
  if (commands.some((candidate) => !isDeepStrictEqual(candidate, command))) incomplete = true;
  return { unknown: unknown || incomplete, command: incomplete ? null : command };
}

/**
 * Provider-deadline rotation is a preemption boundary, not a cooperative
 * snapshot boundary. Snapshotting while this attempt still owns active tools
 * can deadlock on its own unsettled mutation admission or on an earlier native
 * capture. Abort first; the ordinary attempt finalizer then drains every writer
 * and releases the holder, after which the zero-holder reaper owns the exact
 * generation capture and same-request takeover protocol.
 */
export function preemptSandboxTurnForDeadlineRotation(input: {
  controller: AbortController;
  sandboxState: Pick<SandboxRuntimeState, "deadlineRotationRequested">;
  sandboxGroupId: string;
  leaseEpoch: number;
  cancellationSignal?: AbortSignal;
}): boolean {
  if (input.controller.signal.aborted || input.cancellationSignal?.aborted) return false;
  input.sandboxState.deadlineRotationRequested = true;
  input.controller.abort(new SandboxDeadlineRotationError(input.sandboxGroupId, input.leaseEpoch));
  return true;
}

export function createSandboxTurnRuntime(deps: SandboxTurnRuntimeDeps) {
  const {
    input,
    settings,
    db,
    objectStorage,
    observability,
    cancellationSignal,
    activityContext,
    sandboxRotationController,
    sandboxState,
    eventing,
    attempt,
  } = deps;
  const commandStartSignal = cancellationSignal
    ? AbortSignal.any([cancellationSignal, sandboxRotationController.signal])
    : sandboxRotationController.signal;

  // The exact existing private release closure is the holder authority. Keep
  // its ordinary eager release, but never pass a false writer-drain proof that
  // would let releaseLeaseHolder settle an ambiguous null-outcome admission.
  //
  // A mutation still in flight is covered by the writer drain only when every
  // write it makes runs as a command through the fence that drain cancelled
  // and quiesced (platform setup): the drain stopped or durably handed off
  // each of its commands, and the cancelled fence refuses any later one, so
  // whatever the mutation still waits on (a read, an agent that stopped
  // answering) cannot write to the box. Any other in-flight or outcome-unknown
  // mutation keeps its admission fenced.
  const releaseGuards = new WeakMap<
    ResumedTurnSandbox["release"],
    {
      pending: Map<string, PendingWorkspaceMutation>;
      release: ResumedTurnSandbox["release"];
    }
  >();
  const pendingByGuard = new Set<Map<string, PendingWorkspaceMutation>>();
  sandboxState.writerDrainCoversInternalMutations = () =>
    [...pendingByGuard].every(
      (pending) =>
        pending.size === 0 ||
        pendingMutationsCoveredByWriterDrain(pending.values(), sandboxState.drainedCommandFence),
    );
  const guardSandboxRelease = (sandbox: ResumedTurnSandbox) => {
    if (typeof sandbox.release !== "function") return null;
    const original = sandbox.release;
    let guard = releaseGuards.get(original);
    if (!guard) {
      const pending = new Map<string, PendingWorkspaceMutation>();
      pendingByGuard.add(pending);
      const release: ResumedTurnSandbox["release"] = async (options) => {
        if (
          options?.workspaceWritersQuiesced &&
          pending.size &&
          !pendingMutationsCoveredByWriterDrain(pending.values(), sandboxState.drainedCommandFence)
        ) {
          await original();
          throw new RoutingMutationOutcomeUnknownError(
            "internalWorkspaceMutationDrain",
            "Internal workspace command is still outcome-unknown; its admission remains fenced until exact retention or physical settlement",
            { cause: new AggregateError([...pending.values()].map((entry) => entry.cause)) },
          );
        }
        await original(options);
      };
      guard = { pending, release };
      releaseGuards.set(original, guard);
      releaseGuards.set(release, guard);
    }
    // Rebound preparation may use a shallow copy of the published sandbox.
    // Protect every known copy of this SAME private holder release closure,
    // never another lease or a newly fabricated holder.
    for (const target of [
      sandbox,
      sandboxState.resolvedSandbox,
      sandboxState.prefetchedManagedBoxResult,
      ...(sandboxState.lateSandboxesAwaitingWriterDrain ?? []),
    ]) {
      if (target?.release === original || target?.release === guard.release)
        target.release = guard.release;
    }
    return guard;
  };

  // P1.2 ownership inversion: when sandboxOwnershipEnabled, the turn resolves
  // the one box by id from the group lease and injects it NON-OWNED into the
  // run. null when the flag is off (byte-for-byte the legacy build-and-discard
  // path) OR when the backend is "none". Released + dropped in `finally`.
  const releaseLateSandbox = async (sandbox: ResumedTurnSandbox): Promise<void> => {
    guardSandboxRelease(sandbox);
    sandboxState.lateSandboxesAwaitingWriterDrain.add(sandbox);
    // Drop the holder/timer immediately, but keep its null-outcome admissions
    // fenced until the shared attempt writer drain completes. The staged
    // release serializes a later proof-bearing call behind this one.
    await sandbox.release().catch(() => undefined);
    if (!sandboxState.attemptWritersDrained) return;
    try {
      await releaseTurnSandboxAfterWriterDrain(sandbox);
      sandboxState.lateSandboxesAwaitingWriterDrain.delete(sandbox);
    } catch (error) {
      console.error(
        "late sandbox quiesced release failed (turn outcome unaffected)",
        safeErrorDiagnostic(error),
      );
    }
  };
  const requireResolvedSandboxForMutation = (message: string): ResumedTurnSandbox => {
    if (!sandboxState.resolvedSandbox) throw new Error(message);
    return sandboxState.resolvedSandbox;
  };
  // The machine-primary SelfhostedSession (the UNWRAPPED backend, not the
  // routing proxy). Kept as a fallback finalizer; the routing proxy normally
  // aggregates it together with every machine reached after a mid-turn swap.
  // The UN-PROXIED established box session, captured BEFORE wrapTurnBoxWithRouting.
  // Platform setup (beforeAgentStart hooks + file materialization) execs against
  // THIS handle so a mid-turn sandbox_swap can never re-route those execs onto a
  // connected machine (the user's real computer).
  const finalizeTurnOpStreamOps = async (toolCallIds?: readonly string[]): Promise<void> => {
    await finalizeDurableTurnOpStreams(
      [sandboxState.lazyOwnedSandbox?.session, sandboxState.resolvedSandbox?.established.session],
      sandboxState.machinePrimarySession,
      toolCallIds,
    );
  };
  // A same-target API repair can replace the home provider while this turn is
  // alive. Keep setup/snapshot persistence on the rebound raw session while
  // preserving the SDK-owned routing proxy for eager turns. Lazy turns hold the
  // proxy separately, so their worker-side handle may replace its raw session.
  type HomeSandboxRebound = { established: EstablishedSandboxSession; leaseEpoch: number };
  const publishHomeSandbox = (current: ResumedTurnSandbox, rebound: HomeSandboxRebound): void => {
    const previousSession = current.established.session;
    const preserveRoutingProxy = previousSession !== sandboxState.setupBoxSession;
    sandboxState.setupBoxSession = rebound.established.session;
    current.leaseEpoch = rebound.leaseEpoch;
    current.established = preserveRoutingProxy
      ? {
          ...current.established,
          client: rebound.established.client,
          // Keep the stable SDK-facing proxy; only its resolver changes the
          // underlying backend. The worker's setupBoxSession above is raw.
          session: previousSession,
          sessionState: rebound.established.sessionState,
          instanceId: rebound.established.instanceId,
          backendId: rebound.established.backendId,
          ...(rebound.established.origin ? { origin: rebound.established.origin } : {}),
          ...(rebound.established.restoredArchive
            ? { restoredArchive: rebound.established.restoredArchive }
            : {}),
        }
      : rebound.established;
  };
  const rebindHomeSandbox = async (rebound: HomeSandboxRebound): Promise<void> => {
    const current = sandboxState.resolvedSandbox;
    if (!current) throw new Error("Home sandbox rebound before turn sandbox admission");
    const publish = (): void => publishHomeSandbox(current, rebound);
    if (
      rebound.established.backendId === "selfhosted" ||
      rebound.established.instanceId === current.established.instanceId
    ) {
      const previous = sandboxState.setupBoxSession;
      publish();
      // Another handle for the same box; the next replacement starts from it.
      if (
        rebound.established.backendId !== "selfhosted" &&
        boxSnapshotsWholeMachine(rebound.established.sessionState)
      ) {
        sandboxState.runFilesFollowSession?.(previous, rebound.established.session as object);
      }
      return;
    }
    const replacement = {
      ...current,
      established: rebound.established,
      leaseEpoch: rebound.leaseEpoch,
    };
    // A replacement restored from a whole-machine snapshot can bring back
    // files an earlier turn left; they go before anything runs there.
    await sandboxState.withdrawEarlierRunCredentials?.(
      rebound.established.session as RunCredentialCommandSession,
      replacement,
    );
    // An older archive may lack this worker release's selected client. Prepare
    // that client; turn-start hooks and resources are never replayed.
    // Fence the replacement itself, not the stale turn-start handle. Both
    // mutation admission and settlement precede raw-state/route publication.
    const commandFence = eventing.toolCancellationFenceRef.current;
    await runWorkspaceMutationForSandbox(replacement, "homeSandboxClientPreparation", () =>
      runManagedCodemodeClientHook(rebound.established.session as never, {
        environment: {},
        ...(commandFence
          ? { commandRunner: commandFence.runSandboxCommand.bind(commandFence) }
          : {}),
      }),
    );
    // Such a snapshot also holds the credential files of whenever it was taken.
    // This turn's own replace them before the box is published.
    if (
      sandboxState.rewriteRunFilesOnReplacement &&
      boxSnapshotsWholeMachine(rebound.established.sessionState)
    ) {
      await sandboxState.rewriteRunFilesOnReplacement(replacement, publish);
      return;
    }
    publish();
  };
  let homeSandboxRebounds: Promise<unknown> = Promise.resolve();
  // One at a time: each replacement starts from the box the last one published.
  const onHomeSandboxRebound = async (rebound: HomeSandboxRebound): Promise<void> => {
    const rebind = homeSandboxRebounds.then(async () => await rebindHomeSandbox(rebound));
    homeSandboxRebounds = rebind.catch(() => undefined);
    await rebind;
  };
  // The globally unique durable turn-attempt holder id + the group id,
  // captured so the lease heartbeat can refresh the lease TTL epoch-fenced
  // (a superseded owner self-evicts) and finally can release.
  const runWorkspaceMutationForSandbox = async <T>(
    sandbox: ResumedTurnSandbox,
    operation: string,
    mutation: () => Promise<T>,
    observePhase?: (measurement: {
      phase: "admission" | "provider" | "settlement" | "snapshot_wait";
      outcome: "completed" | "failed";
      durationSeconds: number;
    }) => void,
    options: WorkspaceMutationOptions = {},
  ): Promise<T> => {
    const observeMutationPhase = (
      phase: "admission" | "provider" | "settlement" | "snapshot_wait",
      outcome: "completed" | "failed",
      durationMs: number,
    ): void => {
      try {
        observePhase?.({
          phase,
          outcome,
          durationSeconds: Math.max(0, durationMs) / 1_000,
        });
      } catch {
        // Diagnostics must never alter workspace mutation authority.
      }
    };
    // Connected machines are the user's own persistence and never dirty the
    // cloud home archive. Every persistable raw-session write batch is fenced
    // against the exact current lease/provider before the provider sees it.
    if (sandbox.established.backendId === "selfhosted") {
      const providerStartedAt = performance.now();
      let providerOutcome: "completed" | "failed" = "failed";
      try {
        const result = await mutation();
        providerOutcome = "completed";
        return result;
      } catch (error) {
        if (error instanceof ChannelAPartialMutationError) {
          throw new RoutingMutationOutcomeUnknownError(
            operation,
            `Connected Machine workspace mutation "${operation}" partially applied before a later batch item failed; the complete operation was not replayed`,
            { cause: error },
          );
        }
        throw error;
      } finally {
        observeMutationPhase("provider", providerOutcome, performance.now() - providerStartedAt);
      }
    }
    if (
      !sandboxState.sandboxGroupId ||
      !sandboxState.sandboxHolderId ||
      !attempt.turnId ||
      attempt.executionGeneration <= 0
    ) {
      throw new Error("Workspace mutation attempted before exact turn sandbox admission");
    }
    let admissionCaptureWaitMs = 0;
    const identity = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: attempt.turnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: input.attemptId,
      holderId: sandboxState.sandboxHolderId,
      sandboxGroupId: sandboxState.sandboxGroupId,
      expectedEpoch: sandbox.leaseEpoch,
      expectedInstanceId: sandbox.established.instanceId,
      operation,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(settings),
      ...(cancellationSignal ? { waitSignal: cancellationSignal } : {}),
      ...(observePhase
        ? {
            onCaptureWait: (observation: {
              durationMs: number;
              outcome: "completed" | "failed";
            }) => {
              admissionCaptureWaitMs += Math.max(0, observation.durationMs);
              observeMutationPhase("snapshot_wait", observation.outcome, observation.durationMs);
            },
          }
        : {}),
    };
    const admissionStartedAt = performance.now();
    let admissionOutcome: "completed" | "failed" = "failed";
    let admission: Awaited<ReturnType<typeof advanceWorkspaceGeneration>>;
    try {
      admission = await advanceWorkspaceGeneration(db, identity);
      admissionOutcome = "completed";
    } catch (admissionError) {
      if (
        admissionError instanceof SandboxWorkspaceMutationFencedError &&
        admissionError.code === "rotation_in_progress" &&
        sandboxState.sandboxGroupId
      ) {
        // The lease still matches this turn's exact epoch/instance but a
        // rotation was requested. Start the same immediate preemption the
        // heartbeat would start on its next tick, so this attempt cannot keep
        // the provider generation pinned behind its own blocked mutation.
        // Best-effort and single-flight; the admission failure itself is still
        // surfaced to the caller.
        void beginRotationPreemption(
          sandbox,
          sandbox.leaseEpoch,
          sandboxState.sandboxGroupId,
        ).catch(() => undefined);
      }
      throw admissionError;
    } finally {
      observeMutationPhase(
        "admission",
        admissionOutcome,
        Math.max(0, performance.now() - admissionStartedAt - admissionCaptureWaitMs),
      );
    }
    const settleMutation = async (outcome: "resolved" | "rejected"): Promise<void> => {
      const settlementStartedAt = performance.now();
      let settlementOutcome: "completed" | "failed" = "failed";
      try {
        await verifyWorkspaceMutationSettlement(db, {
          ...identity,
          admission,
          outcome,
        });
        settlementOutcome = "completed";
      } finally {
        observeMutationPhase(
          "settlement",
          settlementOutcome,
          performance.now() - settlementStartedAt,
        );
      }
    };
    let result: T;
    const releaseGuard = guardSandboxRelease(sandbox);
    releaseGuard?.pending.set(admission.id, {
      operation,
      ...(options.commandFence ? { commandFence: options.commandFence } : {}),
    });
    const providerStartedAt = performance.now();
    let providerOutcome: "completed" | "failed" = "failed";
    try {
      result = await withModalCommandStartSignal(commandStartSignal, mutation);
      providerOutcome = "completed";
    } catch (providerError) {
      observeMutationPhase("provider", providerOutcome, performance.now() - providerStartedAt);
      const ambiguity = internalMutationUnknownCommand(providerError, identity.expectedInstanceId);
      if (ambiguity.unknown) {
        releaseGuard?.pending.set(admission.id, { operation, cause: providerError });
        if (!ambiguity.command) {
          throw new RoutingMutationOutcomeUnknownError(
            operation,
            `Platform workspace mutation "${operation}" has no unique exact command descriptor; its admission remains fenced and it was not replayed`,
            { cause: providerError },
          );
        }
        const process: RoutingRetainedProcess = {
          id: crypto.randomUUID(),
          providerSessionId: admission.workspaceGeneration,
          providerCommand: ambiguity.command,
        };
        let exactRetentionVerified = false;
        try {
          const providerBinding = await resolveModalCheckpointProviderBindingForSession(
            settings,
            sandbox.established.session,
          );
          try {
            await retainInternalProviderCommand(db, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              processId: process.id,
              providerSessionId: process.providerSessionId,
              providerCommand: ambiguity.command,
              admissionId: admission.id,
              admittedWorkspaceGeneration: admission.workspaceGeneration,
              operation,
              providerBinding,
              owner: { kind: "turn", ...identity },
            });
          } catch (promotionError) {
            if (!(promotionError instanceof SandboxRetainedProcessPromotionFencedError))
              throw promotionError;
            const durable = promotionError.process;
            if (
              durable.id !== process.id ||
              durable.providerSessionId !== process.providerSessionId ||
              durable.parentAdmissionId !== admission.id ||
              durable.accountId !== identity.accountId ||
              durable.workspaceId !== identity.workspaceId ||
              durable.sessionId !== identity.sessionId ||
              durable.leaseId !== admission.leaseId ||
              durable.sandboxGroupId !== identity.sandboxGroupId ||
              durable.ownerActorKind !== admission.actorKind ||
              durable.ownerActorId !== admission.actorId ||
              durable.ownerTurnId !== identity.turnId ||
              durable.ownerAttemptId !== identity.attemptId ||
              durable.ownerExecutionGeneration !== identity.executionGeneration ||
              durable.leaseEpoch !== identity.expectedEpoch ||
              durable.providerBackend !== "modal" ||
              durable.providerInstanceId !== identity.expectedInstanceId ||
              durable.providerBindingKey !== providerBinding.key ||
              !isDeepStrictEqual(durable.providerBinding, providerBinding.binding) ||
              durable.routeKind !== admission.routeKind ||
              durable.routeTargetId !== admission.routeTargetId ||
              durable.routeEpoch !== admission.routeEpoch ||
              durable.state !== "active"
            )
              throw promotionError;
            // The established retainer committed BOTH locator and holder before
            // rejecting stale output. Do not undo that physical retention.
          }
          const persistence = retainedProviderCommandPersistence(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            processId: process.id,
          });
          if (!isDeepStrictEqual(await persistence.load(), ambiguity.command))
            throw new Error("Internal command retention lost its exact original locator", {
              cause: providerError,
            });
          exactRetentionVerified = true;
          releaseGuard?.pending.delete(admission.id);
          (sandbox.established.session as ProviderCommandSession).bindProviderCommand?.(
            process.providerSessionId,
            ambiguity.command,
            persistence,
          );
        } catch (retentionError) {
          throw new RoutingMutationOutcomeUnknownError(
            operation,
            `Platform workspace mutation "${operation}" remains outcome-unknown and its exact retention or observer binding failed; it was not replayed`,
            {
              cause: new AggregateError([providerError, retentionError]),
              ...(exactRetentionVerified ? { retainedProcess: process } : {}),
            },
          );
        }
        throw new RoutingMutationOutcomeUnknownError(
          operation,
          `Platform workspace mutation "${operation}" has an unknown Start outcome; its exact original invocation is retained and it was not replayed`,
          { cause: providerError, retainedProcess: process },
        );
      }
      releaseGuard?.pending.delete(admission.id);
      const partialMutation = providerError instanceof ChannelAPartialMutationError;
      try {
        await settleMutation(partialMutation ? "resolved" : "rejected");
      } catch (settlementError) {
        throw new RoutingMutationOutcomeUnknownError(
          operation,
          partialMutation
            ? `Platform workspace mutation "${operation}" partially applied at the provider but lost its durable physical settlement; its outcome is unknown and it was not replayed`
            : `Platform workspace mutation "${operation}" rejected at the provider but lost its durable physical settlement; its outcome is unknown and it was not replayed`,
          { cause: settlementError },
        );
      }
      if (partialMutation) {
        throw new RoutingMutationOutcomeUnknownError(
          operation,
          `Platform workspace mutation "${operation}" partially applied before a later batch item failed; the complete operation was not replayed`,
          { cause: providerError },
        );
      }
      throw providerError;
    }
    releaseGuard?.pending.delete(admission.id);
    observeMutationPhase("provider", providerOutcome, performance.now() - providerStartedAt);
    try {
      await settleMutation("resolved");
    } catch (settlementError) {
      if (
        settlementError instanceof SandboxWorkspaceMutationOutputRejectedError &&
        settlementError.matchesPhysicalSettlement({
          accountId: identity.accountId,
          workspaceId: identity.workspaceId,
          admission,
          operation,
          outcome: "resolved",
        })
      ) {
        throw new RoutingMutationOutputRejectedError(operation, settlementError.code, {
          cause: settlementError,
        });
      }
      throw new RoutingMutationOutcomeUnknownError(
        operation,
        `Platform workspace mutation "${operation}" returned from the provider but lost its durable settlement fence; its outcome is unknown and it was not replayed`,
        { cause: settlementError },
      );
    }
    return result;
  };
  // Lease-TTL refresh timer (parallels the activity heartbeat): while the turn
  // runs it refreshes expires_at epoch-fenced so a legit multi-day turn is
  // never TTL-reaped. Cleared in finally. Only set when the flag resolved a box.
  const stopLeaseHeartbeat = (): void => {
    if (!sandboxState.leaseHeartbeatTimer) return;
    clearInterval(sandboxState.leaseHeartbeatTimer);
    sandboxState.leaseHeartbeatTimer = undefined;
  };
  // credential-renewal policy: the worker, not the model, owns renewal of run-scoped Git
  // credentials for a multi-day turn. The controller is attached only after
  // the initial seed reached a real cloud box and is drained before capture.
  // Generic host-owned run material has its own attempt-scoped renewal and
  // write handle. It is always drained and wiped before workspace capture.
  // The delegated Codemode bearer has a one-hour TTL. Renewal is attempt-
  // owned and attaches only after the initial token file reached a real
  // sandbox session; finalization drains an in-flight replacement.
  // MID-SESSION snapshot single-flight guard: the heartbeat tick fires every
  // 10s but a Modal filesystem snapshot can take longer — never overlap two
  // captures on one box. The in-flight capture's promise is held so the
  // turn-end persist can await it (its capture predates the turn's final
  // writes; landing after the fresher turn-end capture started would make
  // the atomic DB throttle discard the fresher one). Interval throttling
  // itself lives in maybePersistWarmWorkspaceSnapshot / persistWarmSnapshot.
  // The heartbeat snapshot is mid-session durability, not first-request
  // preparation. Keep it off the startup critical path until a provider
  // request has actually reached its transport boundary.
  // Turn-end capture needs the lease heartbeat to keep its holder alive, but
  // must prevent that same timer from starting another periodic snapshot
  // while it reads. This gate separates those two responsibilities.
  const flushRuntimeBatcher = async () => {
    const current = eventing.batcher as ReturnType<typeof createRuntimeBatcher> | null;
    await current?.flush().catch(() => undefined);
  };
  // Reconciliation is declared before provider routing so every turn-end path
  // can share one closure. It cannot run until `stream` exists, by which time
  // this value has been rebound to the turn's resolved model policy.
  const publishSandboxLifecycleEvents = async (sandbox: ResumedTurnSandbox): Promise<void> => {
    const established = sandbox.established;
    if (eventing.publish && established.origin && established.origin !== "resumed") {
      const lifecycleEvents: Array<{
        type: "sandbox.box.lost" | "sandbox.box.created";
        payload: unknown;
      }> = [];
      if (established.lostInstanceId) {
        lifecycleEvents.push({
          type: "sandbox.box.lost",
          payload: { sandboxId: established.lostInstanceId },
        });
      }
      lifecycleEvents.push({
        type: "sandbox.box.created",
        payload: {
          sandboxId: established.instanceId,
          hydrated: established.origin === "restored" ? "archive" : "none",
        },
      });
      await eventing.publish(lifecycleEvents).catch(() => undefined);
    }
  };
  const publishSandboxLost = async (lostSandbox: { instanceId: string }): Promise<void> => {
    if (!eventing.publish) return;
    await eventing
      .publish([
        {
          type: "sandbox.box.lost",
          payload: { sandboxId: lostSandbox.instanceId },
        },
      ])
      .catch((publishError) => {
        // The lease transition is already authoritative. A fenced/failed audit
        // append must not prevent the same logical turn from recovering.
        console.error("sandbox box lost event publish failed", safeErrorDiagnostic(publishError));
      });
  };
  /**
   * Start (single-flight) provider-deadline preemption for the established box.
   * Entered from the lease heartbeat once the lease is rotation-fenced, and
   * from a workspace-mutation admission that observed `rotation_in_progress` at
   * the same epoch/instance. The active attempt is aborted immediately instead
   * of waiting behind a turn-side snapshot: finalization first drains every
   * writer and then releases the holder, licensing the zero-holder reaper's
   * authoritative capture/takeover/termination protocol.
   *
   * `not_rotating` means the exact epoch/instance no longer carries a requested
   * rotation (holder reaped, attempt closed, epoch superseded, or draining).
   */
  const beginRotationPreemption = async (
    sandbox: ResumedTurnSandbox,
    rotationEpoch: number,
    rotationGroupId: string,
  ): Promise<"started" | "busy" | "not_rotating"> => {
    // A cancelled attempt never starts another preemption check; its
    // cancellation settlement owns the holder from here.
    if (
      sandboxState.rotationPreemptionInFlight ||
      sandboxRotationController.signal.aborted ||
      cancellationSignal?.aborted
    ) {
      return "busy";
    }
    if (sandboxState.rotationPreemptionInFlight || sandboxRotationController.signal.aborted) {
      return "busy";
    }
    let disposition: "started" | "not_rotating" = "started";
    sandboxState.rotationPreemptionInFlight = (async () => {
      const rotatingLease = await readLease(db, input.workspaceId, rotationGroupId);
      if (
        rotatingLease?.leaseEpoch !== rotationEpoch ||
        rotatingLease.instanceId !== sandbox.established.instanceId ||
        rotatingLease.rotationRequestedAt === null
      ) {
        disposition = "not_rotating";
        return;
      }

      // Close the periodic producer before marking the turn for preemption.
      // A tick that already launched a capture is joined by finalization via
      // the capture promise's physical-settlement handle.
      stopLeaseHeartbeat();
      preemptSandboxTurnForDeadlineRotation({
        controller: sandboxRotationController,
        sandboxState,
        sandboxGroupId: rotationGroupId,
        leaseEpoch: rotationEpoch,
        ...(cancellationSignal ? { cancellationSignal } : {}),
      });
    })()
      .catch((error) => {
        observability.warn("sandbox deadline rotation preemption check failed; retrying", {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sandboxGroupId: rotationGroupId,
          leaseEpoch: rotationEpoch,
          ...safeErrorDiagnostic(error),
        });
      })
      .finally(() => {
        sandboxState.rotationPreemptionInFlight = null;
      });
    await sandboxState.rotationPreemptionInFlight;
    return disposition;
  };
  const startLeaseHeartbeat = (
    sandbox: ResumedTurnSandbox,
    warmBackend: Settings["sandboxBackend"] | undefined,
  ): void => {
    if (sandboxState.leaseHeartbeatTimer) return;
    if (!sandboxState.sandboxHolderId || !sandboxState.sandboxGroupId) {
      return;
    }
    // Refresh the lease TTL on the activity-heartbeat cadence (10s, well
    // inside the 90s lease TTL). EPOCH-FENCED: a superseded owner's refresh
    // is rejected (returns false) and we stop refreshing — the box rides the
    // provider idle-timeout and the next dispatch re-establishes it. Best-
    // effort: a transient DB error must never fail the turn.
    const heartbeatEpoch = sandbox.leaseEpoch;
    const heartbeatHolderId = sandboxState.sandboxHolderId;
    const heartbeatGroupId = sandboxState.sandboxGroupId;
    // P2.1 warm-meter (tick A): while a turn runs, the heartbeat is also the
    // warm-seconds tick. GROUP+epoch+tick keyed (one box = one stream, shared
    // box metered once); epoch-fenced (a stale tick no-ops). Warm-cost is
    // metered when a per-backend rate is configured. Best-effort: a metering
    // failure must never fail the turn.
    //
    // Keyed off the EFFECTIVE backend (Stage D): a machine-primary turn has NO
    // Modal box, so it must accrue ZERO cloud warm-seconds — `selfhosted` has no
    // configured warm rate (0). Keying off turn.sandboxBackend (modal) would bill
    // cloud seconds for a box that does not exist (a real money bug). Non-machine
    // turns fall back to groupBoxBackend (the REAL box that ran): for a machine-
    // home turn that degraded to the cloud group box (swap-away / flag-off), that
    // is the deployment default (modal), so the fallback box is warm-metered at
    // the cloud rate instead of selfhosted's rate-0 (which would under-bill).
    const warmRate =
      settings.sandboxWarmBillingMode === "usage_only"
        ? 0
        : sandboxWarmRateMicrosPerSecond(
            settings,
            warmBackend ?? (sandbox.established.backendId as Settings["sandboxBackend"]),
          );
    sandboxState.leaseHeartbeatTimer = setInterval(() => {
      void heartbeatLeaseHolderStatus(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: heartbeatGroupId,
        kind: "turn",
        holderId: heartbeatHolderId,
        leaseTtlMs: settings.sandboxLeaseTtlMs,
        expectedEpoch: heartbeatEpoch,
        billingMode: settings.sandboxWarmBillingMode,
      })
        .then(async (status) => {
          if (status.fence === "funding") {
            stopLeaseHeartbeat();
            sandboxRotationController.abort(
              new Error("Insufficient workspace credits to extend paid sandbox compute"),
            );
            return;
          }
          if (status.leaseExtended) return;
          const rotation = await beginRotationPreemption(sandbox, heartbeatEpoch, heartbeatGroupId);
          if (rotation === "not_rotating") {
            // The holder was reaped, the exact attempt closed, the epoch was
            // superseded, or the lease began draining. Do not leave a dead
            // interval issuing DB writes and snapshot probes forever.
            stopLeaseHeartbeat();
          }
        })
        .catch(() => undefined);
      void accrueWarmSeconds(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: heartbeatGroupId,
        expectedEpoch: heartbeatEpoch,
        warmRateMicrosPerSecond: warmRate,
        billingMode: settings.sandboxWarmBillingMode,
        subjectId: input.sessionId,
      })
        .then((result) => {
          if (settings.sandboxWarmBillingMode === "credits") {
            recordCreditMicros(observability, "usage", result.costMicros);
          }
        })
        .catch(() => undefined);
      // MID-SESSION snapshot (sandbox-file-persistence): while the turn holds
      // the box, fold a fresh /workspace snapshot onto the lease every
      // sandboxSnapshotIntervalMs, so a box death the reaper never sees
      // (Modal hard timeout mid-busy, OOM, infra) has a recent recovery point
      // when capture succeeds. This interval is not a maximum recovery-point
      // age: live writers and failed captures can defer publication. A legit
      // multi-day turn is otherwise completely unprotected
      // (the reaper only drain-persists IDLE leases). Uses the UN-proxied box
      // session (setupBoxSession): the routing veneer could swap mid-op and a
      // selfhosted target has no persistWorkspace anyway. Best-effort +
      // single-flight; throttling lives in the helper.
      const snapshotSession = sandboxState.setupBoxSession;
      const snapshotTurnId = attempt.turnId;
      if (
        snapshotSession &&
        snapshotTurnId &&
        shouldStartPeriodicWorkspaceSnapshot({
          firstProviderRequestStarted: sandboxState.firstProviderRequestStarted,
          snapshotInFlight: Boolean(sandboxState.snapshotInFlight),
          turnEndCaptureInProgress: sandboxState.turnEndCaptureInProgress,
          deadlineRotationRequested: sandboxState.deadlineRotationRequested,
        })
      ) {
        const snapshot = maybePersistWarmWorkspaceSnapshot(
          {
            db,
            settings,
            objectStorage,
            sandboxMetrics: runtimeMetricsHooksForObservability(observability),
            observability,
          },
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: snapshotTurnId,
            attemptId: input.attemptId,
            sandboxGroupId: heartbeatGroupId,
          },
          snapshotSession,
          heartbeatEpoch,
          activityContext?.cancellationSignal,
        );
        sandboxState.snapshotInFlight = snapshot.settled;
        void snapshot
          .then(async (persisted) => {
            if (persisted && eventing.publish) {
              await eventing.publish([
                {
                  type: "sandbox.box.snapshot",
                  payload: { trigger: "heartbeat" },
                },
              ]);
            }
          })
          .catch(() => undefined);
        void snapshot.settled.then(() => {
          if (sandboxState.snapshotInFlight === snapshot.settled) {
            sandboxState.snapshotInFlight = null;
          }
        });
      }
    }, 10_000);
    if (
      "unref" in sandboxState.leaseHeartbeatTimer &&
      typeof sandboxState.leaseHeartbeatTimer.unref === "function"
    ) {
      sandboxState.leaseHeartbeatTimer.unref();
    }
  };
  return {
    releaseLateSandbox,
    requireResolvedSandboxForMutation,
    finalizeTurnOpStreamOps,
    onHomeSandboxRebound,
    runWorkspaceMutationForSandbox,
    stopLeaseHeartbeat,
    flushRuntimeBatcher,
    publishSandboxLifecycleEvents,
    publishSandboxLost,
    startLeaseHeartbeat,
  };
}
