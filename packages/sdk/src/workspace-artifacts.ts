import type { SessionAvatar } from "@opengeni/contracts";
import type { ToolGatewayIdentity } from "./types";

export type WorkspaceArtifactSourceFile = {
  path: string;
  content: string;
};

export type WorkspaceArtifactSourceBundle = {
  entrypoint: string;
  files: WorkspaceArtifactSourceFile[];
};

export type WorkspaceArtifactVersion = {
  id: string;
  accountId: string;
  workspaceId: string;
  artifactId: string;
  revision: number;
  contentType: "text/html";
  contentSha256: string | null;
  sizeBytes: number;
  sourceSha256: string | null;
  sourceSizeBytes: number | null;
  requestedTools: ToolGatewayIdentity[];
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  sourceAttemptId: string | null;
  sourceExecutionGeneration: number | null;
  createdBySubjectId: string;
  createdAt: string;
};

/** Pin or archive a Site row in this person's own sidebar; set at least one. */
export type UpdateSiteSidebarStateRequest = {
  pinned?: boolean;
  /** Hides the row (and the conversations under it) for this person only. */
  archived?: boolean;
  /** Hides the app's sidebar badge for this person only. */
  badgeMuted?: boolean;
};

/** This person's sidebar state for one Site row. */
export type SiteSidebarStateResponse = {
  siteId: string;
  pinned: boolean;
  pinnedAt: string | null;
  archived: boolean;
  archivedAt: string | null;
  /** Absent from servers without app badges. */
  badgeMuted?: boolean;
};

/** Move a Site's sidebar row from one project to another; null is Default. */
export type UpdateSiteProjectRequest = {
  fromChannelId: string | null;
  channelId: string | null;
};

/** The result of moving a Site's sidebar row. */
export type SiteProjectResponse = {
  siteId: string;
  channelId: string | null;
  /** The Site itself moved: the row was its own project's. */
  siteMoved: boolean;
  /** The row's conversations that moved with it. */
  movedSessionIds: string[];
};

/** This person's latest recorded open of a Site, which orders its sidebar row. */
export type SiteOpenedResponse = {
  /** When the open was recorded (ISO 8601). */
  openedAt: string;
};

/**
 * One app's sidebar badge for the signed-in person: how many records that
 * need them match its badge rules (100 means 100 or more), whether someone
 * else changed it since they last opened it, and whether they muted it.
 */
export type AppBadge = { appId: string; count: number; dot: boolean; muted: boolean };

/** Every app with badge rules this person can see, including empty and muted ones. */
export type AppBadgesResponse = { badges: AppBadge[] };

/** Who can see a Site: everyone in the workspace, or only its owner ("Only me"). */
export type WorkspaceArtifactVisibility = "private" | "workspace";

