import type {
  AppPackageExportRequest,
  AppPackageExportResponse,
  AppPackageInstallRequest,
  AppPackageInstallResponse,
  AppPackageStatus,
  AppPackageUpgradeRequest,
  AppPackageUpgradeResponse,
  AppTemplate,
  ListAppPackageStatusResponse,
  ListAppTemplatesResponse,
} from "@opengeni/contracts";
import type {
  ArtifactCatalogKind,
  ArtifactCatalogListOptions,
  ArtifactCatalogListResponse,
  ArtifactPinResponse,
} from "../artifact-catalog";
import type {
  EditableArtifactResource,
  UpdateEditableArtifactVisibilityRequest,
} from "../editable-artifact-resources";
import type { SidebarLayoutResponse, UpdateSidebarLayoutRequest } from "../sidebar-layout";
import type {
  DuplicateWorkspaceArtifactRequest,
  RollbackWorkspaceArtifactRequest,
  SetWorkspaceArtifactStatusRequest,
  UpdateWorkspaceArtifactAvatarRequest,
  UpdateWorkspaceArtifactAvatarResponse,
  UpdateWorkspaceArtifactVisibilityRequest,
  UpdateWorkspaceArtifactVisibilityResponse,
  WorkspaceArtifactCurrentResponse,
  WorkspaceArtifactDetailResponse,
  WorkspaceArtifactListOptions,
  WorkspaceArtifactListResponse,
  WorkspaceArtifactLiveTicketResponse,
  WorkspaceArtifactMutationResponse,
} from "../workspace-artifacts";
import type { OpenGeniRequestOptions } from "./options";
import { apiErrorFromResponse, cancelResponseBody } from "./responses";
import { WebhooksApi } from "./webhooks";

