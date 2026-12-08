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

export function providedSessionCheck(session: unknown): ProvidedSessionCheck | null {
  if (session instanceof RoutingSandboxSession) {
    const backend = session.stateBackend();
    return backend
      ? { backend: backend.session, real: backend.kind !== UNPROVISIONED_BACKEND_KIND }
      : null;
  }
  return session && typeof session === "object" ? { backend: session, real: true } : null;
}

/**
 * Records the check each SDK run of an attempt starts with. A run refused by
 * that check after the previous run passed it against a real box, on a
 * different backend, proves the session moved between the runs (a swap or a
 * home rebound). Anything else (a first run, a vacuous previous check, the same
 * backend) is a conflict the agent has with the box itself.
 */
export function createProvidedSessionMoveTracker(readSession: () => unknown) {
  let previous: ProvidedSessionCheck | null = null;
  let current: ProvidedSessionCheck | null = null;
  return {
    /** Call right before each SDK run starts. */
    runStarting(): void {
      previous = current;
      current = providedSessionCheck(readSession());
    },
    movedSincePreviousRun(): boolean {
      return Boolean(previous?.real && current && previous.backend !== current.backend);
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
