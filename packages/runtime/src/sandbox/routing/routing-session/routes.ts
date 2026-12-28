import { connectedMachineWorkspaceRootsEqual } from "../../selfhosted/workspace-path";
import { noteRoutedCallRouteResolved, resolveRoutedCallRoute } from "../routed-call-scope";
import { RoutingActiveRouteChangedError, RoutingWorkspaceRootChangedError } from "./errors";
import {
  type RetainedProcessRecord,
  type SharedProcessRead,
  workspaceRootForBackend,
} from "./retained-process-records";
import type {
  ActivePointer,
  ResolvedActiveBackend,
  RoutableBackendSession,
  RoutingSandboxSessionDeps,
} from "./types";

/** Recognize a stale-epoch FENCE error from a backend op so the proxy retries
 *  against the re-resolved active sandbox (the existing fenced-retry role). A
 *  selfhosted `SelfhostedControlError` carries `.fenced`; a generic fence is
 *  matched on the message as a fallback. */
export function isFenceError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  if ((error as { fenced?: unknown }).fenced === true) {
    return true;
  }
  const name =
    typeof (error as { name?: unknown }).name === "string" ? (error as { name: string }).name : "";
  const message =
    error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
  const haystack = `${name} ${message}`.toLowerCase();
  return haystack.includes("fenced") || (haystack.includes("epoch") && haystack.includes("super"));
}

function backendIdentity(
  backend: ResolvedActiveBackend | undefined,
): Readonly<Pick<ResolvedActiveBackend, "session" | "sandboxId" | "kind">> | undefined {
  return backend
    ? { session: backend.session, sandboxId: backend.sandboxId, kind: backend.kind }
    : undefined;
}

/** Which machine a call runs on now, and what happens when that changes. @internal */
export class RoutingRoutes {
  protected readonly deps: RoutingSandboxSessionDeps;
  protected readonly maxFenceRetries: number;
  private boundWorkspaceRoot: string | null;
  private boundActiveRoute: ActivePointer | null = null;
  // The resolved-backend cache. Keyed by the FULL pointer tuple
  // `(activeEpoch, activeSandboxId)` — NOT the epoch alone. A swap bumps the epoch,
  // but a pointer can also change its target id WITHOUT an epoch bump: the
  // `sessions.active_sandbox_id` FK is `ON DELETE SET NULL`, so a cascade that
  // deletes the pointed-at sandbox row nulls the id at the SAME epoch. Keying on the
  // epoch alone would then keep serving the deleted/stale backend for that epoch
  // (issue #341 §5.2 — a swap-free route to the Shape-3 symptom). Keying on the tuple
  // makes any target change — epoch-bumped OR not — invalidate the cache so the next
  // op re-resolves (and, for a null id, re-resolves the session HOME).
  private cachedEpoch: number | undefined;
  private cachedSandboxId: string | null | undefined;
  protected cached: ResolvedActiveBackend | undefined;
  private readonly homeResolutions = new Map<number, Promise<ResolvedActiveBackend>>();
  // The last-resolved backend, exposed via the `state` getter (a method-free read
  // of the active backend's `state`). Updated on every resolve.
  protected lastResolved: ResolvedActiveBackend | undefined;
  // The first backend this proxy resolved (a lazy turn's first real box).
  private firstResolved: ResolvedActiveBackend | undefined;
  /** Claimed synchronously before the first dispatch awaits, so concurrent
   * callers cannot emit duplicate first-operation observations. */
  protected firstOperationClaimed = false;
  /** Provider session ids are scoped to one backend instance. Each entry copies
   * that exact resolved route so pointer movement can never redirect stdin,
   * polling, or process-group helpers to another box. */
  protected readonly retainedProcesses = new Map<number, RetainedProcessRecord>();
  /** Private cleanup follows the exact recipient, never the current route. */
  protected readonly secretScopes = new Map<RoutableBackendSession, Set<string>>();
  /** Attempt scopes already told that this sandbox could not receive a profile. */
  protected readonly profileDeliveryNoted = new Set<string>();
  protected readonly processControlReads = new Map<number, SharedProcessRead>();
  protected readonly commandOwnerBackends = new Set<RoutableBackendSession>();
  /** Every backend whose settled op-stream results may still need a final ack.
   * Keep old epoch targets too: a mid-turn swap must not orphan the machine the
   * previous command actually ran on. */
  private readonly opStreamBackends = new Set<RoutableBackendSession>();

  constructor(deps: RoutingSandboxSessionDeps) {
    this.deps = deps;
    this.maxFenceRetries = deps.maxFenceRetries ?? 3;
    this.boundWorkspaceRoot = deps.bindActiveRouteOnFirstResolve
      ? null
      : workspaceRootForBackend(deps.defaultResolved?.session);
    this.rememberOpStreamBackend(deps.defaultResolved?.session);
    if (deps.defaultResolved?.session) this.commandOwnerBackends.add(deps.defaultResolved.session);
  }