export type WorkspaceArtifact = {
  id: string;
  accountId: string;
  workspaceId: string;
  slug: string;
  title: string;
  description: string | null;
  status: "active" | "archived";
  /** Absent from older servers, where every Site is visible to the workspace. */
  visibility?: WorkspaceArtifactVisibility;
  /** The person the Site belongs to; only they can change its audience. */
  ownerSubjectId?: string | null;
  /** How the app looks where it is listed, as for a chat. Absent when it has none. */
  avatar?: SessionAvatar;
  /** The workspace pinned the app. Only reads of one app say so; lists and older servers don't. */
  pinned?: boolean;
  currentVersion: WorkspaceArtifactVersion | null;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceArtifactEvent = {
  id: string;
  accountId: string;
  workspaceId: string;
  artifactId: string;
  type: "published" | "rolled_back" | "archived" | "restored";
  fromVersionId: string | null;
  toVersionId: string;
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  sourceAttemptId: string | null;
  sourceExecutionGeneration: number | null;
  actorSubjectId: string;
  reason: string;
  createdAt: string;
};

export type WorkspaceArtifactListOptions = {
  sourceSessionId?: string;
  limit?: number;
  cursor?: string;
  status?: WorkspaceArtifact["status"];
};
export type WorkspaceArtifactListResponse = {
  artifacts: WorkspaceArtifact[];
  nextCursor: string | null;
  truncated: boolean;
};
export type WorkspaceArtifactDetailResponse = {
  artifact: WorkspaceArtifact;
  versions: WorkspaceArtifactVersion[];
  events: WorkspaceArtifactEvent[];
  versionsTruncated: boolean;
  eventsTruncated: boolean;
};
/**
 * A Site and its current version without its history or who made it: what an
 * open Site view checks to see whether a new version is live.
 */
export type WorkspaceArtifactCurrentResponse = {
  artifact: WorkspaceArtifact;
};
/**
 * A short-lived ticket for an open Site view's live connection: hints when a
 * new version is live or the Site's data changed (never the data itself).
 */
export type WorkspaceArtifactLiveTicketResponse = {
  /** wss:// address of the live connection, ticket included; open it within a minute. */
  url: string;
  expiresAt: string;
  /** The Site's data change number when the ticket was issued. */
  seq: number;
};
export type WorkspaceArtifactContentResponse = {
  artifactId: string;
  versionId: string;
  contentType: "text/html";
  contentSha256: string | null;
  html: string;
  source: WorkspaceArtifactSourceBundle;
  requestedTools: ToolGatewayIdentity[];
  /**
   * A multi-file app version's asset folder: render `html` with this as its
   * `<base href>` (`injectSiteAssetBase` in `@opengeni/contracts/app-assets`).
   * Absent for a single-file app.
   */
  assetBaseUrl?: string;
};
export type WorkspaceArtifactMutationResponse = {
  artifact: WorkspaceArtifact;
  version: WorkspaceArtifactVersion;
  event: WorkspaceArtifactEvent;
  replayed: boolean;
};
export type CreateWorkspaceArtifactRequest = {
  slug?: string;
  title: string;
  description?: string | null;
  html?: string;
  uploadId?: string;
  source?: WorkspaceArtifactSourceBundle;
  requestedTools?: ToolGatewayIdentity[];
  /** Who can see the new Site. Omitted: the whole workspace. */
  visibility?: WorkspaceArtifactVisibility;
  /** The new app's icon: an emoji, icon or letters on a hue. */
  avatar?: SessionAvatar | null;
  idempotencyKey: string;
};
export type PublishWorkspaceArtifactVersionRequest = {
  title?: string;
  description?: string | null;
  html?: string;
  uploadId?: string;
  source?: WorkspaceArtifactSourceBundle;
  requestedTools?: ToolGatewayIdentity[];
  /** Omitted: the app keeps its icon. Null removes it. */
  avatar?: SessionAvatar | null;
  expectedCurrentVersionId: string;
  idempotencyKey: string;
};
export type RollbackWorkspaceArtifactRequest = {
  versionId: string;
  expectedCurrentVersionId: string;
  reason: string;
  idempotencyKey: string;
};
/** A new Site from another Site's current version. Its publication and data stay behind. */
export type DuplicateWorkspaceArtifactRequest = {
  /** Omitted: the original's title followed by "(copy)". */
  title?: string;
  idempotencyKey: string;
};
export type SetWorkspaceArtifactStatusRequest = {
  status: "active" | "archived";
  expectedCurrentVersionId: string;
  reason: string;
  idempotencyKey: string;
};
export type UpdateWorkspaceArtifactVisibilityRequest = {
  visibility: WorkspaceArtifactVisibility;
};
export type UpdateWorkspaceArtifactVisibilityResponse = {
  artifact: WorkspaceArtifact;
};
/** Set an app's icon, or remove it with null. */
export type UpdateWorkspaceArtifactAvatarRequest = {
  /** An emoji, icon or letters on a hue, as for a chat; not an image. */
  avatar: SessionAvatar | null;
};
export type UpdateWorkspaceArtifactAvatarResponse = {
  artifact: WorkspaceArtifact;
};
