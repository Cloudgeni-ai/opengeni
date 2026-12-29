export type InteractionIntervention = {
  id: string;
  accountId: string;
  workspaceId: string;
  resourceKind: "browser_session" | "computer_session";
  resourceId: string;
  targetId: string;
  controllerGeneration: string;
  targetGeneration: string;
  documentGeneration: string | null;
  kind: "manual_login" | "mfa" | "external_action" | "confirmation" | "other";
  reason: string;
  status: "open" | "completed" | "dismissed" | "expired" | "cancelled";
  authRunId: string | null;
  originatingSessionId: string;
  originatingTurnId: string | null;
  originatingAttemptId: string | null;
  originatingToolOperationId: string | null;
  responseActorSubjectId: string | null;
  version: number;
  operationId: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
};

export type InteractionInterventionListResponse = {
  interventions: InteractionIntervention[];
};

export type CreateInteractionInterventionRequest = {
  operationId: string;
  resourceKind: "browser_session" | "computer_session";
  resourceId: string;
  targetId: string;
  expectedControllerGeneration: string;
  expectedTargetGeneration: string;
  expectedDocumentGeneration: string | null;
  kind: InteractionIntervention["kind"];
  reason: string;
  authRunId?: string | undefined;
  expiresInSeconds?: number | undefined;
};

export type ResolveInteractionInterventionRequest = {
  operationId: string;
  expectedVersion: number;
  outcome: "completed" | "dismissed";
};

export type InteractionInterventionMutationResponse = {
  intervention: InteractionIntervention;
  operationId: string;
  replayed: boolean;
};
