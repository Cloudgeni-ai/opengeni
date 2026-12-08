import { RoutingSandboxSession, type ChannelASession } from "@opengeni/runtime/sandbox";
import type { ResumedTurnSandbox } from "../../sandbox-resume";
import { UNPROVISIONED_BACKEND_KIND } from "../../sandbox-routing";
import type { SandboxRuntimeState } from "./turn-context";

type TurnSandboxAccessState = Pick<
  SandboxRuntimeState,
  "resolvedSandbox" | "lazyOwnedSandbox" | "turnSandboxProvisioner"
>;

export type ResolvedTurnSandboxAccess = Readonly<{
  sandbox: ResumedTurnSandbox | null;
  session: ChannelASession;
  leaseEpoch: number;
}>;

/** The lazy wrapper remains the agent's owner even after provisioning fills
 * resolvedSandbox with the raw provider handle for capture and release. */
export function ownedTurnSandboxForAgent(sandboxState: TurnSandboxAccessState) {
  return sandboxState.lazyOwnedSandbox ?? sandboxState.resolvedSandbox?.established;
}

/** What the SDK's provided-session manifest check reads when a run starts: the
 * live backend object behind the agent's session, and whether it is a real box.
 * Before its first operation a lazy turn's routing proxy answers from a
 * placeholder whose manifest is the agent's own, so that check passes
 * vacuously and proves nothing about the box. */
export type ProvidedSessionCheck = Readonly<{ backend: object; real: boolean }>;

type BackendIdentity = Readonly<{ session: object; kind: string }> | undefined;

function checkOf(backend: BackendIdentity): ProvidedSessionCheck | null {
  return backend
    ? { backend: backend.session, real: backend.kind !== UNPROVISIONED_BACKEND_KIND }
    : null;
}

export function providedSessionCheck(session: unknown): ProvidedSessionCheck | null {
  if (session instanceof RoutingSandboxSession) return checkOf(session.stateBackend());
  return session && typeof session === "object" ? { backend: session, real: true } : null;
}

/** The first real backend a lazy turn's routing proxy resolved, if any. */
function firstResolvedRealBackend(session: unknown): object | null {
  if (!(session instanceof RoutingSandboxSession)) return null;
  const first = checkOf(session.firstResolvedBackend());
  return first?.real ? first.backend : null;
}

/**
 * Records where the attempt's live session stood. Its baseline is the first
 * real backend the attempt reached: the box its first run checked, or, when
 * that check read a lazy turn's placeholder, the first box its routing proxy
 * resolved. A later run refused on a real backend that differs from that
 * baseline, or from the last real backend a run of the attempt checked, proves
 * the session moved under the attempt (a swap or a home rebound). A refusal on
 * the baseline itself, with no other real check in between, is the agent's own
 * conflict with the box. A fresh attempt's baseline is the committed route, so
 * it cannot recover again without a new move.
 */
export function createProvidedSessionMoveTracker(readSession: () => unknown) {
  let baseline: object | null = null;
  let previousReal: object | null = null;
  let current: ProvidedSessionCheck | null = null;
  return {
    /** Call right before each SDK run starts. */
    runStarting(): void {
      const session = readSession();
      if (current?.real) previousReal = current.backend;
      current = providedSessionCheck(session);
      baseline ??= firstResolvedRealBackend(session) ?? (current?.real ? current.backend : null);
    },
    movedUnderAttempt(): boolean {
      if (!current?.real) return false;
      return (
        (baseline !== null && current.backend !== baseline) ||
        (previousReal !== null && current.backend !== previousReal)
      );
    },
  };
}

/** Join the turn's canonical sandbox boundary and return its active routed session. */
export async function resolveTurnSandboxAccess(
  sandboxState: TurnSandboxAccessState,
  sdkOwnedSandboxSession: unknown,
  unavailableMessage: string,
): Promise<ResolvedTurnSandboxAccess> {
  let sandbox = sandboxState.resolvedSandbox;
  if (!sandbox && sandboxState.turnSandboxProvisioner) {
    sandbox = await sandboxState.turnSandboxProvisioner.get();
  }

  const session = (ownedTurnSandboxForAgent(sandboxState)?.session ??
    sandbox?.established.session ??
    sdkOwnedSandboxSession) as ChannelASession | null;
  if (!session) throw new Error(unavailableMessage);

  return {
    sandbox,
    session,
    leaseEpoch: sandbox?.leaseEpoch ?? 0,
  };
}
