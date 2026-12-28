import type { SandboxSessionLike } from "@openai/agents/sandbox";
import { sandboxShapeWarmRateFactor, sandboxSizeWarmRateFactor } from "@opengeni/config";
import type { SandboxProviderContinuityRecovery } from "@opengeni/contracts";
import { computeSandboxShapeOf, computeSandboxSizeOf } from "./compute/session";
import type { ResumeCapableClient } from "./exact-resume";
import { providerContinuityRegistration } from "./provider-continuity";
import type { WorkspaceArchiveDescriptor } from "./workspace-archive";

// ============================================================================
// The ONE resume / recovery primitive (P1.2).
//
// establishSandboxSessionFromEnvelope is the single re-establish-from-envelope
// path the stateless model leans on. Creation authority is explicit:
//
//   - `create-or-restore` is reserved for the caller that won the durable
//     cold->warming lease transition. It may create a cold box, or replace a
//     resumable box that the provider proves is gone.
//   - `resume-only` is for attached turns and API-direct operations. It may
//     resume the leased box by id, but a provider NotFound propagates to the
//     caller so the lease can be atomically marked cold. It NEVER creates.
//
// This ownership boundary is the double-spawn guard. A provider NotFound alone
// is not creation authority: many attached callers can observe the same dead id
// concurrently, while only one caller may own cold->warming.
// ============================================================================

/** A live, externally-owned sandbox session re-established from the group lease
 *  envelope. The caller injects `{client, session, sessionState}` NON-OWNED into
 *  the run (or drives session.exec/readFile/resolveExposedPort directly) and
 *  drops the handle when done — the lease, not this handle, owns the box. */
export type EstablishedSandboxSession = {
  client: unknown;
  session: unknown;
  sessionState: unknown;
  instanceId: string;
  backendId: string;
  /** How this establish reached a live box: warm reattach by id ("resumed"),
   *  fresh create ("created"), or fresh create + archive hydration
   *  ("restored"). Callers use it to emit the durable sandbox.box.* lifecycle
   *  events — box transitions were previously unrecorded, which made both
   *  2026-07-06 incidents near-unattributable. Optional so external/legacy
   *  constructors of this shape stay valid. */
  origin?: "resumed" | "created" | "restored";
  /** Set when a create-authorized reattach found the envelope's box GONE
   *  (provider NotFound) and fell through to cold-restore. */
  lostInstanceId?: string;
  /** Durable authorization used when an elected recovery owner adopted a new
   * execution wrapper over the same provider-owned workspace. Unpublished
   * failure cleanup must preserve that workspace for the next recovery owner. */
  providerContinuity?: SandboxProviderContinuityRecovery;
  /** Exact durable archive revision verified byte-for-byte after hydration. */
  restoredArchive?: WorkspaceArchiveDescriptor;
};

/** The size of the box a spawner established, and how its warm time is
 * metered and priced: a large compute box counts as `warmRateFactor` standard
 * boxes, from the shape it was created with (so it keeps its factor if the
 * large size is switched off while it runs). Every other box, including a
 * large request that fell back, is standard. */
export function establishedSandboxSizeBilling(
  settings: Parameters<typeof sandboxShapeWarmRateFactor>[0],
  established: Pick<EstablishedSandboxSession, "backendId" | "sessionState" | "session">,
): { size: "standard" | "large"; warmRateFactor: number } {
  if (established.backendId !== "compute") return { size: "standard", warmRateFactor: 1 };
  const states = [
    established.sessionState,
    (established.session as { state?: unknown } | null)?.state,
  ];
  if (!states.some((state) => computeSandboxSizeOf(state) === "large")) {
    return { size: "standard", warmRateFactor: 1 };
  }
  const shape = states.map(computeSandboxShapeOf).find((found) => found !== null) ?? null;
  return {
    size: "large",
    warmRateFactor: shape
      ? sandboxShapeWarmRateFactor(settings, shape)
      : sandboxSizeWarmRateFactor(settings),
  };
}

/**
 * Terminate an SDK-managed provider session through the declared sandbox
 * lifecycle surface. The reaper must never guess non-standard `kill` or
 * `terminate` method names: every supported SDK provider exposes one of these
 * standard operations, while provider-specific by-id rescue stays in its
 * adapter.
 */
