import type {
  SessionArchivePreview,
  AddWorkspaceMemberRequest,
  CreateWorkspaceRequest,
  EnsureWorkspaceRequest,
  EnsureWorkspaceResponse,
  ListWorkspaceMemberCandidatesResponse,
  ListWorkspaceMembersResponse,
  MemberDefaultExecutionTarget,
  UpdateWorkspaceMemberRequest,
  UpdateWorkspaceRequest,
  UpdateWorkspaceSettingsRequest,
  Workspace,
  WorkspaceDefaultExecutionTarget,
  WorkspaceListPage,
  WorkspaceListPageOptions,
  WorkspaceMember,
  WorkspaceMemberCandidate,
} from "../types";
import type {
  WorkspaceStateExportResponse,
  WorkspaceStateGetOptions,
  WorkspaceStateResponse,
} from "../workspace-state";
import { WorkspaceEventsApi } from "./workspace-events";

/** The largest page the API returns. */
const WORKSPACE_LIST_PAGE_SIZE = 200;

function workspaceListQuery(options: WorkspaceListPageOptions): Record<string, string> {
  const query: Record<string, string> = { view: "page" };
  if (options.limit !== undefined) query.limit = String(options.limit);
  if (options.cursor !== undefined) query.cursor = options.cursor;
  return query;
}

/** A workspace list page; an older API's historical array is its whole list. */
function workspaceListPage(
  response: WorkspaceListPage | Workspace[],
  cursor: string | undefined,
): WorkspaceListPage {
  if (!Array.isArray(response)) {
    if (!Array.isArray(response?.workspaces))
      throw new Error("The workspace list page has no workspaces");
    return { workspaces: response.workspaces, nextCursor: response.nextCursor ?? null };
  }
  // Rolling compatibility: an older API ignores `view=page` and returns its
  // historical array. Never pretend it honored a cursor.
  if (cursor) throw new Error("The connected API does not support workspace pages");
  return { workspaces: response, nextCursor: null };
}

/** Workspaces, their settings and their members. @internal */
export class WorkspacesApi extends WorkspaceEventsApi {
  /**
   * Every workspace the caller can read, newest first. It follows the bounded
   * pages, so no single request reads the whole list. An API that answers
   * with its complete array, on the first page or later while its replicas
   * are being replaced, has given the whole answer.
   */
  async listWorkspaces(): Promise<Workspace[]> {
    const workspaces = new Map<string, Workspace>();
    let cursor: string | null = null;
    do {
      const response: WorkspaceListPage | Workspace[] = await this.requestJson<
        WorkspaceListPage | Workspace[]
      >(
        "GET",
        "/v1/workspaces",
        undefined,
        workspaceListQuery({ limit: WORKSPACE_LIST_PAGE_SIZE, ...(cursor ? { cursor } : {}) }),
      );
      if (Array.isArray(response)) return response;
      const page = workspaceListPage(response, undefined);
      for (const workspace of page.workspaces) workspaces.set(workspace.id, workspace);
      if (page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    } while (cursor);
    return [...workspaces.values()];
  }

  /**
   * One page of the caller's workspaces with a cursor for the next. An older
   * API answers with its complete list as a single page.
   */
  async listWorkspacesPage(options: WorkspaceListPageOptions = {}): Promise<WorkspaceListPage> {
    return workspaceListPage(
      await this.requestJson<WorkspaceListPage | Workspace[]>(
        "GET",
        "/v1/workspaces",
        undefined,
        workspaceListQuery(options),
      ),
      options.cursor,
    );
  }

  async createWorkspace(request: CreateWorkspaceRequest): Promise<Workspace> {
    return await this.requestJson<Workspace>("POST", "/v1/workspaces", request);
  }

  /**
   * Create an organization workspace once for a stable external tenant
   * identity, or return the existing workspace without overwriting it.
   */
  async ensureWorkspace(request: EnsureWorkspaceRequest): Promise<EnsureWorkspaceResponse> {
    return await this.requestJson<EnsureWorkspaceResponse>(
      "PUT",
      "/v1/workspaces/external",
      request,
    );
  }

  async getWorkspace(workspaceId: string): Promise<Workspace> {
    return await this.requestJson<Workspace>("GET", `/v1/workspaces/${workspaceId}`);
  }

  /** Read-time, secret-safe inventory of policy heads and visible workspace knowledge. */
  async getWorkspaceState(
    workspaceId: string,
    options: WorkspaceStateGetOptions = {},
  ): Promise<WorkspaceStateResponse> {
    const params = new URLSearchParams();
    if (options.attemptId) params.set("attemptId", options.attemptId);
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return await this.requestJson<WorkspaceStateResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/workspace-state${query}`,
    );
  }

  /** Download the canonical, explicitly sanitized Workspace State export. */
  async exportWorkspaceState(
    workspaceId: string,
    options: WorkspaceStateGetOptions = {},
  ): Promise<WorkspaceStateExportResponse> {
    const params = new URLSearchParams();
    if (options.attemptId) params.set("attemptId", options.attemptId);
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return await this.requestJson<WorkspaceStateExportResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/workspace-state/export${query}`,
    );
  }

