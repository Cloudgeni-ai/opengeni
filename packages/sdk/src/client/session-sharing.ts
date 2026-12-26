import type {
  ApproveWithWorkspaceAccessRequest,
  ApproveWithWorkspaceAccessResponse,
  AddSessionLinkRequest,
  ForkSessionRequest,
  ForkSessionResponse,
  GrantSessionAdminAccessRequest,
  GrantSessionWorkspaceAccessRequest,
  SessionAccessDefault,
  SessionAdminAccess,
  SessionLink,
  SessionLinksResponse,
  SessionPullRequestResponse,
  SessionShareLink,
  SessionShareLinkList,
  SessionShareLinkState,
  SessionTenancyCreateCapabilities,
  SessionVisibility,
  SessionVisibilityChangePreview,
  SharedSession,
  UpdateSessionAccessDefaultRequest,
  UpdateSessionVisibilityRequest,
  UpdateSessionVisibilityResponse,
} from "../types";
import { sessionPath } from "./requests";
import { SessionEventsApi } from "./session-events";

/** Session visibility, share links, linked work, forks and administrator access. @internal */
export class SessionSharingApi extends SessionEventsApi {
  /** Whether this exact authenticated principal may atomically create a private session. */
  async getSessionTenancyCreateCapabilities(
    workspaceId: string,
  ): Promise<SessionTenancyCreateCapabilities> {
    return await this.requestJson<SessionTenancyCreateCapabilities>(
      "GET",
      `/v1/workspaces/${workspaceId}/session-tenancy/capabilities`,
    );
  }

