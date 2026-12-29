import type { ConnectionMetadata } from "./connections";

export type GoogleDriveTargetScope = "user" | "workspace" | "organization";

export type ConnectorDocumentDestinationAuthority = "organization" | "workspace" | "personal";

export type ConnectorDocumentDestinationSelection = {
  authorityKind: ConnectorDocumentDestinationAuthority;
  collectionId: string | null;
};

export type ConnectorDocumentDestination = ConnectorDocumentDestinationSelection & {
  authorityAccountId: string;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
};

export type GoogleDriveSyncCadence = "manual" | "hourly" | "daily";

export type GoogleDriveReadPolicy = "allow" | "ask" | "block";

export type GoogleDriveConnectionLifecycleState =
  | "active"
  | "paused"
  | "token_revoked"
  | "app_removed"
  | "disconnected"
  | "reconnect_required"
  | "reconsent_required";

export type GoogleDriveConnectionLifecycle =
  | {
      state: Exclude<GoogleDriveConnectionLifecycleState, "app_removed">;
      recoverable: true;
      observedAt: string;
    }
  | { state: "app_removed"; recoverable: false; observedAt: string };

export type GoogleDriveSelectedSource = {
  id: string;
  name: string;
  mimeType: string;
  driveId: string | null;
  destination?: ConnectorDocumentDestination | undefined;
  /** @deprecated Missing destinations resolve to the current workspace boundary. */
  targetScope?: GoogleDriveTargetScope | undefined;
  syncCadence: GoogleDriveSyncCadence;
  syncEnabled: boolean;
  configGeneration: number;
  readPolicy: GoogleDriveReadPolicy;
  selectedAt: string;
};

export type GoogleDriveConnectionMetadata = {
  credentialRole: "google_drive_metadata";
  credentialLabel: "Google Drive read-only source sync" | "Google Drive metadata browser";
  googlePermissionId: string;
  googleEmail: string;
  googleDisplayName: string | null;
  verifiedAt: string;
  accessMode: "file_only" | "metadata_readonly" | "readonly";
  lifecycle?: GoogleDriveConnectionLifecycle | undefined;
  outputDestination?: GoogleDriveOutputDestination | undefined;
  documentDestination?: ConnectorDocumentDestination | undefined;
  selectedSources?: GoogleDriveSelectedSource[] | undefined;
  /** @deprecated Read selectedSources; retained while existing connections migrate. */
  selectedSource?: GoogleDriveSelectedSource | null | undefined;
  [key: string]: unknown;
};

export type GoogleDriveOutputDestination = {
  folderId: string;
  folderName: string;
  driveId: string | null;
  location: "my_drive" | "shared_drive";
  selectedAt: string;
};

export type GoogleDriveOAuthStartRequest = {
  connectionId?: string | undefined;
  capability?: "source_read" | "publish" | undefined;
};

export type GoogleDriveOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};

export type GoogleDriveLifecycleActionRequest = {
  action: "pause" | "resume";
  expectedVersion: number;
};

export type GoogleDriveDisconnectRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type GoogleDriveBrowseItem = {
  id: string;
  name: string;
  mimeType: string;
  kind: "folder" | "file";
  driveId: string | null;
  modifiedTime: string | null;
  size: string | null;
  webViewLink: string | null;
};

export type GoogleDriveBrowseResponse = {
  connection: ConnectionMetadata;
  parentId: string;
  current: GoogleDriveBrowseItem | null;
  items: GoogleDriveBrowseItem[];
  nextPageToken: string | null;
  incompleteSearch: boolean;
};

export type AtlassianSourceKind = "jira_project" | "confluence_space";

export type AtlassianSyncCadence = "manual" | "hourly" | "daily";

export type AtlassianReadPolicy = "allow" | "ask" | "block";

export type AtlassianConnectionLifecycle = {
  state:
    | "active"
    | "paused"
    | "token_revoked"
    | "app_removed"
    | "disconnected"
    | "reconnect_required"
    | "reconsent_required";
  recoverable: boolean;
  observedAt: string;
};

export type AtlassianSelectedSource = {
  id: string;
  cloudId: string;
  siteName: string;
  siteUrl: string;
  resourceId: string;
  key: string;
  name: string;
  kind: AtlassianSourceKind;
  destination?: ConnectorDocumentDestination | undefined;
  syncCadence: AtlassianSyncCadence;
  syncEnabled: boolean;
  configGeneration: number;
  readPolicy: AtlassianReadPolicy;
  selectedAt: string;
};

export type AtlassianConnectionMetadata = {
  credentialRole: "atlassian_knowledge";
  credentialLabel: "Atlassian read-only knowledge sync";
  atlassianAccountId: string;
  displayName: string;
  email?: string | null | undefined;
  sites: Array<{
    cloudId: string;
    name: string;
    url: string;
    products: Array<"jira" | "confluence">;
  }>;
  verifiedAt: string;
  accessMode: "readonly";
  lifecycle?: AtlassianConnectionLifecycle | undefined;
  documentDestination?: ConnectorDocumentDestination | undefined;
  selectedSources: AtlassianSelectedSource[];
  [key: string]: unknown;
};

export type AtlassianOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};

export type AtlassianLifecycleActionRequest = {
  action: "pause" | "resume";
  expectedVersion: number;
};

export type AtlassianDisconnectRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type AtlassianBrowseItem = {
  id: string;
  cloudId: string;
  siteName: string;
  siteUrl: string;
  resourceId: string;
  key: string;
  name: string;
  kind: AtlassianSourceKind;
  description: string | null;
  webUrl: string;
};

export type AtlassianBrowseResponse = {
  connection: ConnectionMetadata;
  items: AtlassianBrowseItem[];
};

export type SaveGoogleDriveSourceRequest = {
  sources: Array<Pick<GoogleDriveBrowseItem, "id" | "name" | "mimeType" | "driveId">>;
  destination?: ConnectorDocumentDestinationSelection | undefined;
  /** @deprecated Legacy requests resolve to workspace authority. */
  targetScope?: GoogleDriveTargetScope | undefined;
  syncCadence: GoogleDriveSyncCadence;
  syncEnabled: boolean;
  readPolicy: GoogleDriveReadPolicy;
};

export type GoogleDriveKnowledgeSourceItem = {
  id: string;
  name: string;
  mimeType: string;
  driveId?: string | undefined;
  sourceKind: "my_drive" | "shared_drive" | "folder";
  includeDescendants: boolean;
};

export type GoogleDriveKnowledgeSourceDestination = {
  authorityKind: ConnectorDocumentDestinationAuthority;
  authorityAccountId: string;
  authorityWorkspaceId?: string | undefined;
  authoritySubjectId?: string | undefined;
  collectionId?: string | undefined;
};

export type GoogleDriveKnowledgeSourceConfig = {
  sources: GoogleDriveKnowledgeSourceItem[];
  destination: GoogleDriveKnowledgeSourceDestination;
  syncCadence: GoogleDriveSyncCadence;
  readPolicy: GoogleDriveReadPolicy;
};

export type SaveGoogleDriveIntegrationSourceRequest = SaveGoogleDriveSourceRequest & {
  expectedVersion?: number | undefined;
  idempotencyKey: string;
};