  private rememberOpStreamBackend(session: RoutableBackendSession | undefined): void {
    if (typeof session?.finalizeOpStreamOps === "function") {
      this.opStreamBackends.add(session);
    }
  }

  /**
   * Finalize every Connected Machine backend this stable proxy dispatched to.
   * Callers own the durability point: worker turns invoke this after history is
   * persisted; one-off API calls invoke it after their result has been accepted
   * in memory. A failed backend stays registered so a later durability hook can
   * retry it. Scoped hooks retain backends for other results; the complete
   * boundary forgets successful backends.
   */
  async finalizeOpStreamOps(toolCallIds?: readonly string[]): Promise<void> {
    const failures: unknown[] = [];
    for (const backend of [...this.opStreamBackends]) {
      try {
        await backend.finalizeOpStreamOps?.(toolCallIds);
        if (toolCallIds === undefined) this.opStreamBackends.delete(backend);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "one or more routed op-stream finalizers failed");
    }
  }

  /**
   * A method-free read of the active backend's `state` (best-effort: the last
   * resolved backend, falling back to the default backend resolved at construction
   * so this is non-empty BEFORE the first op). Consumers that read `session.state`
   * (instanceId/decoration) get the active backend's state.
   *
   * CRITICAL: this returns the underlying backend's `state` OBJECT BY REFERENCE
   * (never a fresh `{}` when a backend exists). The @openai/agents SDK both READS
   * `session.state.manifest` and WRITES `session.state.manifest = nextManifest`
   * (providedSessionManifest); returning the live object by reference means those
   * property writes land on the real backend state and persist. Only when NO
   * backend has been resolved yet (no default seeded, no op dispatched) do we
   * return an empty object — and that path no longer occurs in the turn wiring,
   * which always seeds `defaultResolved`.
   */
  get state(): unknown {
    const backendState = (this.lastResolved ?? this.deps.defaultResolved)?.session.state;
    return backendState ?? {};
  }

  /** @internal The backend whose `state` the getter above returns right now:
   *  the object the SDK's provided-session manifest check reads when a run
   *  starts. The worker compares it across runs to tell whether the session
   *  moved between them; `kind` tells a real backend from a placeholder default. */
  stateBackend():
    | Readonly<Pick<ResolvedActiveBackend, "session" | "sandboxId" | "kind">>
    | undefined {
    return backendIdentity(this.lastResolved ?? this.deps.defaultResolved);
  }

  /** @internal The first backend this proxy resolved, if any. A lazy turn's
   *  proxy starts on a placeholder default, so this is its first real box. */
  firstResolvedBackend():
    | Readonly<Pick<ResolvedActiveBackend, "session" | "sandboxId" | "kind">>
    | undefined {
    return backendIdentity(this.firstResolved);
  }

  /**
   * Re-read the pointer and resolve the active backend, using the per-epoch cache.
   * The cache is keyed by `activeEpoch`: if the epoch is unchanged we return the
   * cached backend; if it moved (a swap) we re-resolve and update the cache. This
   * is THE per-call re-read that makes a mid-turn swap land on the next op.
   */
  protected async resolve(
    remainingFenceRetries = this.maxFenceRetries,
  ): Promise<ResolvedActiveBackend> {
    const resolved = await resolveRoutedCallRoute(() => this.resolveRoute(remainingFenceRetries));
    noteRoutedCallRouteResolved();
    return resolved;
  }

  /**
   * Between tool batches, before the next model request: resolve a route that
   * moved since this attempt last used it, so a move this attempt cannot serve
   * (another workspace root, or a home it cannot reach) raises its typed
   * transition at that clean boundary rather than on the first call of the
   * next batch, after the model already chose it. A move this attempt can
   * serve is adopted exactly as its next operation would adopt it.
   */
  async assertActiveRouteContinuable(): Promise<void> {
    await this.resolveRoute();
  }

