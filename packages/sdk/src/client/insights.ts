import type {
  InsightsSiteUsageQuery,
  InsightsSiteUsageResponse,
} from "@opengeni/contracts/insights-usage";
import {
  type InsightsCallsResponse,
  type InsightsCallsScope,
  type InsightsUsageResponse,
  type OrganizationInsightsCallsOptions,
  type OrganizationInsightsUsageOptions,
  type WorkspaceInsightsCallsOptions,
  type WorkspaceInsightsUsageOptions,
  insightsUsageQueryString,
} from "../insights-usage";
import type { InsightsRange, WorkspaceInsightsResponse } from "../types";
import { DecisionCardsApi } from "./decision-cards";
import type { OpenGeniRequestOptions } from "./options";

/** Usage and cost insights for a workspace or an organization. @internal */
export class InsightsApi extends DecisionCardsApi {
  async getWorkspaceInsights(
    workspaceId: string,
    options: {
      range?: InsightsRange;
      provider?: string;
      model?: string;
      rootSessionId?: string;
      sessionId?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<WorkspaceInsightsResponse> {
    return await this.requestJson<WorkspaceInsightsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/insights`,
      undefined,
      {
        range: options.range ?? "week",
        ...(options.provider !== undefined ? { provider: options.provider } : {}),
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.rootSessionId !== undefined ? { rootSessionId: options.rootSessionId } : {}),
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Shared usage under the existing workspace access gate. */
  async getWorkspaceInsightsSiteUsage(
    workspaceId: string,
    options: Partial<InsightsSiteUsageQuery> = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsSiteUsageResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/insights/sites`,
      undefined,
      { range: options.range ?? "month" },
      requestOptions,
    );
  }

  /** Shared usage under the existing workspace access gate. */
  async getWorkspaceInsightsUsage(
    workspaceId: string,
    options: WorkspaceInsightsUsageOptions = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsUsageResponse> {
    return await this.requestJson(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/insights/usage${insightsUsageQueryString(options)}`,
      undefined,
      {},
      requestOptions,
    );
  }

  /** Shared usage under the existing organization access gate. */
  async getOrganizationInsightsUsage(
    accountId: string,
    options: OrganizationInsightsUsageOptions = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsUsageResponse> {
    return await this.requestJson(
      "GET",
      `/v1/organizations/${encodeURIComponent(accountId)}/insights/usage${insightsUsageQueryString(options)}`,
      undefined,
      {},
      requestOptions,
    );
  }

  /** Visible calls only; a filter never grants access to hidden call facts. */
  async listInsightsCalls(
    scope: Extract<InsightsCallsScope, { kind: "workspace" }>,
    options?: WorkspaceInsightsCallsOptions,
    requestOptions?: OpenGeniRequestOptions,
  ): Promise<InsightsCallsResponse>;
  async listInsightsCalls(
    scope: Extract<InsightsCallsScope, { kind: "organization" }>,
    options?: OrganizationInsightsCallsOptions,
    requestOptions?: OpenGeniRequestOptions,
  ): Promise<InsightsCallsResponse>;
  async listInsightsCalls(
    scope: InsightsCallsScope,
    options: OrganizationInsightsCallsOptions = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsCallsResponse> {
    const path =
      scope.kind === "workspace"
        ? `/v1/workspaces/${encodeURIComponent(scope.workspaceId)}/insights/calls`
        : `/v1/organizations/${encodeURIComponent(scope.accountId)}/insights/calls`;
    return await this.requestJson(
      "GET",
      `${path}${insightsUsageQueryString(options)}`,
      undefined,
      {},
      requestOptions,
    );
  }
}
