import { ActiveBackendUnresolvableError, SelfhostedControlError } from "@opengeni/runtime/sandbox";
import { HTTPException } from "hono/http-exception";

/**
 * The 422 a session gets when it asks for a computer or browser on a Connected
 * Machine it is not currently placed on. Name the exact way to get there so an
 * agent switches itself over instead of delegating or giving up, and keep it
 * conditional because not every session is allowed to swap.
 */
export function wrongInteractionPlacementMessage(targetSandboxId: string): string {
  return (
    "The requested Connected Machine is not the machine this session is working on, and computer and browser sessions open on that machine. " +
    `To use it, call sandbox_swap with target "${targetSandboxId}" if it is available, then retry; staying on that machine afterwards is fine.`
  );
}

/**
 * An agent can use a browser or computer that another chat opened on a
 * Connected Machine (a child given its parent's, say). When the agent's own
 * chat is not working on that machine, its request reaches the machine
 * through the other chat's route, where a personal machine refuses the
 * agent's attempt because its per-chat permission belongs to its own chat.
 * A request that names the machine is refused the same way when the agent's
 * own chat has no permission for it.
 * That is not the machine being offline: while the machine is connected,
 * answer with how this agent gets there. Null keeps the offline answer.
 * Checked only after the route found no connection, so successful requests
 * pay nothing.
 */
export async function otherChatRouteRefusal(input: {
  /** The agent chat the request's grant acts for, if any. */
  callerSessionId: unknown;
  /** The chat whose route the request took, or null when it named the machine. */
  routeSessionId: string | null;
  /** Whether the request's machine access needs an agent attempt's per-chat permission. */
  agentAttempt: boolean;
  machineSandboxId: string;
  machineConnected: () => Promise<boolean>;
}): Promise<HTTPException | null> {
  if (!input.agentAttempt) return null;
  if (typeof input.callerSessionId !== "string" || input.callerSessionId === input.routeSessionId) {
    return null;
  }
  if (!(await input.machineConnected().catch(() => false))) return null;
  return new HTTPException(422, {
    message: wrongInteractionPlacementMessage(input.machineSandboxId),
  });
}

/**
 * The chat's current machine could not be resolved before anything was sent
 * to it: offline, no longer usable from this chat, or not able to serve this
 * request. That is the chat's state, not a server failure, so it is a 409
 * that says so rather than a 500.
 */
export function activeRouteUnavailableError(error: unknown): HTTPException | null {
  const unresolvable =
    error instanceof ActiveBackendUnresolvableError
      ? error
      : error instanceof HTTPException && error.cause instanceof ActiveBackendUnresolvableError
        ? error.cause
        : null;
  if (!unresolvable) return null;
  const message =
    unresolvable.code === "offline_enrollment"
      ? "The Connected Machine this session is working on is not connected."
      : unresolvable.code === "stale_pointer"
        ? "The Connected Machine this session is working on is no longer available to it."
        : unresolvable.message;
  return new HTTPException(409, { message, cause: unresolvable });
}

/**
 * Creating a computer or browser on a Connected Machine first reaches the
 * session's current machine. When that machine is offline the request fails
 * as offline even though the requested machine may be online and the real
 * problem is that the session is placed elsewhere. Report that instead, so
 * the agent moves to the requested machine rather than giving up on it.
 * Checked only after an offline failure, so successful requests pay nothing.
 */
export async function wrongPlacementInsteadOfOffline(
  error: unknown,
  requestedSandboxId: string,
  currentSandboxId: () => Promise<string | null>,
): Promise<unknown> {
  const controlError =
    error instanceof SelfhostedControlError
      ? error
      : error instanceof HTTPException && error.cause instanceof SelfhostedControlError
        ? error.cause
        : null;
  // The current machine can also be unresolvable before any request reaches
  // it (no live connection, or no longer usable from this chat).
  const currentUnavailable =
    controlError?.agentOffline === true || activeRouteUnavailableError(error) !== null;
  if (!currentUnavailable) return error;
  const current = await currentSandboxId().catch(() => undefined);
  if (current === undefined || current === requestedSandboxId) return error;
  return new HTTPException(422, { message: wrongInteractionPlacementMessage(requestedSandboxId) });
}
