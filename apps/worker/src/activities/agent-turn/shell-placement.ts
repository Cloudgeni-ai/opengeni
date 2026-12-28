import { RoutingSandboxSession } from "@opengeni/runtime";
import type { ResumedTurnSandbox } from "../../sandbox-resume/services";

/** Where a mid-turn copy for the agent's own shell is written. */
export type ShellPlacement = {
  session: unknown;
  /** True when the copy goes to the attempt's established box (the home box or
   * the machine the attempt started on). Only that box's copies are recorded
   * against the sandbox group; a copy on a machine swapped in mid-turn is not. */
  establishedBox: boolean;
  /** Stable identity of the placement, for per-attempt copy dedup. */
  key: string;
};

/**
 * Platform setup stays pinned to the box the attempt established (see the
 * stream-attempt setup session), but a copy the model is told it can open
 * "where your shell runs" must land where the shell runs now. A mid-turn
 * `sandbox_swap` to another machine with the same workspace root keeps the same
 * attempt, and its commands route to the new machine while the pinned box is no
 * longer active: a personal pinned machine then refuses the write outright
 * ("personal machine authority is no longer live"), and a shared one would take
 * a copy the shell can no longer see. Resolve the routed session's current
 * route and write through that backend when it has moved; otherwise keep the
 * established box exactly as before. The routed resolve applies the same
 * per-operation authority as any routed command.
 */
export async function resolveShellPlacement(
  sandbox: ResumedTurnSandbox,
  setupBoxSession: unknown,
): Promise<ShellPlacement> {
  const established: ShellPlacement = {
    session: setupBoxSession,
    establishedBox: true,
    key: `box:${sandbox.established.instanceId}`,
  };
  const routed = sandbox.established.session;
  // A setup session that is itself the routed session already follows the route.
  if (!(routed instanceof RoutingSandboxSession) || routed === setupBoxSession) return established;
  const active = await routed.prime();
  if (active.sandboxId === null || active.session === setupBoxSession) return established;
  return { session: active.session, establishedBox: false, key: `route:${active.sandboxId}` };
}
