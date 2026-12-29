import {
  type AccessGrant,
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  ServiceTurnInitiator,
  ServiceTurnInitiatorContext,
  type TurnInitiator,
  type TurnInitiatorContext,
} from "@opengeni/contracts";
import type { FrozenTurnInitiator, SessionCommandActor } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";

import { grantFromLimitedCredential } from "../../access/limited-credential";

export type FrozenCreationInitiator = {
  initiator?: TurnInitiator;
  context?: TurnInitiatorContext;
  actor?: Extract<SessionCommandActor, { type: "agent_attempt" }>;
};

/** Attribution is immutable accepted-work data, never the current request principal. */
export function initiatingHumanForAllowance(
  frozen: Pick<FrozenTurnInitiator, "initiator" | "initiatingHumanSubjectId">,
): string | null {
  const subjectId =
    frozen.initiatingHumanSubjectId === undefined
      ? frozen.initiator.kind === "subject"
        ? frozen.initiator.subjectId
        : null
      : frozen.initiatingHumanSubjectId;
  // Older accepted API-key turns used the subject initiator kind. They are
  // still service-funded work, not a human member's allowance.
  return subjectId?.startsWith("api_key:") ? null : subjectId;
}

export function serviceInitiatorForGrant(grant: AccessGrant): {
  initiator: ServiceTurnInitiator;
  context: ServiceTurnInitiatorContext;
} | null {
  if (!grant.serviceInitiator) {
    if (grant.serviceInitiatorContext) {
      throw new HTTPException(403, {
        message: "service initiator context requires a signed service initiator",
      });
    }
    return null;
  }
  const initiator = ServiceTurnInitiator.safeParse(grant.serviceInitiator);
  if (!initiator.success) {
    throw new HTTPException(403, {
      message: "a delegated command initiator must be a bounded service principal",
    });
  }
  const context = ServiceTurnInitiatorContext.safeParse(grant.serviceInitiatorContext ?? {});
  if (!context.success) {
    throw new HTTPException(403, {
      message: "delegated service initiator context is invalid or reserved",
    });
  }
  const callerTurnId = grant.metadata?.["turnId"];
  const callerAttemptId = grant.metadata?.["attemptId"];
  const callerExecutionGeneration = grant.metadata?.["executionGeneration"];
  if (
    callerTurnId !== undefined ||
    callerAttemptId !== undefined ||
    callerExecutionGeneration !== undefined
  ) {
    throw new HTTPException(403, {
      message: "a service initiator cannot replace an exact agent-attempt initiator",
    });
  }
  return {
    initiator: initiator.data,
    context: context.data,
  };
}

export function creationInitiatorForGrant(grant: AccessGrant): FrozenCreationInitiator {
  const serviceInitiator = serviceInitiatorForGrant(grant);
  const callerSessionId = grant.metadata?.["sessionId"];
  const callerTurnId = grant.metadata?.["turnId"];
  const callerAttemptId = grant.metadata?.["attemptId"];
  const callerExecutionGeneration = grant.metadata?.["executionGeneration"];
  const hasCallerTurnClaim =
    callerTurnId !== undefined ||
    callerAttemptId !== undefined ||
    callerExecutionGeneration !== undefined;
  if (hasCallerTurnClaim) {
    if (
      typeof callerSessionId !== "string" ||
      typeof callerTurnId !== "string" ||
      typeof callerAttemptId !== "string" ||
      typeof callerExecutionGeneration !== "number" ||
      !Number.isSafeInteger(callerExecutionGeneration) ||
      callerExecutionGeneration < 1
    ) {
      throw new HTTPException(403, {
        message: "caller attempt claims are incomplete",
      });
    }
    const actor = {
      type: "agent_attempt",
      sessionId: callerSessionId,
      turnId: callerTurnId,
      attemptId: callerAttemptId,
      executionGeneration: callerExecutionGeneration,
    } as const;
    // The DB create transaction validates this exact attempt and derives the
    // inherited subject under the same locks as the child-session insert.
    return { actor };
  }
  if (serviceInitiator) {
    return serviceInitiator;
  }
  if (
    grant.principalKind === "service" ||
    grant.principalKind === "api_key" ||
    grant.principalKind === "configured_key"
  ) {
    return {
      initiator: {
        kind: "service",
        subjectId: grant.subjectId,
        ...(grant.subjectLabel ? { label: grant.subjectLabel } : {}),
      },
      context: {},
    };
  }
  return {
    initiator: {
      kind: "subject",
      subjectId: grant.subjectId,
      ...(grant.subjectLabel ? { label: grant.subjectLabel } : {}),
    },
    context: grantFromLimitedCredential(grant) ? { [LIMITED_CREDENTIAL_CONTEXT_KEY]: true } : {},
  };
}
