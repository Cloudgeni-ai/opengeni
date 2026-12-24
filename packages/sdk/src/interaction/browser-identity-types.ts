import type { InteractionPlacement } from "./common";

export type BrowserIdentityStatus = "active" | "archived";

export type BrowserRevisionComponentKind =
  | "chromium_profile"
  | "normalized_web_state"
  | "provider_snapshot";

export type BrowserRevisionPortability = "portable" | "provider_bound" | "placement_bound";

export type BrowserRevisionMaterialization = {
  portability: BrowserRevisionPortability;
  reason: string | null;
  platform: "linux" | "macos" | "windows" | null;
  architecture: "x64" | "arm64" | null;
  engine: "chromium" | "chrome" | "firefox" | "webkit" | "lightpanda" | "external";
  engineVersion: string | null;
  driverId: string;
  driverSchemaVersion: number;
  profileCrypto: "chromium_basic" | "chromium_mock_keychain" | "platform_bound";
  providerId: string | null;
  placement: InteractionPlacement | null;
};

export type BrowserRevisionComponent = {
  id: string;
  kind: BrowserRevisionComponentKind;
  format: string;
  artifactDigest: string;
  sizeBytes: number;
  materialization: BrowserRevisionMaterialization;
};

export type BrowserRevision = {
  id: string;
  accountId: string;
  workspaceId: string;
  identityId: string;
  parentRevisionId: string | null;
  ordinal: number;
  sourceBrowserSessionId: string;
  manifestDigest: string;
  components: BrowserRevisionComponent[];
  createdBySubjectId: string;
  createdAt: string;
};

export type BrowserIdentity = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  status: BrowserIdentityStatus;
  version: number;
  defaultRevisionId: string | null;
  /** Where the default revision's saved browser opens. Chromium encrypts a
   *  profile's sign-ins for the system that saved it. Null without a default
   *  revision. */
  opensOn: { platform: "linux" | "macos" | "windows"; architecture: "x64" | "arm64" } | null;
  headGeneration: number;
  revisionCount: number;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
};

export type BrowserIdentityListResponse = {
  revision: number;
  identities: BrowserIdentity[];
};

export type BrowserRevisionListResponse = {
  identity: BrowserIdentity;
  revisions: BrowserRevision[];
};

export type CreateBrowserIdentityRequest = {
  operationId: string;
  name: string;
};

export type UpdateBrowserIdentityRequest = {
  operationId: string;
  expectedVersion: number;
  name?: string | undefined;
  status?: BrowserIdentityStatus | undefined;
  defaultRevisionId?: string | undefined;
};

export type BrowserIdentityMutationResponse = {
  identity: BrowserIdentity;
  operationId: string;
  replayed: boolean;
};

export type PublishBrowserRevisionRequest = {
  operationId: string;
  identityId: string;
  expectedHeadGeneration: number;
  advanceDefault?: boolean | undefined;
};

export type PublishBrowserRevisionResponse = {
  identity: BrowserIdentity;
  revision: BrowserRevision;
  outcome: "saved_as_default" | "saved_not_default";
  replayed: boolean;
};
