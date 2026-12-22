import type { SessionAuthorizationActor } from "@opengeni/contracts";

export function memorySlackPublicationActor(
  actor: Extract<SessionAuthorizationActor, { kind: "agent_attempt" }>,
  sessionId: string,
  fallbackOwnerLabel: string | null,
) {
  return {
    actor: {
      kind: actor.initiator.kind === "subject" ? ("human" as const) : ("service" as const),
      subjectId: actor.initiator.subjectId,
      initiatingHumanSubjectId: actor.initiatingHumanSubjectId,
      sessionId,
      turnId: actor.turnId,
      attemptId: actor.attemptId,
    },
    ownerLabel: actor.initiator.label ?? fallbackOwnerLabel,
  };
}