/** Workspace artifacts, editable documents, app packages and the sidebar. @internal */
export class WorkspaceArtifactsApi extends WebhooksApi {
  /** Read-only, permission-filtered workspace or session output discovery. */
  async listArtifactCatalog(
    workspaceId: string,
    options: ArtifactCatalogListOptions & { signal?: AbortSignal } = {},
  ): Promise<ArtifactCatalogListResponse> {
    const query = new URLSearchParams();
    for (const key of [
      "sourceSessionId",
      "includeSubSessions",
      "q",
      "kind",
      "excludeKind",
      "sort",
      "status",
      "limit",
      "cursor",
    ] as const) {
      if (options[key] !== undefined) query.set(key, String(options[key]));
    }
    const suffix = query.size ? `?${query.toString()}` : "";
    return this.requestJson<ArtifactCatalogListResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifact-catalog${suffix}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Idempotently set a workspace-shared pin; refresh the catalog after completion. */
  async updateArtifactPin(
    workspaceId: string,
    kind: ArtifactCatalogKind,
    artifactId: string,
    pinned: boolean,
    options: { signal?: AbortSignal } = {},
  ): Promise<ArtifactPinResponse> {
    return this.requestJson<ArtifactPinResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifact-catalog/${encodeURIComponent(kind)}/${encodeURIComponent(artifactId)}/pin`,
      { pinned },
      undefined,
      options,
    );
  }

  /**
   * The sidebar as this person sees it: the workspace default with their own
   * changes on top, limited to apps they can open. Needs `workspace:read`.
   */
  async getSidebarLayout(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SidebarLayoutResponse> {
    return this.requestJson<SidebarLayoutResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sidebar-layout`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Change this person's own sidebar (`scope: "personal"`) or the workspace
   * default (`scope: "workspace"`, workspace admins). The changes apply
   * together; answers the updated sidebar.
   */
  async updateSidebarLayout(
    workspaceId: string,
    request: UpdateSidebarLayoutRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SidebarLayoutResponse> {
    return this.requestJson<SidebarLayoutResponse>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sidebar-layout`,
      request,
      undefined,
      options,
    );
  }

  /**
   * The site icon of an outside link in this person's sidebar (an image),
   * or null when the site has none to show. Only links in their sidebar.
   */
  async getSidebarLinkIcon(
    workspaceId: string,
    url: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Blob | null> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/sidebar-layout/link-icon?url=${encodeURIComponent(url)}`,
      ),
      {
        method: "GET",
        headers: { ...this.headers(correlationId), Accept: "image/*" },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (response.status === 404) {
      await cancelResponseBody(response, "sidebar link has no icon");
      return null;
    }
    if (!response.ok) throw await apiErrorFromResponse(response, { method: "GET", correlationId });
    return await response.blob();
  }

  async listWorkspaceArtifacts(
    workspaceId: string,
    options: WorkspaceArtifactListOptions & { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactListResponse> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.status) query.set("status", options.status);
    if (options.sourceSessionId) query.set("sourceSessionId", options.sourceSessionId);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<WorkspaceArtifactListResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts${suffix}`,
      undefined,
      undefined,
      options,
    );
  }

  async getWorkspaceArtifact(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactDetailResponse> {
    return await this.requestJson<WorkspaceArtifactDetailResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * The Site and its current version without its history: a cheap check for
   * whether a new version is live. Read `getWorkspaceArtifact` for history.
   */
  async getWorkspaceArtifactCurrent(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactCurrentResponse> {
    return await this.requestJson<WorkspaceArtifactCurrentResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/current`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * A ticket for an open Site view's live connection (new versions and data
   * change hints). 404 when the deployment has no live hints; keep checking
   * with `getWorkspaceArtifactCurrent` then.
   */
  async createWorkspaceArtifactLiveTicket(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactLiveTicketResponse> {
    return await this.requestJson<WorkspaceArtifactLiveTicketResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/live`,
      undefined,
      undefined,
      options,
    );
  }

  /** Display-only HTML delivery: do not download the retained source bundle to render a Site. */
  async getWorkspaceArtifactHtml(
    workspaceId: string,
    artifactId: string,
    options: { versionId: string; signal?: AbortSignal },
  ): Promise<string> {
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/html`,
      { versionId: options.versionId },
      options,
    );
    return response.text();
  }

  async rollbackWorkspaceArtifact(
    workspaceId: string,
    artifactId: string,
    request: RollbackWorkspaceArtifactRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactMutationResponse> {
    return await this.requestJson<WorkspaceArtifactMutationResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/rollback`,
      request,
      undefined,
      options,
    );
  }

  /** Copies a Site's current version into a new Site you own, with the same visibility. */
  async duplicateWorkspaceArtifact(
    workspaceId: string,
    artifactId: string,
    request: DuplicateWorkspaceArtifactRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactMutationResponse> {
    return await this.requestJson<WorkspaceArtifactMutationResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/duplicate`,
      request,
      undefined,
      options,
    );
  }

  /** One package file of an app's current version (docs/app-packages.md). */
  async exportAppPackage(
    workspaceId: string,
    appId: string,
    request: AppPackageExportRequest = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageExportResponse> {
    return await this.requestJson<AppPackageExportResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(appId)}/package`,
      request,
      undefined,
      options,
    );
  }

  /** Installs a package file as a new app in this workspace (docs/app-packages.md). */
  async installAppPackage(
    workspaceId: string,
    request: AppPackageInstallRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageInstallResponse> {
    return await this.requestJson<AppPackageInstallResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-packages/install`,
      request,
      undefined,
      options,
    );
  }

  /**
   * Upgrades an app from a newer package (docs/app-packages.md#upgrade):
   * `dryRun` returns the plan; otherwise the package's version becomes the
   * app's new version and only its new data definitions run. `previous` (a
   * saved state's id from `listAppPackageStatus`, or `true` for the latest)
   * instead goes back to the app's state before an upgrade.
   */
  async upgradeAppPackage(
    workspaceId: string,
    appId: string,
    request: AppPackageUpgradeRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageUpgradeResponse> {
    return await this.requestJson<AppPackageUpgradeResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(appId)}/package/upgrade`,
      request,
      undefined,
      options,
    );
  }

  /** Ready-made apps; add one with `installAppPackage` and its `package`. */
  async listAppTemplates(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppTemplate[]> {
    const response = await this.requestJson<ListAppTemplatesResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-templates`,
      undefined,
      undefined,
      options,
    );
    return response.templates;
  }

  /**
   * Installed apps with their package version, local changes, Skills,
   * automations, restorable previous version and any ready-made update.
   */
  async listAppPackageStatus(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageStatus[]> {
    const response = await this.requestJson<ListAppPackageStatusResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-packages/status`,
      undefined,
      undefined,
      options,
    );
    return response.apps;
  }

  async setWorkspaceArtifactStatus(
    workspaceId: string,
    artifactId: string,
    request: SetWorkspaceArtifactStatusRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactMutationResponse> {
    return await this.requestJson<WorkspaceArtifactMutationResponse>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/status`,
      request,
      undefined,
      options,
    );
  }

  /** Set an app's icon (an emoji, icon or letters on a hue), or remove it with null. */
  async updateWorkspaceArtifactAvatar(
    workspaceId: string,
    artifactId: string,
    request: UpdateWorkspaceArtifactAvatarRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpdateWorkspaceArtifactAvatarResponse> {
    return await this.requestJson<UpdateWorkspaceArtifactAvatarResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/avatar`,
      request,
      undefined,
      options,
    );
  }

  /** Change who can see a Site: the whole workspace, or only you. Only its owner can. */
  async updateWorkspaceArtifactVisibility(
    workspaceId: string,
    artifactId: string,
    request: UpdateWorkspaceArtifactVisibilityRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpdateWorkspaceArtifactVisibilityResponse> {
    return await this.requestJson<UpdateWorkspaceArtifactVisibilityResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/visibility`,
      request,
      undefined,
      options,
    );
  }

  /** A static SVG picture of the artifact's current head (first page, slide or
   * sheet), for library thumbnails. Shapes and text only; no scripts. The URL
   * is stable, so a browser revalidates it by ETag (a 304 is a cheap read). */
  async getEditableArtifactPreview(
    workspaceId: string,
    artifactId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<string> {
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/editable-artifacts/${encodeURIComponent(artifactId)}/preview`,
      undefined,
      { ...options, accept: "image/svg+xml" },
    );
    return await response.text();
  }

  /**
   * Change who can open a document, spreadsheet or presentation: the whole
   * workspace, or only you. Only its owner can, from the app.
   */
  async updateEditableArtifactVisibility(
    workspaceId: string,
    artifactId: string,
    request: UpdateEditableArtifactVisibilityRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<EditableArtifactResource> {
    return await this.requestJson<EditableArtifactResource>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/editable-artifacts/${encodeURIComponent(artifactId)}/visibility`,
      request,
      undefined,
      options,
    );
  }

  /**
   * Delete a document, spreadsheet or presentation by archiving it: it
   * leaves the Artifacts list and no longer opens or takes edits. One-way.
   */
  async archiveEditableArtifact(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<EditableArtifactResource> {
    return await this.requestJson<EditableArtifactResource>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/editable-artifacts/${encodeURIComponent(artifactId)}/archive`,
      {},
      undefined,
      options,
    );
  }
}
