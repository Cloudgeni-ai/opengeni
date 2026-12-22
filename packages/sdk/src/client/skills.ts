import type {
  ApplyWorkspaceSkillRevisionRequest,
  OrganizationSkillReach,
  RemoveWorkspaceSkillRequest,
  SaveOrganizationSkillRequest,
  SaveWorkspaceSkillRequest,
  SkillRecord,
  SkillScope,
  SkillSummary,
  SkillWriteReceipt,
} from "../skills";
import type {
  CapabilityCatalogItem,
  InstallLibrarySkillRequest,
  InstallSkillRequest,
  InstalledSkill,
  ListInstalledSkillsResponse,
  ListLibrarySkillsResponse,
  PreviewSkillImportRequest,
  SkillImportPreview,
  SkillUninstallPreview,
  UninstallSkillRequest,
  UninstallSkillResult,
} from "../types";
import { SitesApi } from "./sites";

/** Finding, importing, installing and changing Skills. @internal */
export class SkillsApi extends SitesApi {
  async searchPublicSkills(workspaceId: string, query: string) {
    return this.requestJson<{
      provider: "skills_sh";
      query: string;
      items: Array<{
        id: string;
        name: string;
        source: string;
        skillId: string;
        url: string;
        installs: number;
      }>;
      nextCursor: null;
    }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/skills/search?q=${encodeURIComponent(query)}`,
    );
  }

  /** Resolve one public skills.sh or GitHub Skill folder to an immutable review preview. */
  async previewSkillImport(
    workspaceId: string,
    request: PreviewSkillImportRequest,
  ): Promise<SkillImportPreview> {
    return await this.requestJson<SkillImportPreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/preview`,
      request,
    );
  }

  /** Install only the exact commit and full-content digest accepted during preview. */
  async installSkill(workspaceId: string, request: InstallSkillRequest): Promise<InstalledSkill> {
    return await this.requestJson<InstalledSkill>(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/install`,
      request,
    );
  }

  /** List Skills from the authoritative Plugin/Skill-Facet installation ledger. */
  async listInstalledSkills(workspaceId: string): Promise<ListInstalledSkillsResponse> {
    return await this.requestJson<ListInstalledSkillsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/skills`,
    );
  }

  /** Reviewed library skills to add with `installLibrarySkill`; `enabled` once added. */
  async listLibrarySkills(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<CapabilityCatalogItem[]> {
    const response = await this.requestJson<ListLibrarySkillsResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/skills/library`,
      undefined,
      undefined,
      options,
    );
    return response.skills;
  }

  /** Shared authored/installed catalog metadata. File bodies are read on demand. */
  async listWorkspaceSkills(
    workspaceId: string,
    options: {
      cursor?: string;
      limit?: number;
      sessionId?: string;
      /** Only Skills of this scope; `user` is the caller's own. */
      scope?: SkillScope;
    } = {},
  ): Promise<{ skills: SkillSummary[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.sessionId !== undefined) query.set("sessionId", options.sessionId);
    if (options.scope !== undefined) query.set("scope", options.scope);
    const suffix = query.size ? `?${query.toString()}` : "";
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/skills/content${suffix}`);
  }

  async readWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    revisionId?: string,
  ): Promise<SkillRecord> {
    const query = revisionId ? `?revisionId=${encodeURIComponent(revisionId)}` : "";
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}${query}`,
    );
  }

  async saveWorkspaceSkill(
    workspaceId: string,
    request: SaveWorkspaceSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/skills/content/save`, request);
  }

  /** Save an organization Skill as a direct organization API key with account:admin. */
  async saveOrganizationSkill(
    workspaceId: string,
    request: SaveOrganizationSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/organization-skills/save`,
      request,
    );
  }

  /** Permanently remove an organization Skill as a direct organization API key. */
  async removeOrganizationSkill(
    workspaceId: string,
    skillId: string,
    request: RemoveWorkspaceSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/organization-skills/${encodeURIComponent(skillId)}/remove`,
      request,
    );
  }

  /** Change reach after creation as a direct organization API key. */
  async updateOrganizationSkillReach(
    workspaceId: string,
    skillId: string,
    reach: OrganizationSkillReach,
  ): Promise<{ reach: OrganizationSkillReach }> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/organization-skills/${encodeURIComponent(skillId)}/reach`,
      reach,
    );
  }

  /** Permanently remove a personal/workspace Skill and all its saved revisions. */
  async removeWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: RemoveWorkspaceSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/remove`,
      request,
    );
  }

  async approveWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: ApplyWorkspaceSkillRevisionRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/approve`,
      request,
    );
  }

  async restoreWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: ApplyWorkspaceSkillRevisionRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/restore`,
      request,
    );
  }

  async rejectWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: ApplyWorkspaceSkillRevisionRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/reject`,
      request,
    );
  }

  /** Choose where an organization Skill works: every shared workspace (`null`)
   * or the listed ones, plus members' Personal workspaces when switched on.
   * Whoever may change the organization's Skills only. */
  async updateSkillReach(
    workspaceId: string,
    skillId: string,
    reach: OrganizationSkillReach,
  ): Promise<{ reach: OrganizationSkillReach }> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/reach`,
      reach,
    );
  }

  /** Install one exact reviewed curated-library Skill through the Skill domain. */
  async installLibrarySkill(
    workspaceId: string,
    libraryId: string,
    request: InstallLibrarySkillRequest,
  ): Promise<InstalledSkill> {
    return await this.requestJson<InstalledSkill>(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/library/${encodeURIComponent(libraryId)}/install`,
      request,
    );
  }

  async previewSkillUninstall(
    workspaceId: string,
    capabilityId: string,
  ): Promise<SkillUninstallPreview> {
    return await this.requestJson<SkillUninstallPreview>(
      "GET",
      `/v1/workspaces/${workspaceId}/skills/${encodeURIComponent(capabilityId)}/uninstall-preview`,
    );
  }

  /** Remove the direct owner under an optimistic installation-version fence. */
  async uninstallSkill(
    workspaceId: string,
    capabilityId: string,
    request: UninstallSkillRequest,
  ): Promise<UninstallSkillResult> {
    return await this.requestJson<UninstallSkillResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/skills/${encodeURIComponent(capabilityId)}`,
      request,
    );
  }
}
