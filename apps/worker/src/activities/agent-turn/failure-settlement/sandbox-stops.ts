import {
  readSessionTurnSandboxBoxNotSaved,
  recordCapacityReleaseRefusal,
  sandboxCapacityLine,
  slowCapacityReleaseLine,
} from "@opengeni/db";
import {
  isSandboxMachineReplacing,
  sandboxCapacityRefusal,
  sandboxLifecycleTransitionDiagnostic,
} from "../errors/sandbox-failures";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import { SandboxBoxNotSavedError } from "../sandbox-setup-agent-failure";
import type { AttemptIdentityState } from "../turn-context";
import type { TurnFailureDeps } from "./deps";

/**
 * The turn's place in its sandbox backend's capacity line after this refusal:
 * the ticket its previous attempt parked with when the line has not reached
 * it yet (a person's message released it early), otherwise a new one at the
 * back, after the line slowed if this refusal is news about its pace. Null
 * when the failure names no backend. A large box needs more room than a
 * standard one, so its refusal waits in its own line and never holds standard
 * turns back; the refused box's size decides (sandboxCapacityRefusal). A
 * turn whose refusal slowed its line recently does not slow it again, so one
 * box that cannot be placed while others can never holds the line back.
 */
export async function sandboxCapacityLinePlace(
  db: Parameters<typeof recordCapacityReleaseRefusal>[0],
  error: unknown,
  attempt: Pick<
    AttemptIdentityState,
    "sandboxCapacityWait" | "subscriptionCapacityRelease" | "executionGeneration"
  >,
): Promise<{
  backend: string;
  size?: "large";
  ticket: number;
  holdMs: number;
  slowedAt?: number;
  slows?: number;
} | null> {
  const refusal = sandboxCapacityRefusal(error);
  if (!refusal) return null;
  const { backend, size } = refusal;
  const held = attempt.sandboxCapacityWait;
  const continuing =
    held !== undefined &&
    held.backend === backend &&
    held.size === size &&
    held.executionGeneration + 1 === attempt.executionGeneration;
  const place = await recordCapacityReleaseRefusal(db, {
    line: sandboxCapacityLine(backend, size),
    ...(continuing
      ? {
          ticket: held.ticket,
          ...(held.slowedAt !== undefined ? { slowedAtMs: held.slowedAt } : {}),
          ...(held.slows !== undefined ? { slows: held.slows } : {}),
        }
      : {}),
  });
  // A turn its subscription pool's line just released found no room: that
  // line slows down too, so the pool's backlog follows the fleet's capacity
  // instead of piling into this line.
  const released = attempt.subscriptionCapacityRelease;
  if (released && released.executionGeneration + 1 === attempt.executionGeneration) {
    await slowCapacityReleaseLine(db, { line: released.line, ticket: released.ticket }).catch(
      (lineError: unknown) => {
        console.warn("subscription release line unavailable", safeErrorDiagnostic(lineError));
      },
    );
  }
  return {
    backend,
    ...(size ? { size } : {}),
    ticket: place.ticket,
    holdMs: place.holdMs,
    ...(place.slowedAtMs !== undefined ? { slowedAt: place.slowedAtMs } : {}),
    ...(place.slows !== undefined ? { slows: place.slows } : {}),
  };
}

/**
 * A turn waiting on the replacement of a Modal box that could not start
 * programs, released because a drain could not save that box (see
 * releaseSandboxProcessStartReplacementWaiters), comes back fenced by the same
 * rotation. It stops with clear copy instead of waiting on saves that keep
 * failing, and so does a person's retry fenced by the same box; the box stays
 * fenced, so no turn reuses it. Any other failure, including the attempt that
 * requested the replacement, is returned as is.
 */
export async function sandboxBoxNotSavedStop(
  deps: Pick<TurnFailureDeps, "error" | "db" | "input"> & {
    attempt: Pick<TurnFailureDeps["attempt"], "turnId">;
  },
  reader: typeof readSessionTurnSandboxBoxNotSaved = readSessionTurnSandboxBoxNotSaved,
): Promise<unknown> {
  const { error, db, input, attempt } = deps;
  const transition = sandboxLifecycleTransitionDiagnostic(error);
  // The box stays fenced by its rotation, or by a drain capture retrying.
  if (
    !transition ||
    transition.reason === "provider_recovery_in_progress" ||
    !attempt.turnId ||
    isSandboxMachineReplacing(error)
  ) {
    return error;
  }
  const replaced = await reader(db, input.workspaceId, {
    sessionId: input.sessionId,
    turnId: attempt.turnId,
  }).catch(() => null);
  return replaced &&
    replaced.sandboxGroupId === transition.sandboxGroupId &&
    replaced.leaseEpoch === transition.leaseEpoch
    ? new SandboxBoxNotSavedError()
    : error;
}
