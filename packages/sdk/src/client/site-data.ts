import type {
  AppNotifyRequest,
  AppNotifyResponse,
  AppServerRun,
  AppServerStatus,
  AppSync,
  AppSyncCreateRequest,
  AppSyncListResponse,
  AppSyncOptInReview,
  AppSyncRunResponse,
  AppSyncStatusResponse,
  AppSyncSubscriptionResponse,
  AppSyncUpdateRequest,
  AppWebhookCreateRequest,
  AppWebhookListResponse,
  AppWebhookSaveResponse,
  AppWebhookUpdateRequest,
  SiteDataCollectionDefinitionRequest,
  SiteDataCollectionResponse,
  SiteDataDescribeResponse,
  SiteDataFileListResponse,
  SiteDataFileUrlResponse,
  SiteDataImportRequest,
  SiteDataImportResponse,
  SiteDataQueryRequest,
  SiteDataQueryResponse,
  SiteDataWriteRequest,
  SiteDataWriteResponse,
  SiteSqlDescribeResponse,
  SiteSqlExportFormat,
  SiteSqlImportRequest,
  SiteSqlImportResponse,
  SiteSqlInspectResponse,
  SiteSqlMigrateResponse,
  SiteSqlMigrationRequest,
  SiteSqlQueryDefinitionRequest,
  SiteSqlQueryResponse,
  SiteSqlResetResponse,
  SiteSqlRunRequest,
  SiteSqlRunResponse,
  SiteSqlSettingsRequest,
  SiteSqlStatementRequest,
} from "@opengeni/contracts";
import { SessionsApi } from "./sessions";

