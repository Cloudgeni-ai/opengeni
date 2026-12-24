import type {
  SiteAbuseReport,
  SiteAuthAuthorizeRequest,
  SiteAuthAuthorizeResponse,
  SiteHostnameAvailability,
  SiteLimitProfile,
  SitePlatformUsage,
  SitePublication,
  SitePublicationLink,
  SitePublishWarningFix,
  SiteTakedownRequest,
  UpsertSitePublicationRequest,
} from "@opengeni/contracts";
import type {
  AppBadgesResponse,
  SiteOpenedResponse,
  SiteProjectResponse,
  SiteSidebarStateResponse,
  UpdateSiteProjectRequest,
  UpdateSiteSidebarStateRequest,
} from "../workspace-artifacts";
import { SiteDataApi, siteDataPath } from "./site-data";

/** Published sites: viewers, publication, limits and abuse reports. @internal */
export class SitesApi extends SiteDataApi {
  /**
   * The signed-in person's app sidebar badges: each app with badge rules they
   * can see, with its count, its changed-since-opened dot and their mute.
   * Counts cover only records the person can read. Needs `artifacts:read`;
   * servers without app badges answer 404.
   */
  async listAppBadges(workspaceId: string): Promise<AppBadgesResponse> {
    return this.requestJson("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-badges`);
  }

  /**
   * Record that this person opened a Site, which lists it in their sidebar.
   * Opening is not activity, so it does not move the row. Personal; needs
   * `artifacts:read`.
   */
  async recordSiteOpened(workspaceId: string, siteId: string): Promise<SiteOpenedResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/opened`,
    );
  }
  /**
   * Pin or archive a Site row in this person's own sidebar. Personal like a
   * session pin; archive never unpublishes the Site. Opening the Site again
   * restores an archived row. Needs `artifacts:read`.
   */
  async updateSiteSidebarState(
    workspaceId: string,
    siteId: string,
    request: UpdateSiteSidebarStateRequest,
  ): Promise<SiteSidebarStateResponse> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/sidebar`,
      request,
    );
  }

  /**
   * Move a Site's sidebar row from one project to another (null is Default),
   * like moving a chat: its conversations in that project move with it, and the
   * Site itself moves for everyone when the row is its own project's. Needs
   * `sessions:control`; the Site stays published and in Artifacts.
   */
  async updateSiteProject(
    workspaceId: string,
    siteId: string,
    request: UpdateSiteProjectRequest,
  ): Promise<SiteProjectResponse> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/channel`,
      request,
    );
  }

  /** Console/owner-authorized agent only. Never available through the Site frame bridge. */
  async listSiteSessionAccess(
    workspaceId: string,
    siteId: string,
  ): Promise<{ sessionIds: string[] }> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/session-access`,
    );
  }

  async setSiteSessionAccess(
    workspaceId: string,
    siteId: string,
    sessionId: string,
    allowed: boolean,
  ): Promise<{ siteId: string; sessionId: string; allowed: boolean }> {
    return this.requestJson(
      allowed ? "PUT" : "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/session-access/${encodeURIComponent(sessionId)}`,
    );
  }

  /**
   * A Site's web publication: hostname, access, embedded agent, limits,
   * status and moderation. 404 `site_not_published` when the Site was never
   * published; 404 `sites_publishing_disabled` when the deployment has no
   * Sites domain.
   */
  async getSitePublication(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "GET",
      sitePublicationPath(workspaceId, siteId),
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Where a Site is published: its primary public URL, hostname and status.
   * Anyone who can open the Site reads it; the publication's settings need
   * `getSitePublication`. 404 `site_not_published` when the Site was never
   * published; 404 `sites_publishing_disabled` when the deployment has no
   * Sites domain.
   */
  async getSitePublicationLink(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublicationLink> {
    return await this.requestJson<SitePublicationLink>(
      "GET",
      `${sitePublicationPath(workspaceId, siteId)}/link`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Publish a Site on its own hostname or change its publication. Omitted
   * fields keep their current values. 409 `site_hostname_taken` when the
   * label belongs to another Site; 403 when the Site is Only me or the
   * caller cannot manage it.
   */
  async updateSitePublication(
    workspaceId: string,
    siteId: string,
    request: UpsertSitePublicationRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "PUT",
      sitePublicationPath(workspaceId, siteId),
      request,
      undefined,
      options,
    );
  }

  /** Stop serving a published Site. Its hostname stays held for the workspace. */
  async unpublishSite(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "DELETE",
      sitePublicationPath(workspaceId, siteId),
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Apply a readiness warning's one-click fix (`publication.warnings[].fix`):
   * a Site Data collection's guest access or a Site SQL query's audience.
   * Answers the publication with fresh warnings. 404
   * `site_fix_target_missing` when the collection or query no longer exists.
   */
  async applySitePublicationFix(
    workspaceId: string,
    siteId: string,
    fix: SitePublishWarningFix,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "POST",
      `${sitePublicationPath(workspaceId, siteId)}/fixes`,
      fix,
      undefined,
      options,
    );
  }

  /**
   * This month's Site platform usage of the workspace (gateway requests,
   * Site SQL rows read and written, Site SQL and Site Data storage) against
   * its monthly allowance, with the billing mode and the Opengeni-wide
   * brake state.
   */
  async getSitePlatformUsage(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePlatformUsage> {
    return await this.requestJson<SitePlatformUsage>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-platform-usage`,
      undefined,
      undefined,
      options,
    );
  }

  /** Whether a hostname label is valid and free for a Site in this workspace. */
  async checkSiteHostname(
    workspaceId: string,
    label: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteHostnameAvailability> {
    return await this.requestJson<SiteHostnameAvailability>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-hostnames/${encodeURIComponent(label)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Take a published Site down at once; visitors see a takedown notice. */
  async takeDownSite(
    workspaceId: string,
    siteId: string,
    request: SiteTakedownRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "POST",
      `${sitePublicationPath(workspaceId, siteId)}/takedown`,
      request,
      undefined,
      options,
    );
  }

  /** Serve a Site that was taken down again. */
  async restoreSite(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "POST",
      `${sitePublicationPath(workspaceId, siteId)}/restore`,
      {},
      undefined,
      options,
    );
  }

  /** Abuse reports visitors filed against a published Site. */
  async listSiteAbuseReports(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ reports: SiteAbuseReport[] }> {
    return await this.requestJson<{ reports: SiteAbuseReport[] }>(
      "GET",
      `${sitePublicationPath(workspaceId, siteId)}/reports`,
      undefined,
      undefined,
      options,
    );
  }

  /** Close an abuse report as dismissed or actioned. */
  async updateSiteAbuseReport(
    workspaceId: string,
    siteId: string,
    reportId: string,
    request: { status: "dismissed" | "actioned" },
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteAbuseReport> {
    return await this.requestJson<SiteAbuseReport>(
      "PATCH",
      `${sitePublicationPath(workspaceId, siteId)}/reports/${encodeURIComponent(reportId)}`,
      request,
      undefined,
      options,
    );
  }

  /** The workspace's default limit profile for published Sites. */
  async getSiteLimitProfile(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteLimitProfile> {
    return await this.requestJson<SiteLimitProfile>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-limit-profile`,
      undefined,
      undefined,
      options,
    );
  }

  /** Change the workspace's default limit profile for published Sites. Needs a workspace admin. */
  async updateSiteLimitProfile(
    workspaceId: string,
    profile: SiteLimitProfile,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteLimitProfile> {
    return await this.requestJson<SiteLimitProfile>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-limit-profile`,
      profile,
      undefined,
      options,
    );
  }

  /**
   * Let the signed-in person open a published Site: returns a one-time code,
   * bound to the Site host, PKCE challenge and redirect, inside `redirectTo`.
   * 403 `site_access_denied` when they may not open the Site.
   */
  async authorizeSiteViewer(
    request: SiteAuthAuthorizeRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteAuthAuthorizeResponse> {
    return await this.requestJson<SiteAuthAuthorizeResponse>(
      "POST",
      "/v1/site-auth/authorize",
      request,
      undefined,
      options,
    );
  }
}

function sitePublicationPath(workspaceId: string, siteId: string): string {
  return `${siteDataPath(workspaceId, siteId)}/publication`;
}