  async updateWorkspace(workspaceId: string, request: UpdateWorkspaceRequest): Promise<Workspace> {
    return await this.requestJson<Workspace>("PATCH", `/v1/workspaces/${workspaceId}`, request);
  }

  /**
   * Delete a workspace and everything in it. Refused (409) for the account's
   * only workspace and while it still has a running session. Irreversible.
   */
  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.requestVoid("DELETE", `/v1/workspaces/${workspaceId}`);
  }

  /** The workspace's members (user + api_key subjects). */
  async listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
    const response = await this.requestJson<ListWorkspaceMembersResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/members`,
    );
    return response.members;
  }

  /** Active organization members who can be added to this workspace. */
  async listWorkspaceMemberCandidates(workspaceId: string): Promise<WorkspaceMemberCandidate[]> {
    const response = await this.requestJson<ListWorkspaceMemberCandidatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/member-candidates`,
    );
    return response.members;
  }

  /**
   * Add one active member selected from the workspace candidate inventory.
   */
  async addWorkspaceMember(
    workspaceId: string,
    request: AddWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    return await this.requestJson<WorkspaceMember>(
      "POST",
      `/v1/workspaces/${workspaceId}/members`,
      request,
    );
  }

  async updateWorkspaceMember(
    workspaceId: string,
    subjectId: string,
    request: UpdateWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    return await this.requestJson<WorkspaceMember>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/members/${encodeURIComponent(subjectId)}`,
      request,
    );
  }

  /**
   * Remove a member. Refused (409) for your own membership and for the last
   * member who can still manage the workspace.
   */
  async removeWorkspaceMember(workspaceId: string, subjectId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/members/${encodeURIComponent(subjectId)}`,
    );
  }

  /** Deep-merge a settings patch into the workspace (preserves unknown keys). */
  async updateWorkspaceSettings(
    workspaceId: string,
    request: UpdateWorkspaceSettingsRequest,
  ): Promise<Workspace> {
    return await this.requestJson<Workspace>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/settings`,
      request,
    );
  }

  /**
   * How many live chats have already been idle for `idleDays`, so shortening
   * the workspace's `sessionArchiveIdleDays` to it would archive them soon.
   */
  async previewSessionArchive(
    workspaceId: string,
    idleDays: number,
  ): Promise<SessionArchivePreview> {
    return await this.requestJson<SessionArchivePreview>(
      "GET",
      `/v1/workspaces/${workspaceId}/session-archive-preview?idleDays=${idleDays}`,
    );
  }

  /** The caller's own default placement for new chats ("Your default machine"). */
  async getMyDefaultExecutionTarget(workspaceId: string): Promise<MemberDefaultExecutionTarget> {
    return await this.requestJson<MemberDefaultExecutionTarget>(
      "GET",
      `/v1/workspaces/${workspaceId}/my-default-execution-target`,
    );
  }

  /** Saves the caller's own default placement; null follows the workspace default. */
  async setMyDefaultExecutionTarget(
    workspaceId: string,
    target: WorkspaceDefaultExecutionTarget | null,
  ): Promise<MemberDefaultExecutionTarget> {
    return await this.requestJson<MemberDefaultExecutionTarget>(
      "PUT",
      `/v1/workspaces/${workspaceId}/my-default-execution-target`,
      { target },
    );
  }
}