/** Data, files, SQL, server runs and webhooks of a published app. @internal */
export class SiteDataApi extends SessionsApi {
  /** A Site's data collections, usage and limits. Needs a manager of the Site. */
  async getSiteData(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataDescribeResponse> {
    return await this.requestJson<SiteDataDescribeResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/data`,
      undefined,
      undefined,
      options,
    );
  }

  /** An App's data syncs with their last run. Needs a manager of the App. */
  async listAppSyncs(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncListResponse> {
    return await this.requestJson<AppSyncListResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/syncs`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Create a data sync: call a connected tool on a schedule or event, keep
   * chosen fields and upsert them by key into a collection. No model runs.
   * The caller owns it; a shared sync runs on their connection.
   */
  async createAppSync(
    workspaceId: string,
    siteId: string,
    request: AppSyncCreateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSync> {
    return await this.requestJson<AppSync>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/syncs`,
      request,
      undefined,
      options,
    );
  }

  /** Change a data sync; only the given fields change and the caller becomes its owner. */
  async updateAppSync(
    workspaceId: string,
    siteId: string,
    syncId: string,
    request: AppSyncUpdateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSync> {
    return await this.requestJson<AppSync>(
      "PATCH",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}`,
      request,
      undefined,
      options,
    );
  }

  /** Delete a data sync. Records it wrote stay. */
  async deleteAppSync(
    workspaceId: string,
    siteId: string,
    syncId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: string }> {
    return await this.requestJson<{ deleted: string }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Run a data sync now and wait for its result. */
  async runAppSync(
    workspaceId: string,
    siteId: string,
    syncId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncRunResponse> {
    return await this.requestJson<AppSyncRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}/run`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Opt the caller in to (or out of) a personal data sync. `account` picks
   * which of their accounts of the sync's connector it runs on (an id from
   * `getAppSyncOptInReview`). Without it an earlier choice is kept, else
   * their first own account is used, and `accounts` lists them when several.
   */
  async setAppSyncOptIn(
    workspaceId: string,
    siteId: string,
    syncId: string,
    optedIn: boolean,
    options: { signal?: AbortSignal; account?: string } = {},
  ): Promise<AppSyncSubscriptionResponse> {
    const { account, ...requestOptions } = options;
    return await this.requestJson<AppSyncSubscriptionResponse>(
      optedIn ? "PUT" : "DELETE",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}/subscription`,
      optedIn && account ? { account } : undefined,
      undefined,
      requestOptions,
    );
  }

  /**
   * What the caller confirms before opting in to a personal data sync: the
   * tool and connector, their accounts of it, and the collection it fills.
   */
  async getAppSyncOptInReview(
    workspaceId: string,
    siteId: string,
    syncId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncOptInReview> {
    return await this.requestJson<AppSyncOptInReview>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}/opt-in`,
      undefined,
      undefined,
      options,
    );
  }

  /** Each data sync's last run as the caller sees it (what the App's page reads). */
  async getAppSyncStatus(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncStatusResponse> {
    return await this.requestJson<AppSyncStatusResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/data/syncs`,
      undefined,
      undefined,
      options,
    );
  }

  /** Whether the app's current version has server code, and today's runs and errors. Needs a manager of the app. */
  async getAppServerStatus(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppServerStatus> {
    return await this.requestJson<AppServerStatus>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/server/status`,
      undefined,
      undefined,
      options,
    );
  }

  /** Recent runs of the app's server code, newest first. Needs a manager of the app. */
  async listAppServerRuns(
    workspaceId: string,
    siteId: string,
    query: { limit?: number; status?: "ok" | "error"; before?: string } = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<{ runs: AppServerRun[] }> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.status) params.set("status", query.status);
    if (query.before) params.set("before", query.before);
    const search = params.toString();
    return await this.requestJson<{ runs: AppServerRun[] }>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/server/runs${search ? `?${search}` : ""}`,
      undefined,
      undefined,
      options,
    );
  }

  /** The app's inbound webhooks, with their addresses. Needs a manager of the app. */
  async listAppWebhooks(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppWebhookListResponse> {
    return await this.requestJson<AppWebhookListResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/webhooks`,
      undefined,
      undefined,
      options,
    );
  }

  /** Create an inbound webhook; the response carries its secret, shown once. */
  async createAppWebhook(
    workspaceId: string,
    siteId: string,
    request: AppWebhookCreateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppWebhookSaveResponse> {
    return await this.requestJson<AppWebhookSaveResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/webhooks`,
      request,
      undefined,
      options,
    );
  }

  /** Change a webhook; `rotateSecret: true` returns a new secret, shown once. */
  async updateAppWebhook(
    workspaceId: string,
    siteId: string,
    webhookId: string,
    request: AppWebhookUpdateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppWebhookSaveResponse> {
    return await this.requestJson<AppWebhookSaveResponse>(
      "PATCH",
      `${siteDataPath(workspaceId, siteId)}/webhooks/${encodeURIComponent(webhookId)}`,
      request,
      undefined,
      options,
    );
  }

  /** Delete a webhook; its address stops accepting deliveries. */
  async deleteAppWebhook(
    workspaceId: string,
    siteId: string,
    webhookId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: boolean }> {
    return await this.requestJson<{ deleted: boolean }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/webhooks/${encodeURIComponent(webhookId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Send a notification from the app as the caller (what `site.notify` does from its page). */
  async notifyFromApp(
    workspaceId: string,
    siteId: string,
    request: AppNotifyRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppNotifyResponse> {
    return await this.requestJson<AppNotifyResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/notify`,
      request,
      undefined,
      options,
    );
  }

  /** Create or change a Site Data collection. Needs a manager of the Site. */
  async defineSiteDataCollection(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteDataCollectionDefinitionRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataCollectionResponse> {
    return await this.requestJson<SiteDataCollectionResponse>(
      "PUT",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}`,
      request,
      undefined,
      options,
    );
  }

  /** Delete a collection and all of its records. */
  async deleteSiteDataCollection(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deletedRecords: number }> {
    return await this.requestJson<{ deletedRecords: number }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}`,
      undefined,
      { confirm: "true" },
      options,
    );
  }

  /** Remove every record from a collection and keep its definition. */
  async resetSiteDataCollection(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deletedRecords: number }> {
    return await this.requestJson<{ deletedRecords: number }>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}/reset`,
      { confirm: true },
      undefined,
      options,
    );
  }

  /** Query records with the caller's access to the collection. */
  async querySiteData(
    workspaceId: string,
    siteId: string,
    request: SiteDataQueryRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataQueryResponse> {
    return await this.requestJson<SiteDataQueryResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/query`,
      request,
      undefined,
      options,
    );
  }

  /** Apply up to 100 record operations together or not at all. */
  async writeSiteData(
    workspaceId: string,
    siteId: string,
    request: SiteDataWriteRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataWriteResponse> {
    return await this.requestJson<SiteDataWriteResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/write`,
      request,
      undefined,
      options,
    );
  }

  /** Import JSON or CSV records into a collection. */
  async importSiteData(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteDataImportRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataImportResponse> {
    return await this.requestJson<SiteDataImportResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}/import`,
      request,
      undefined,
      options,
    );
  }

  /** Export a collection as JSON or CSV text (bounded; check `truncated`). */
  async exportSiteData(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { format?: "json" | "csv"; signal?: AbortSignal } = {},
  ): Promise<{ content: string; contentType: string; truncated: boolean }> {
    const format = options.format ?? "json";
    const response = await this.requestResponse(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}/export`,
      { format },
      {
        ...options,
        accept: format === "csv" ? "text/csv" : "application/json",
      },
    );
    return {
      content: await response.text(),
      contentType: response.headers.get("content-type") ?? "",
      truncated: response.headers.get("x-opengeni-export-truncated") === "true",
    };
  }

  /** Files stored with a Site that the caller may see. */
  async listSiteDataFiles(
    workspaceId: string,
    siteId: string,
    options: { limit?: number; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<SiteDataFileListResponse> {
    return await this.requestJson<SiteDataFileListResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/files`,
      undefined,
      {
        ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
        ...(options.cursor ? { cursor: options.cursor } : {}),
      },
      options,
    );
  }

  /** A short-lived download URL for one Site file. */
  async getSiteDataFileUrl(
    workspaceId: string,
    siteId: string,
    fileId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataFileUrlResponse> {
    return await this.requestJson<SiteDataFileUrlResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/files/${encodeURIComponent(fileId)}`,
      undefined,
      undefined,
      options,
    );
  }

  async deleteSiteDataFile(
    workspaceId: string,
    siteId: string,
    fileId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: { id: string } }> {
    return await this.requestJson<{ deleted: { id: string } }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/files/${encodeURIComponent(fileId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * A Site's SQL database (optional Cloudflare storage): availability, whether
   * it is on, migrations, named queries, usage and limits. Needs a manager.
   */
  async getSiteSql(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlDescribeResponse> {
    return await this.requestJson<SiteSqlDescribeResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/sql`,
      undefined,
      undefined,
      options,
    );
  }

  /** Turn a Site's SQL database on or off; turning it off keeps its data. */
  async updateSiteSqlSettings(
    workspaceId: string,
    siteId: string,
    request: SiteSqlSettingsRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlDescribeResponse> {
    return await this.requestJson<SiteSqlDescribeResponse>(
      "PUT",
      `${siteDataPath(workspaceId, siteId)}/sql/settings`,
      request,
      undefined,
      options,
    );
  }

  /** Add a named schema migration to a Site's SQL database. */
  async migrateSiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlMigrationRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlMigrateResponse> {
    return await this.requestJson<SiteSqlMigrateResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/migrations`,
      request,
      undefined,
      options,
    );
  }

  /** Create or replace a named query Site pages run with site.sql.run. */
  async defineSiteSqlQuery(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteSqlQueryDefinitionRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlQueryResponse> {
    return await this.requestJson<SiteSqlQueryResponse>(
      "PUT",
      `${siteDataPath(workspaceId, siteId)}/sql/queries/${encodeURIComponent(name)}`,
      request,
      undefined,
      options,
    );
  }

  async deleteSiteSqlQuery(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: boolean }> {
    return await this.requestJson<{ deleted: boolean }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/sql/queries/${encodeURIComponent(name)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Run a named query with the caller's access (its audience decides who may). */
  async runSiteSqlQuery(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteSqlRunRequest = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlRunResponse> {
    return await this.requestJson<SiteSqlRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/queries/${encodeURIComponent(name)}`,
      request,
      undefined,
      options,
    );
  }

  /** Run one read-only statement on a Site's SQL database. Needs a manager. */
  async querySiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlStatementRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlRunResponse> {
    return await this.requestJson<SiteSqlRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/query`,
      request,
      undefined,
      options,
    );
  }

  /** Run one data-changing statement on a Site's SQL database. Needs a manager. */
  async executeSiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlStatementRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlRunResponse> {
    return await this.requestJson<SiteSqlRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/execute`,
      request,
      undefined,
      options,
    );
  }

  /** Tables, columns, row counts and applied migrations of a Site's SQL database. */
  async inspectSiteSql(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlInspectResponse> {
    return await this.requestJson<SiteSqlInspectResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/sql/inspect`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Export a Site's SQL database as SQL, CSV (one table) or JSON. One call
   * returns at most `maxBytes` (16 MiB at most); when `nextCursor` is set,
   * call again with it as `cursor` and append the pieces in order.
   */
  async exportSiteSql(
    workspaceId: string,
    siteId: string,
    options: {
      format?: SiteSqlExportFormat;
      table?: string;
      cursor?: string;
      maxBytes?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    content: string;
    contentType: string;
    truncated: boolean;
    nextCursor: string | null;
  }> {
    const format = options.format ?? "sql";
    const response = await this.requestResponse(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/sql/export`,
      {
        format,
        ...(options.table ? { table: options.table } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.maxBytes !== undefined ? { maxBytes: String(options.maxBytes) } : {}),
      },
      { ...options, accept: format === "json" ? "application/json" : "*/*" },
    );
    return {
      content: await response.text(),
      contentType: response.headers.get("content-type") ?? "",
      truncated: response.headers.get("x-opengeni-export-truncated") === "true",
      nextCursor: response.headers.get("x-opengeni-export-next-cursor") || null,
    };
  }

  /** Import SQL statements, CSV or JSON rows into a Site's SQL database. */
  async importSiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlImportRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlImportResponse> {
    return await this.requestJson<SiteSqlImportResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/import`,
      request,
      undefined,
      options,
    );
  }

  /** Empty a Site's SQL database, keeping (rebuilding) or dropping its schema. */
  async resetSiteSql(
    workspaceId: string,
    siteId: string,
    request: { schema?: "keep" | "drop" } = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlResetResponse> {
    return await this.requestJson<SiteSqlResetResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/reset`,
      { confirm: true, ...request },
      undefined,
      options,
    );
  }
}

export function siteDataPath(workspaceId: string, siteId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}`;
}
