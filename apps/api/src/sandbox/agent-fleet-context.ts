import {
  HOST_SUPPORT_DEVICE_REFUSAL,
  readFrozenHostSupportOrigins,
  type AccessGrant,
  type InteractionPlacement,
} from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";
import {
  buildFleetContextForSession,
  requireLiveAgentAttemptAuthorization,
  type FleetContext,
} from "@opengeni/core";
import type { Database } from "@opengeni/db";

/** The exact live attempt a first-party agent token names, or null for any
 * other caller. */
export function exactAgentAttemptClaims(grant: AccessGrant): {
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
} | null {
  if (grant.principalKind !== "agent_attempt") return null;
  const metadata = grant.metadata ?? {};
  if (
    typeof metadata["sessionId"] !== "string" ||
    typeof metadata["turnId"] !== "string" ||
    typeof metadata["attemptId"] !== "string" ||
    typeof metadata["executionGeneration"] !== "number" ||
    !Number.isSafeInteger(metadata["executionGeneration"]) ||
    metadata["executionGeneration"] < 1 ||
    metadata["executionGeneration"] > 2_147_483_647
  ) {
    return null;
  }
  return {
    sessionId: metadata["sessionId"],
    turnId: metadata["turnId"],
    attemptId: metadata["attemptId"],
    executionGeneration: metadata["executionGeneration"],
  };
}

/**
 * Whether this caller is an agent attempt reading or steering its own chat's
 * machines. Such an attempt may list the machines its chat can use with only
 * the session permissions its sandboxes_list tool needs.
 */
export function isAgentAttemptOnOwnSession(grant: AccessGrant, sessionId: string): boolean {
  return exactAgentAttemptClaims(grant)?.sessionId === sessionId;
}

/**
 * The person whose machines an agent attempt sees on its own chat: the person
 * who started its turn, as its sandboxes_list tool resolves them. Any other
 * caller, or a turn no person started, keeps `fallbackSubjectId`.
 */
export async function machineSubjectForCaller(
  deps: { db: Database },
  grant: AccessGrant,
  sessionId: string,
  fallbackSubjectId: string,
): Promise<string> {
  if (!isAgentAttemptOnOwnSession(grant, sessionId)) return fallbackSubjectId;
  const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
  if (readFrozenHostSupportOrigins(actor.initiatorContext).length) {
    throw new HTTPException(403, { message: HOST_SUPPORT_DEVICE_REFUSAL });
  }
  return actor.initiatingHumanSubjectId ?? fallbackSubjectId;
}

/** Enrollment/control tools are separate from the fleet dispatcher. */
export async function requireMachineManagementForCaller(
  deps: { db: Database },
  grant: AccessGrant,
  sessionId?: string | null,
): Promise<void> {
  const claims = exactAgentAttemptClaims(grant);
  if (claims) {
    if (sessionId && sessionId !== claims.sessionId)
      throw new HTTPException(403, {
        message: "Machine management requires the caller's session.",
      });
    await machineSubjectForCaller(deps, grant, claims.sessionId, grant.subjectId);
  }
}

/** Use the signed caller, not the target chat, for retained operations. */
export async function isHostSupportAttempt(
  deps: { db: Database },
  grant: AccessGrant,
): Promise<boolean> {
  const claims = exactAgentAttemptClaims(grant);
  if (!claims) return false;
  const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, claims.sessionId);
  return readFrozenHostSupportOrigins(actor.initiatorContext).length > 0;
}

/** Check before mutating a retained controller, not only before dialing it. */
export async function requireInteractionPlacementForCaller(
  deps: { db: Database },
  grant: AccessGrant,
  placement: InteractionPlacement | null | undefined,
): Promise<void> {
  if (
    (placement?.kind === "connected_machine" || placement?.kind === "attached_device") &&
    (await isHostSupportAttempt(deps, grant))
  ) {
    throw new HTTPException(403, { message: HOST_SUPPORT_DEVICE_REFUSAL });
  }
}

/**
 * The fleet context an agent attempt moves or lists its own chat's machines
 * with: it acts for the person who started its turn (so their personal
 * machines are in reach, subject to the per-chat permission) under that
 * exact attempt's custody. Every agent-facing machine surface (the
 * sandbox_swap MCP tool and the swap route an agent's interaction tools call)
 * builds it here, so they resolve the same machines and refusals. Any other
 * caller gets `fallbackSubjectId` as its subject.
 */
export async function sessionFleetContextForCaller(
  deps: { db: Database },
  grant: AccessGrant,
  sessionId: string,
  fallbackSubjectId?: string,
): Promise<FleetContext> {
  const claims = exactAgentAttemptClaims(grant);
  const actor = claims
    ? await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId)
    : null;
  const subjectId = actor ? actor.initiatingHumanSubjectId : fallbackSubjectId;
  return await buildFleetContextForSession(deps, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    ...(readFrozenHostSupportOrigins(actor?.initiatorContext).length ? { hostSupport: true } : {}),
    ...(subjectId ? { subjectId } : {}),
    ...(actor && claims
      ? {
          commandAttempt: {
            turnId: claims.turnId,
            attemptId: claims.attemptId,
            executionGeneration: claims.executionGeneration,
          },
        }
      : {}),
    ...(actor?.initiatingHumanSubjectId && claims
      ? {
          attemptAuthority: {
            turnId: claims.turnId,
            attemptId: claims.attemptId,
            executionGeneration: claims.executionGeneration,
            initiatingHumanSubjectId: actor.initiatingHumanSubjectId,
          },
        }
      : {}),
  });
}
