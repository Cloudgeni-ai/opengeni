import type { InteractionPlacement } from "./common";

export type InteractionCredentialAuthorityRef = {
  connectionId: string;
  connectionSubjectId: string | null;
  providerDomain: string;
};

export type SiteAuthAuthority = {
  id: string;
  kind: "external_provider";
  label: string;
  adapterId: string;
  connectionId: string;
  credential: InteractionCredentialAuthorityRef | null;
};

export type SiteAuthMethod = {
  id: string;
  kind: "password" | "sso" | "magic_link" | "passkey" | "external";
  label: string;
  authorityIds: string[];
};

export type SiteAuthHealthPolicy = {
  mode: "on_use" | "maintained";
  intervalSeconds: number | null;
  automaticRepair: boolean;
};

export type SiteAuthConnectionConfiguration = {
  name: string;
  accountLabel: string;
  origins: string[];
  loginUrl: string | null;
  verificationUrlPrefixes: string[];
  authorities: SiteAuthAuthority[];
  methods: SiteAuthMethod[];
  preferredIdentityId: string | null;
  preferredPlacement: InteractionPlacement | null;
  preferredNetworkRouteId: string | null;
  healthPolicy: SiteAuthHealthPolicy;
};

export type SiteAuthConnection = SiteAuthConnectionConfiguration & {
  id: string;
  accountId: string;
  workspaceId: string;
  status: "active" | "archived";
  verificationState: "unknown" | "verified" | "needs_repair" | "failed";
  lastVerifiedAt: string | null;
  lastVerifiedUrl: string | null;
  lastCheckedAt: string | null;
  nextCheckAt: string | null;
  maintenance: {
    action: "health_check" | "repair";
    sessionId: string | null;
    dueAt: string;
    startedAt: string | null;
  } | null;
  repairCode: string | null;
  version: number;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
};

export type SiteAuthConnectionListResponse = {
  revision: number;
  connections: SiteAuthConnection[];
};

export type CreateSiteAuthConnectionRequest = SiteAuthConnectionConfiguration & {
  operationId: string;
};

export type UpdateSiteAuthConnectionRequest = Partial<SiteAuthConnectionConfiguration> & {
  operationId: string;
  expectedVersion: number;
  status?: "active" | "archived" | undefined;
};

export type SiteAuthConnectionMutationResponse = {
  connection: SiteAuthConnection;
  operationId: string;
  replayed: boolean;
};

export type AuthRun = {
  id: string;
  accountId: string;
  workspaceId: string;
  siteAuthConnectionId: string;
  browserSessionId: string;
  targetId: string;
  controllerGeneration: string;
  targetGeneration: string;
  documentGeneration: string | null;
  purpose: "authenticate" | "health_check" | "repair";
  methodId: string | null;
  authorityId: string | null;
  state:
    | "discovering"
    | "awaiting_choice"
    | "awaiting_external_action"
    | "working"
    | "verified"
    | "failed"
    | "cancelled";
  choices: Array<{ id: string; label: string; methodId: string }>;
  externalAction: {
    kind: "push" | "security_key" | "passkey" | "device" | "human" | "other";
    label: string;
    expiresAt: string | null;
  } | null;
  interventionId: string | null;
  verifiedUrl: string | null;
  failureCode: string | null;
  version: number;
  operationId: string;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
};

export type AuthRunListResponse = { runs: AuthRun[] };

export type AuthRunMutationResponse = { run: AuthRun; operationId: string; replayed: boolean };

export type StartAuthRunRequest = {
  operationId: string;
  siteAuthConnectionId: string;
  targetId: string;
  expectedTargetGeneration: string;
  expectedDocumentGeneration: string | null;
  purpose?: "authenticate" | "health_check" | "repair" | undefined;
  methodId?: string | undefined;
  authorityId?: string | undefined;
};

export type ReportAuthRunRequest = {
  operationId: string;
  expectedVersion: number;
  methodId?: string | undefined;
  authorityId?: string | undefined;
  state: "awaiting_choice" | "awaiting_external_action" | "working" | "failed" | "cancelled";
  choices?: AuthRun["choices"] | undefined;
  externalAction?: AuthRun["externalAction"] | undefined;
  failureCode?: string | null | undefined;
};

export type ExternalAuthRunRequest = {
  operationId: string;
  expectedVersion: number;
  action: "start" | "poll";
};

export type ExternalAuthRunResponse = {
  run: AuthRun;
  status: "working" | "needs_human" | "ready_to_verify" | "failed";
  operationId: string;
  replayed: boolean;
};

export type ExternalAuthInteractiveRequest = {
  operationId: string;
  expectedVersion: number;
};

export type ExternalAuthInteractiveResponse = {
  authRunId: string;
  url: string;
  expiresAt: string | null;
};

export type VerifyAuthRunRequest = { operationId: string; expectedVersion: number };