  /**
   * Change an owned session between private and workspace visibility. Leftover
   * records never block it; work in progress needs `stopActiveWork`.
   */
  async updateSessionVisibility(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionVisibilityRequest,
  ): Promise<UpdateSessionVisibilityResponse> {
    return await this.requestJson<UpdateSessionVisibilityResponse>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/visibility`,
      request,
    );
  }

  /**
   * Whether the person can share a chat with a read-only link here, and their
   * live link for it (`link: null` when they haven't shared it).
   */
  async getSessionShareLink(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionShareLinkState> {
    return await this.requestJson<SessionShareLinkState>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/share-link`,
    );
  }

  /**
   * Share a chat the person started with a read-only link: anyone holding it
   * reads the conversation as it is now (the person's messages and the
   * replies, never tool details or files), without signing in. Calling it
   * again refreshes the same link with the newest messages.
   */
  async createSessionShareLink(workspaceId: string, sessionId: string): Promise<SessionShareLink> {
    return await this.requestJson<SessionShareLink>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/share-link`,
    );
  }

  /** Stop sharing a chat: its link stops working at once. */
  async revokeSessionShareLink(
    workspaceId: string,
    sessionId: string,
  ): Promise<{ revoked: boolean }> {
    return await this.requestJson<{ revoked: boolean }>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/share-link`,
    );
  }

  /**
   * A chat's Linked items (issues, pull requests, threads, records, URLs) with
   * live status where the deployment can read it. `fresh` skips the short
   * status cache.
   */
  async listSessionLinks(
    workspaceId: string,
    sessionId: string,
    options: { fresh?: boolean } = {},
  ): Promise<SessionLinksResponse> {
    return await this.requestJson<SessionLinksResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/links${options.fresh ? "?fresh=true" : ""}`,
    );
  }

  /**
   * A linked pull request's details (files, commits, discussion, checks), read
   * like its Linked status. `fresh` skips the short cache.
   */
  async getSessionPullRequest(
    workspaceId: string,
    sessionId: string,
    linkId: string,
    options: { fresh?: boolean } = {},
  ): Promise<SessionPullRequestResponse> {
    return await this.requestJson<SessionPullRequestResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/links/${encodeURIComponent(linkId)}/pull-request${options.fresh ? "?fresh=true" : ""}`,
    );
  }

  /** Link something to a chat; the same URL again updates its title. */
  async addSessionLink(
    workspaceId: string,
    sessionId: string,
    request: AddSessionLinkRequest,
  ): Promise<SessionLink> {
    return await this.requestJson<SessionLink>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/links`,
      request,
    );
  }

  /** Remove a link from a chat. */
  async removeSessionLink(
    workspaceId: string,
    sessionId: string,
    linkId: string,
  ): Promise<{ removed: boolean }> {
    return await this.requestJson<{ removed: boolean }>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/links/${encodeURIComponent(linkId)}`,
    );
  }

  /** The person's live share links in a workspace, newest first. */
  async listSessionShareLinks(workspaceId: string): Promise<SessionShareLinkList> {
    return await this.requestJson<SessionShareLinkList>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/share-links`,
    );
  }

  /** Read a shared chat by its share id, as anyone holding the link does. */
  async getSharedSession(shareId: string): Promise<SharedSession> {
    return await this.requestJson<SharedSession>(
      "GET",
      `/v1/shared-sessions/${encodeURIComponent(shareId)}`,
    );
  }

  /** Owner-only preview: what changing the audience would stop and what would still refuse it. */
  async previewSessionVisibilityChange(
    workspaceId: string,
    sessionId: string,
    visibility: SessionVisibility,
  ): Promise<SessionVisibilityChangePreview> {
    return await this.requestJson<SessionVisibilityChangePreview>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/visibility/preview?visibility=${encodeURIComponent(visibility)}`,
    );
  }

  /** Create an independent same-workspace fork with explicit destination visibility. */
  async forkSession(
    workspaceId: string,
    sessionId: string,
    request: ForkSessionRequest,
  ): Promise<ForkSessionResponse> {
    return await this.requestJson<ForkSessionResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/forks`,
      request,
    );
  }

  /** This session's admin access, and what the viewer may change about it. */
  async getSessionAdminAccess(workspaceId: string, sessionId: string): Promise<SessionAdminAccess> {
    return await this.requestJson<SessionAdminAccess>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/admin-access`,
    );
  }

  /**
   * Give your own session admin access: its agent can then do what you can
   * manage across the organization. An owner or admin, in the app, when the
   * organization allows it. It lasts one hour unless `durationHours` says
   * otherwise (1 to 720), or null for no time limit; giving it again while it
   * is on sets a new time limit from now.
   */
  async grantSessionAdminAccess(
    workspaceId: string,
    sessionId: string,
    input: GrantSessionAdminAccessRequest = {},
  ): Promise<SessionAdminAccess> {
    return await this.requestJson<SessionAdminAccess>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/admin-access`,
      input,
    );
  }

  /**
   * Give your own session full access in its workspace: its agent then makes
   * changes there as you without asking, and still asks before anything that
   * reaches further. It replaces admin access the session had, and has no time
   * limit unless `durationHours` sets one (1 to 720).
   */
  async grantSessionWorkspaceAccess(
    workspaceId: string,
    sessionId: string,
    input: GrantSessionWorkspaceAccessRequest = {},
  ): Promise<SessionAdminAccess> {
    return await this.requestJson<SessionAdminAccess>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/workspace-access`,
      input,
    );
  }

  /**
   * Approve one waiting action and give your own session full access in its
   * workspace, with no time limit: both happen, or neither. Only for you, signed
   * in, where `getSessionAdminAccess` returns `workspaceAccess.withApproval`, and
   * for an action that access covers. After a lost answer, send the same
   * `clientEventId` again.
   */
  async approveWithWorkspaceAccess(
    workspaceId: string,
    sessionId: string,
    input: ApproveWithWorkspaceAccessRequest,
  ): Promise<ApproveWithWorkspaceAccessResponse> {
    return await this.requestJson<ApproveWithWorkspaceAccessResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/workspace-access/approvals`,
      input,
    );
  }

  /**
   * End this session's admin access, and its full access in its workspace. With
   * `endedOnly`, only clear access that already reached its time limit, so
   * `ended` is null again.
   */
  async revokeSessionAdminAccess(
    workspaceId: string,
    sessionId: string,
    options: { endedOnly?: boolean } = {},
  ): Promise<SessionAdminAccess> {
    return await this.requestJson<SessionAdminAccess>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/admin-access${options.endedOnly ? "?endedOnly=true" : ""}`,
    );
  }

  /** Whether sessions you start in this workspace get full access in it from the start. */
  async getSessionAccessDefault(workspaceId: string): Promise<SessionAccessDefault> {
    return await this.requestJson<SessionAccessDefault>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/session-access-default`,
    );
  }

  /**
   * Choose it, for yourself in this workspace. It covers top-level sessions your
   * own agents create for you too, and changes no session that exists.
   */
  async updateSessionAccessDefault(
    workspaceId: string,
    input: UpdateSessionAccessDefaultRequest,
  ): Promise<SessionAccessDefault> {
    return await this.requestJson<SessionAccessDefault>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/session-access-default`,
      input,
    );
  }
}
