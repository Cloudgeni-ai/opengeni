import type { ResourceAuthorityScope } from "./enrollment";
import type { OrganizationComputeReach } from "./machines";
import type { SandboxBackend } from "./sandbox-capabilities";

// --- Rigs ---------------------------------------------------------------------
// Workspace-scoped, versioned sandbox machine definitions. Versions are
// append-only and content-immutable; exactly one is active per rig.

export type RigCheck = {
  name: string;
  command: string;
};

export type RigProviderImageBuildStatus = "building" | "ready" | "failed" | "unsupported";

export type RigProviderImage = {
  backend: SandboxBackend;
  provider: string;
  status: RigProviderImageBuildStatus;
  contentHash: string;
  setupHash: string;
  sourceImage: string | null;
  buildRequestId: string;
  imageId: string | null;
  imageDigest: string | null;
  artifactId: string | null;
  providerBindingKeyHash: string | null;
  coldBootValidation?:
    | {
        version: 1;
        checkedAt: string;
      }
    | undefined;
  provenance: {
    kind: "rig_verification";
    targetKind: "change" | "version";
    targetId: string;
  };
  startedAt: string;
  finishedAt: string | null;
  error: {
    code: string;
    message: string;
    retryable: boolean;
  } | null;
};

export type RigVersion = {
  id: string;
  rigId: string;
  version: number;
  image: string | null;
  setupScript: string | null;
  checks: RigCheck[];
  credentialHooks: string[];
  changelog: string | null;
  providerImages: Partial<Record<SandboxBackend, RigProviderImage>>;
  createdBy: string | null;
  active: boolean;
  createdAt: string;
};

export type RigVerificationHealth = {
  checkHealth: "passing" | "failing" | "unknown";
  lastVerifiedAt: string | null;
};

export type Rig = {
  id: string;
  accountId: string;
  workspaceId: string;
  scope: ResourceAuthorityScope;
  generation: number;
  status: "active" | "revoked";
  name: string;
  description: string | null;
  createdBy: string | null;
  activeVersion: RigVersion | null;
  activeVersionHealth?: RigVerificationHealth | null;
  versionCount: number;
  createdAt: string;
  updatedAt: string;
  /** Where it works; present only for organization rigs. */
  reach?: OrganizationComputeReach | null | undefined;
};

export type RigChangeKind = "setup_append" | "definition_edit";

export type RigChangeStatus = "proposed" | "verifying" | "merged" | "rejected" | "failed";

export type RigCheckResult = {
  name: string;
  command: string;
  exitCode: number | null;
  output?: string | undefined;
};

export type RigChangeVerification = {
  startedAt?: string | undefined;
  finishedAt?: string | undefined;
  log?: string | undefined;
  platformCheckResults?: RigCheckResult[] | undefined;
  checkResults?: RigCheckResult[] | undefined;
  [key: string]: unknown;
};

export type RigChange = {
  id: string;
  rigId: string;
  baseVersionId: string | null;
  kind: RigChangeKind;
  payload: Record<string, unknown>;
  status: RigChangeStatus;
  proposedBy: string | null;
  verification: RigChangeVerification | null;
  resultVersionId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateRigRequest = {
  scope?: ResourceAuthorityScope;
  name: string;
  description?: string | undefined;
  image?: never;
  setupScript?: string | undefined;
  checks?: RigCheck[] | undefined;
  credentialHooks?: string[] | undefined;
};

export type UpdateRigRequest = {
  name?: string | undefined;
  description?: string | null | undefined;
};

export type RigSetupAppendPayload = {
  command: string;
  note?: string | undefined;
};

export type RigDefinitionEditPayload = {
  image?: never;
  setupScript?: string | null | undefined;
  checks?: RigCheck[] | undefined;
  credentialHooks?: string[] | undefined;
  changelog?: string | null | undefined;
};

export type ProposeRigChangeRequest =
  | { kind: "setup_append"; payload: RigSetupAppendPayload }
  | { kind: "definition_edit"; payload: RigDefinitionEditPayload };