  private async resolveRoute(
    remainingFenceRetries = this.maxFenceRetries,
  ): Promise<ResolvedActiveBackend> {
    const pointer = await this.deps.readPointer();
    if (
      this.boundActiveRoute &&
      (this.boundActiveRoute.activeEpoch !== pointer.activeEpoch ||
        this.boundActiveRoute.activeSandboxId !== pointer.activeSandboxId)
    ) {
      throw new RoutingActiveRouteChangedError(this.boundActiveRoute, pointer);
    }
    if (
      this.cachedEpoch === pointer.activeEpoch &&
      this.cachedSandboxId === pointer.activeSandboxId &&
      this.cached
    ) {
      return this.cached;
    }
    // Home repair may prepare the release client before publishing a handle.
    // Concurrent first operations must join that preparation, including its
    // failure, instead of each resuming/preparing the replacement independently.
    // Explicit machine routes retain their existing resolution behavior.
    if (pointer.activeSandboxId !== null)
      return await this.resolvePointer(pointer, remainingFenceRetries);
    const pending = this.homeResolutions.get(pointer.activeEpoch);
    if (pending) return await pending;
    const resolution = this.resolvePointer(pointer, remainingFenceRetries);
    this.homeResolutions.set(pointer.activeEpoch, resolution);
    try {
      return await resolution;
    } finally {
      this.homeResolutions.delete(pointer.activeEpoch);
    }
  }

  private async resolvePointer(
    pointer: ActivePointer,
    remainingFenceRetries: number,
  ): Promise<ResolvedActiveBackend> {
    const fromEpoch = this.cachedEpoch ?? pointer.activeEpoch;
    let resolved: ResolvedActiveBackend;
    try {
      resolved = await this.deps.resolveActiveBackend(pointer);
    } catch (error) {
      // A human move can retire personal-machine authority between the pointer
      // read and connection resolution. Nothing has dispatched yet. Retry only
      // when the durable route really moved, within the existing fence budget;
      // unchanged-route revocation/errors must still fail closed.
      if (remainingFenceRetries > 0) {
        const current = await this.deps.readPointer();
        if (
          current.activeEpoch !== pointer.activeEpoch ||
          current.activeSandboxId !== pointer.activeSandboxId
        ) {
          return await this.resolve(remainingFenceRetries - 1);
        }
      }
      throw error;
    }
    // Re-entrancy guard: a resolver that returns THIS proxy as the active backend
    // makes every op (exec/readFile/…) dispatch back into resolve() -> the same
    // backend -> forever (a silent async infinite recursion that HANGS the turn,
    // not a stack overflow). Fail loud instead — a wiring bug must surface as a
    // legible error, never a hung turn.
    if ((resolved.session as unknown) === this) {
      throw new Error(
        "RoutingSandboxSession.resolveActiveBackend returned the proxy itself as the active backend (re-entrancy) — the resolver must return the underlying box session, not the routing proxy.",
      );
    }
    const routed: ResolvedActiveBackend = {
      ...resolved,
      activeEpoch: pointer.activeEpoch,
    };
    if (this.deps.bindActiveRouteOnFirstResolve) {
      if (
        this.boundActiveRoute &&
        (this.boundActiveRoute.activeEpoch !== pointer.activeEpoch ||
          this.boundActiveRoute.activeSandboxId !== pointer.activeSandboxId)
      ) {
        throw new RoutingActiveRouteChangedError(this.boundActiveRoute, pointer);
      }
      this.boundActiveRoute ??= { ...pointer };
    }
    const resolvedWorkspaceRoot = workspaceRootForBackend(routed.session);
    if (this.deps.bindActiveRouteOnFirstResolve && this.boundWorkspaceRoot === null) {
      this.boundWorkspaceRoot = resolvedWorkspaceRoot;
    }
    if (
      this.boundWorkspaceRoot !== null &&
      resolvedWorkspaceRoot !== null &&
      !connectedMachineWorkspaceRootsEqual(resolvedWorkspaceRoot, this.boundWorkspaceRoot)
    ) {
      throw new RoutingWorkspaceRootChangedError(this.boundWorkspaceRoot, resolvedWorkspaceRoot);
    }
    this.rememberOpStreamBackend(routed.session);
    this.cachedEpoch = pointer.activeEpoch;
    this.cachedSandboxId = pointer.activeSandboxId;
    this.cached = routed;
    this.firstResolved ??= routed;
    this.lastResolved = routed;
    this.commandOwnerBackends.add(routed.session);
    this.deps.onTransition?.({
      type:
        this.cachedEpoch !== undefined && fromEpoch !== pointer.activeEpoch
          ? "epoch-changed"
          : "resolved",
      fromEpoch,
      toEpoch: pointer.activeEpoch,
      sandboxId: routed.sandboxId,
      kind: routed.kind,
    });
    return routed;
  }

  protected invalidate(backend: ResolvedActiveBackend): void {
    this.cachedEpoch = undefined;
    this.cachedSandboxId = undefined;
    this.cached = undefined;
    this.deps.onTransition?.({
      type: "fenced-retry",
      fromEpoch: backend.activeEpoch ?? 0,
      toEpoch: 0,
      sandboxId: backend.sandboxId,
      kind: backend.kind,
    });
  }
}