export async function terminateManagedSandboxSession(
  client: unknown,
  sessionState: unknown,
  session: unknown,
): Promise<void> {
  const lifecycleClient = client as {
    backendId?: unknown;
    delete?: (state: never) => Promise<void>;
  };
  const lifecycleSession = session as Partial<SandboxSessionLike>;
  const options = { reason: "cleanup" };
  let firstError: unknown;
  const attempt = async (operation: (() => Promise<void>) | undefined): Promise<void> => {
    if (!operation) return;
    try {
      await operation();
    } catch (error) {
      firstError ??= error;
    }
  };
  const runPreStopHooks =
    typeof lifecycleSession.runPreStopHooks === "function"
      ? lifecycleSession.runPreStopHooks.bind(lifecycleSession)
      : undefined;
  const preStop =
    typeof lifecycleSession.preStop === "function"
      ? lifecycleSession.preStop.bind(lifecycleSession)
      : undefined;
  const stop =
    typeof lifecycleSession.stop === "function"
      ? lifecycleSession.stop.bind(lifecycleSession)
      : undefined;
  const shutdown =
    typeof lifecycleSession.shutdown === "function"
      ? lifecycleSession.shutdown.bind(lifecycleSession)
      : undefined;
  const deleteSession =
    typeof lifecycleSession.delete === "function"
      ? lifecycleSession.delete.bind(lifecycleSession)
      : undefined;
  const close =
    typeof lifecycleSession.close === "function"
      ? lifecycleSession.close.bind(lifecycleSession)
      : undefined;

  // Mirror the Agents SDK's provider-neutral cleanupSandboxSession contract.
  // Agents SDK 0.14.3 does not publicly export that helper, so this agent-loop-free leaf
  // keeps the same small sequence locally. Prefer the live session lifecycle:
  // it owns registered pre-stop hooks and provider cleanup semantics. The
  // state-only client.delete contract is a fallback when no session teardown
  // operation exists.
  await attempt(runPreStopHooks);
  await attempt(preStop ? async () => await preStop(options) : undefined);
  await attempt(stop ? async () => await stop(options) : undefined);
  await attempt(shutdown ? async () => await shutdown(options) : undefined);
  await attempt(deleteSession ? async () => await deleteSession(options) : undefined);
  const hasProviderTeardown = Boolean(stop || shutdown || deleteSession);
  if (!hasProviderTeardown && close) {
    await attempt(close);
  } else if (
    !hasProviderTeardown &&
    !close &&
    typeof lifecycleClient.delete === "function" &&
    sessionState !== undefined &&
    sessionState !== null
  ) {
    await attempt(async () => await lifecycleClient.delete!(sessionState as never));
  }
  if (firstError) throw firstError;
  if (
    hasProviderTeardown ||
    close ||
    (typeof lifecycleClient.delete === "function" &&
      sessionState !== undefined &&
      sessionState !== null)
  ) {
    return;
  }

  const backendId =
    typeof lifecycleClient.backendId === "string" ? lifecycleClient.backendId : "unknown";
  throw new Error(`Sandbox backend ${backendId} exposes no teardown lifecycle operation`);
}

export type SandboxCreatedCallback = (established: EstablishedSandboxSession) => Promise<void>;

/** Terminate a provider handle that never became durable warm ownership. A
 * continuity-adopted Docker wrapper is removed while its durable host
 * workspace remains available to the next elected recovery owner. */
export async function terminateUnpublishedSandboxSession(
  established: EstablishedSandboxSession,
): Promise<void> {
  if (established.providerContinuity) {
    const continuity = providerContinuityRegistration(established.providerContinuity.backend);
    if (
      continuity?.kind === established.providerContinuity.kind &&
      continuity.keyFromState(established.sessionState) ===
        established.providerContinuity.continuityKey
    ) {
      continuity.preserveWorkspaceForDiscard(established.session, established.sessionState);
    }
  }
  await terminateManagedSandboxSession(
    established.client,
    established.sessionState,
    established.session,
  );
}

export async function terminateCreatedSandbox(
  client: ResumeCapableClient,
  session: unknown,
  sessionState: unknown,
): Promise<void> {
  try {
    await terminateManagedSandboxSession(client, sessionState, session);
  } catch {
    /* best-effort */
  }
}
