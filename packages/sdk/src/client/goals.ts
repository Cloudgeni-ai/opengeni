import type {
  ApplySessionGoalRevisionRequest,
  ListSessionGoalRevisionsOptions,
  ListSessionGoalRevisionsResponse,
  RejectSessionGoalRevisionRequest,
  RejectSessionGoalRevisionResponse,
  RollbackSessionGoalRevisionRequest,
  SessionGoal,
  SessionGoalRevision,
  UpdateSessionGoalRequest,
} from "../types";
import { GithubApi } from "./github";
import type { SharedSessionReadOptions } from "./options";
import { sessionPath } from "./requests";

/** Session goals and their revisions. @internal */
export class GoalsApi extends GithubApi {
  /** The session's goal. 404s when the session never had one. */
  async getGoal(
    workspaceId: string,
    sessionId: string,
    options: SharedSessionReadOptions = {},
  ): Promise<SessionGoal> {
    const path = `${sessionPath(workspaceId, sessionId)}/goal`;
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<SessionGoal>("GET", path, undefined, {}, { signal }),
      options,
    );
  }

  /**
   * The session's goal, or `null` when the session has none. Unlike
   * {@link getGoal}, a goal-less session is a successful read (`?absent=null`
   * answers 200 `null`), so browsers log no failed request. Servers that
   * predate the opt-in ignore it and still answer 404; a missing session is
   * always a 404.
   */
  async findGoal(
    workspaceId: string,
    sessionId: string,
    options: SharedSessionReadOptions = {},
  ): Promise<SessionGoal | null> {
    const path = `${sessionPath(workspaceId, sessionId)}/goal`;
    const query = { absent: "null" };
    return await this.sharedRead(
      `${path}?absent=null`,
      (signal) =>
        this.requestJson<SessionGoal | null>("GET", path, undefined, query, {
          signal,
        }),
      options,
    );
  }

  async updateGoal(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionGoalRequest,
  ): Promise<SessionGoal> {
    return await this.requestJson<SessionGoal>(
      "PATCH",
      `${sessionPath(workspaceId, sessionId)}/goal`,
      request,
    );
  }

  async listGoalRevisions(workspaceId: string, sessionId: string): Promise<SessionGoalRevision[]> {
    return await this.requestJson<SessionGoalRevision[]>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions`,
    );
  }

  async listGoalRevisionPage(
    workspaceId: string,
    sessionId: string,
    options: ListSessionGoalRevisionsOptions = {},
  ): Promise<ListSessionGoalRevisionsResponse> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before !== undefined) query.set("before", options.before);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListSessionGoalRevisionsResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/page${suffix}`,
    );
  }

  async rejectGoalRevision(
    workspaceId: string,
    sessionId: string,
    revisionId: string,
    request: RejectSessionGoalRevisionRequest,
  ): Promise<RejectSessionGoalRevisionResponse> {
    return await this.requestJson<RejectSessionGoalRevisionResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/${revisionId}/reject`,
      request,
    );
  }

  async rollbackGoalRevision(
    workspaceId: string,
    sessionId: string,
    revisionId: string,
    request: RollbackSessionGoalRevisionRequest,
  ): Promise<SessionGoal> {
    return await this.requestJson<SessionGoal>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/${revisionId}/rollback`,
      request,
    );
  }

  async applyGoalRevision(
    workspaceId: string,
    sessionId: string,
    revisionId: string,
    request: ApplySessionGoalRevisionRequest,
  ): Promise<SessionGoal> {
    return await this.requestJson<SessionGoal>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/${revisionId}/apply`,
      request,
    );
  }

  async deleteGoal(workspaceId: string, sessionId: string): Promise<void> {
    await this.requestVoid("DELETE", `${sessionPath(workspaceId, sessionId)}/goal`);
  }

  /** Pause the goal loop: the session stops self-continuing until resumed. */
  async pauseGoal(
    workspaceId: string,
    sessionId: string,
    options: { rationale?: string } = {},
  ): Promise<SessionGoal> {
    return await this.updateGoal(workspaceId, sessionId, {
      status: "paused",
      ...(options.rationale !== undefined ? { rationale: options.rationale } : {}),
    });
  }

  /** Resume a paused goal: resets counters and re-arms the continuation loop. */
  async resumeGoal(workspaceId: string, sessionId: string): Promise<SessionGoal> {
    return await this.updateGoal(workspaceId, sessionId, { status: "active" });
  }
}
