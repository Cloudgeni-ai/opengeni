import type { ToolActionReview, ToolReviewDetailsPage } from "@opengeni/contracts";
import {
  OpenGeniApiError,
  OpenGeniSessionListCursorError,
  OpenGeniSessionUsageLimitUnsupportedError,
  rejectsStartModeField,
  sessionUsageLimitConfirmed,
  sessionUsageLimitNotConfirmed,
} from "../errors";
import type { SessionDetailsResponse, SessionModelContextResponse } from "../model-context";
import type { SessionListCountsRequest } from "../session-list-counts";
import type {
  SessionMessagePreview,
  SessionMessagePreviewReference,
  SessionMessageSearchRequest,
  SessionMessageSearchResponse,
} from "../session-message-search";
import type {
  AgentTopologyPageResponse,
  ContinueAfterCapabilitySetupRequest,
  ContinueAfterCapabilitySetupResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  NewSessionDraft,
  RemoveSessionResourcesRequest,
  SaveNewSessionDraftRequest,
  Session,
  SessionConfiguration,
  SessionLineageResponse,
  SessionListEntryResponse,
  SessionListResponse,
  SessionProjectChatsResponse,
  SessionScopeSubjectId,
  SessionStatus,
  SessionUsageLimit,
  SetSessionUsageLimitRequest,
  UpdateSessionAgentRequest,
  UpdateSessionArchiveRequest,
  UpdateSessionAttentionRequest,
  UpdateSessionMcpApprovalPolicyRequest,
  UpdateSessionMcpApprovalPolicyResponse,
  UpdateSessionPinRequest,
  UpdateSessionRequest,
  UpdateSessionRetentionRequest,
  UpdateSessionSkillsRequest,
  UpdateSessionToolPolicyRequest,
  UpdateSessionUnattendedRequest,
  WorkClaimSubjectType,
} from "../types";
import {
  rejectsMessageTimeZoneField,
  withMessageTimeZone,
  withoutMessageTimeZone,
} from "./message-time-zone";
import type {
  GetSessionLineageOptions,
  GetSessionOptions,
  OpenGeniRequestOptions,
} from "./options";
import { sessionPath } from "./requests";
import { SessionSharingApi } from "./session-sharing";

/** Projects one `view=project_chats` request accepts. */
const PROJECT_CHATS_MAX_PROJECTS = 40;

function sessionListQuery(options: {
  siteAccessId?: string;
  originSiteId?: string;
  limit?: number;
  parentSessionId?: string | null;
  scopeSubjectId?: SessionScopeSubjectId;
}): Record<string, string> {
  const { limit, parentSessionId, scopeSubjectId } = options;
  const query: Record<string, string> = {};
  if (options.originSiteId) query.originSiteId = options.originSiteId;
  if (options.siteAccessId) query.siteAccessId = options.siteAccessId;
  if (limit !== undefined) query.limit = String(limit);
  if (parentSessionId !== undefined) query.parentSessionId = parentSessionId ?? "null";
  if (scopeSubjectId !== undefined) query.scopeSubjectId = scopeSubjectId;
  return query;
}

export type SessionListPageOptions = {
  /** Chats available to this viewer in a private console Site; "current" inside its frame. */
  siteAccessId?: string;
  /** Complete content-free totals for an authorized root page. */
  includeTotals?: boolean;
  /**
   * With `includeTotals` on the plain root page of active chats: what the
   * chats add to the totals, `"all"` of them or the ones that changed, for a
   * reader that keeps a `SessionListCountState`. The answer has `counts` in
   * place of `totals`, and Site rows without status counts. Older servers, and
   * pages with other filters, answer `totals` as if this were absent.
   */
  counts?: SessionListCountsRequest;
  /** `children` leaves `treeStats` off top-level rows; a `SessionListCountState` knows them. */
  treeStats?: "children";
  /** Filter attention rows before pagination. */
  needsYouOnly?: boolean;
  /** Only read-only sessions moved to the idle-session archive. */
  contentArchivedOnly?: boolean;
  /**
   * Only workstreams the caller started or messaged directly (any session in
   * the tree). Agent-relayed messages do not count.
   */
  mineOnly?: boolean;
  /** Created through this Site. In a Site-bound client, "current" resolves to its own Site. */
  originSiteId?: string;
  /**
   * Conversations that run inside a Site are left out of ordinary lists.
   * `include` lists them as ordinary rows; `group` (a root page) keeps them
   * out of the rows and returns one `siteGroups` entry per Site and project.
   * Older servers omit the `siteConversations` receipt and the Site rows.
   */
  siteConversations?: "include" | "group";
  limit?: number;
  parentSessionId?: string | null;
  /** Only sessions carrying this exact opaque end-user label. */
  scopeSubjectId?: SessionScopeSubjectId;
  cursor?: string;
  search?: string;
  /** Restrict rows to one workspace project; null selects unfiled rows. */
  channelId?: string | null;
  /**
   * Restrict rows to the exact frozen session creator identity. Omit `kind` to
   * include every session the subject created, whichever kind it was frozen as.
   */
  createdBy?: { kind?: "subject" | "service"; subjectId: string };
  /** Inclusive ISO-8601 activity lower bound. */
  updatedFrom?: string;
  /** Exclusive ISO-8601 activity upper bound. */
  updatedBefore?: string;
  /** Inclusive ISO-8601 creation lower bound. */
  createdFrom?: string;
  /** Exclusive ISO-8601 creation upper bound. */
  createdBefore?: string;
  /**
   * Only these sessions, at most 200 ids. Narrows the caller's ordinary list
   * (other filters, archive status and Site scope still apply); never widens it.
   * Pass `archiveStatus: "all"` to include archived sessions.
   */
  sessionIds?: readonly string[];
  /**
   * Only runs of this automation: sessions whose `scheduledTaskId` is it.
   * Older servers ignore the filter, so the read fails on them.
   */
  scheduledTaskId?: string;
  /**
   * `group`: runs of one automation that match the page are one row (its
   * newest run by activity, with `scheduledRuns.count`), and the cursor pages
   * by rows. Older servers list every run and omit the `scheduledRuns`
   * receipt; check it before relying on the folding.
   */
  scheduledRuns?: "group";
  /** Return only the complete personal pinned projection. */
  pinsOnly?: boolean;
  /** Skip pinned details when the pinned section is loaded separately. Defaults to true. */
  includePinned?: boolean;
  /** Return archived root chats instead of the active session list. */
  archivedOnly?: boolean;
  /** `archivedAt` orders archived chats by when they were archived. */
  sortBy?: "updatedAt" | "createdAt" | "name" | "archivedAt";
  archiveStatus?: "active" | "archived" | "all";
  /** Stop this caller's finite page read when its owning route is abandoned. */
  signal?: AbortSignal | undefined;
};

const SESSION_PAGE_FILTER_KEYS = [
  "siteAccessId",
  "originSiteId",
  "channelId",
  "createdBy",
  "updatedFrom",
  "updatedBefore",
  "createdFrom",
  "createdBefore",
  "sessionIds",
  "scheduledTaskId",
] as const;

const SESSION_PAGE_STRING_QUERY_KEYS = [
  "updatedFrom",
  "updatedBefore",
  "createdFrom",
  "createdBefore",
  "sortBy",
  "archiveStatus",
  "scheduledTaskId",
  "scheduledRuns",
] as const;

function hasSessionPageFilters(options: SessionListPageOptions): boolean {
  return (
    Boolean(options.needsYouOnly) ||
    Boolean(options.contentArchivedOnly) ||
    Boolean(options.mineOnly) ||
    SESSION_PAGE_FILTER_KEYS.some((key) => options[key] !== undefined)
  );
}

function unsupportedSessionPage(feature: string): Error {
  return new Error(`The connected API does not support ${feature}`);
}

/** Creating, reading, listing and changing sessions. @internal */
export class SessionsApi extends SessionSharingApi {
  async createSession(
    workspaceId: string,
    request: CreateSessionRequest,
  ): Promise<CreateSessionResponse> {
    const limited = request.usageLimitMicros !== undefined && request.usageLimitMicros !== null;
    // Only an initial message a person sends carries their time zone.
    const { body: zoned, automatic } =
      request.initialMessage && request.startMode !== "realtime"
        ? withMessageTimeZone(request, this.options.messageTimeZone)
        : { body: withoutMessageTimeZone(request), automatic: false };
    // A limited create spells out the default start mode. Servers that
    // predate usage limits accept only `realtime` there, so they reject the
    // whole request before creating or starting anything, rather than
    // dropping the unknown limit and starting uncapped work.
    const body: CreateSessionRequest =
      limited && zoned.startMode === undefined ? { ...zoned, startMode: "standard" } : zoned;
    const post = async (payload: CreateSessionRequest) =>
      await this.requestJson<CreateSessionResponse>(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
        payload,
      );
    let created: CreateSessionResponse;
    try {
      try {
        created = await post(body);
      } catch (error) {
        // A relay that predates message time zones refuses the unknown field.
        if (!automatic || !rejectsMessageTimeZoneField(error)) throw error;
        created = await post(withoutMessageTimeZone(body));
      }
    } catch (error) {
      if (
        limited &&
        body.startMode === "standard" &&
        error instanceof OpenGeniApiError &&
        rejectsStartModeField(error)
      ) {
        throw new OpenGeniSessionUsageLimitUnsupportedError(
          "This server does not support task usage limits, so the session was not created. Create it without a usage limit, or upgrade the server.",
          { sessionId: null, cause: error },
        );
      }
      throw error;
    }
    assertSessionUsageLimitEcho(request.usageLimitMicros, created);
    return created;
  }

  /**
   * The task's usage limit and recorded API-equivalent model usage. A child
   * session returns its root's state with `inherited: true`. Servers that
   * predate usage limits return 404.
   */
  async getSessionUsageLimit(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionUsageLimit> {
    return await this.requestJson<SessionUsageLimit>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/usage-limit`,
      undefined,
      {},
      options,
    );
  }

  /**
   * Set (`limitMicros`), lower, raise or clear (`limitMicros: null`) a root
   * task's usage limit with compare-and-set on `expectedVersion`. Person or
   * trusted host only; agents are refused. Changing the limit never resumes
   * paused work. Returns the committed state; 409 on a stale version.
   */
  async setSessionUsageLimit(
    workspaceId: string,
    sessionId: string,
    request: SetSessionUsageLimitRequest,
  ): Promise<SessionUsageLimit> {
    const committed = await this.requestJson<SessionUsageLimit>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/usage-limit`,
      request,
    );
    if (!sessionUsageLimitConfirmed(request, committed)) {
      throw sessionUsageLimitNotConfirmed(sessionId);
    }
    return committed;
  }

  async getNewSessionDraft(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<NewSessionDraft> {
    return await this.requestJson<NewSessionDraft>(
      "GET",
      `/v1/workspaces/${workspaceId}/new-session-draft`,
      undefined,
      {},
      options,
    );
  }

  async saveNewSessionDraft(
    workspaceId: string,
    request: SaveNewSessionDraftRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NewSessionDraft> {
    return await this.requestJson<NewSessionDraft>(
      "PUT",
      `/v1/workspaces/${workspaceId}/new-session-draft`,
      request,
      {},
      options,
    );
  }

  async getSession(
    workspaceId: string,
    sessionId: string,
    options: GetSessionOptions = {},
  ): Promise<Session> {
    const path = sessionPath(workspaceId, sessionId);
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<Session>("GET", path, undefined, {}, { signal }),
      options,
    );
  }

  /** Full operator configuration. Requires sessions:control; not needed to open a chat. */
  async getSessionConfiguration(
    workspaceId: string,
    sessionId: string,
    options: GetSessionOptions = {},
  ): Promise<SessionConfiguration> {
    const path = `${sessionPath(workspaceId, sessionId)}/configuration`;
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<SessionConfiguration>("GET", path, undefined, {}, { signal }),
      options,
    );
  }

  async getToolActionReview(
    workspaceId: string,
    sessionId: string,
    approvalId: string,
  ): Promise<ToolActionReview> {
    return await this.requestJson(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/tool-reviews/${encodeURIComponent(approvalId)}`,
    );
  }

  async getToolReviewDetails(
    workspaceId: string,
    sessionId: string,
    approvalId: string,
    options: { actionDigest: string; path?: string; offset?: number },
  ): Promise<ToolReviewDetailsPage> {
    const query = new URLSearchParams({
      actionDigest: options.actionDigest,
      path: options.path ?? "",
      offset: String(options.offset ?? 0),
    });
    return await this.requestJson(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/tool-reviews/${encodeURIComponent(approvalId)}/details?${query}`,
    );
  }

  /** Exact model-visible prefix captured from the latest provider request. */
  async getSessionModelContext(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionModelContextResponse> {
    return await this.requestJson<SessionModelContextResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/model-context`,
    );
  }

  /**
   * A cheap summary of one chat for its Details panel: context usage,
   * connectors needing reconnect, instruction layers and Knowledge scopes.
   */
  async getSessionDetails(workspaceId: string, sessionId: string): Promise<SessionDetailsResponse> {
    return await this.requestJson<SessionDetailsResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/details`,
    );
  }

  async updateSession(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>("PATCH", sessionPath(workspaceId, sessionId), request);
  }

  /** Replace the durable tool policy or explicitly adopt workspace defaults. */
  async updateSessionToolPolicy(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionToolPolicyRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/tool-policy`,
      request,
    );
  }

  /**
   * Tell the chat that the person finished setup from the capability card the
   * agent posted (connect, add credentials, enable) so the agent continues the
   * request that needed it. Call it after setup is verified, never on failure
   * or cancel. Safe to repeat: the server wakes the agent at most once per
   * card, and not at all once the person has written since the card or while
   * the capability is not yet usable in this chat (`not_needed` with a reason).
   */
  async continueAfterCapabilitySetup(
    workspaceId: string,
    sessionId: string,
    request: ContinueAfterCapabilitySetupRequest,
  ): Promise<ContinueAfterCapabilitySetupResponse> {
    return await this.requestJson<ContinueAfterCapabilitySetupResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/capability-continuations`,
      request,
    );
  }

  /**
   * Replace the session's agent configuration (capabilities, identity,
   * instructions alias, renderer). Omitted fields keep their current values.
   * Uses the tool-policy version (409 when stale) and applies from the next
   * turn. A legacy session converts from its current effective state.
   */
  async updateSessionAgent(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionAgentRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/agent`,
      request,
    );
  }

  /**
   * Replace every Skill the session carries itself (an empty list removes
   * them). Uses the tool-policy version (409 when stale) and applies from the
   * next turn; a running turn keeps the Skills it started with.
   */
  async updateSessionSkills(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionSkillsRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/skills`,
      request,
    );
  }

  /**
   * Remove attached repositories from a session and its child sessions. The
   * agent loses Git and GitHub access to them on its next call, and the next
   * turn removes their folders from the sandbox. Only a person or an API
   * caller can remove repositories.
   */
  async removeSessionResources(
    workspaceId: string,
    sessionId: string,
    request: RemoveSessionResourcesRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/resources/remove`,
      request,
    );
  }

  /**
   * Replace one attached MCP server's approval policy. The change is captured
   * by the next claimed attempt; already-claimed work keeps its immutable
   * policy snapshot.
   */
  async updateSessionMcpApprovalPolicy(
    workspaceId: string,
    sessionId: string,
    serverId: string,
    request: UpdateSessionMcpApprovalPolicyRequest,
  ): Promise<UpdateSessionMcpApprovalPolicyResponse> {
    return await this.requestJson<UpdateSessionMcpApprovalPolicyResponse>(
      "PATCH",
      `${sessionPath(workspaceId, sessionId)}/mcp-servers/${encodeURIComponent(serverId)}/approval-policy`,
      request,
    );
  }

  /** Search durable visible user/assistant text, including unloaded history.
   * Pages may be empty with hasMore=true. Never fall back to title search on
   * older servers. Use listEventPage before/after the returned sequence for context.
   */
  async searchSessionMessages(
    workspaceId: string,
    request: SessionMessageSearchRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionMessageSearchResponse> {
    return this.requestJson<SessionMessageSearchResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/session-message-search`,
      undefined,
      {
        query: request.query,
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        ...(request.groupBy !== undefined ? { groupBy: request.groupBy } : {}),
        ...(request.order !== undefined ? { order: request.order } : {}),
        ...(request.recentSessions !== undefined
          ? { recentSessions: String(request.recentSessions) }
          : {}),
        ...(request.archiveStatus !== undefined ? { archiveStatus: request.archiveStatus } : {}),
        ...(request.limit !== undefined ? { limit: String(request.limit) } : {}),
        ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
      },
      options,
    );
  }

  /** Read one selected search result's complete visible text when <=12,000
   * UTF-16 units. Stale, duplicate or non-message references fail with 404.
   * The response never includes audit payload fields such as modelContext.
   */
  async getSessionMessagePreview(
    workspaceId: string,
    sessionId: string,
    reference: SessionMessagePreviewReference,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionMessagePreview> {
    return this.requestJson<SessionMessagePreview>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(reference.eventId)}/message-preview`,
      undefined,
      { sequence: String(reference.sequence) },
      options,
    );
  }

  async listSessions(
    workspaceId: string,
    options: {
      originSiteId?: string;
      limit?: number;
      parentSessionId?: string | null;
      search?: string;
      /** Only sessions carrying this exact opaque end-user label. */
      scopeSubjectId?: SessionScopeSubjectId;
    } = {},
  ): Promise<Session[]> {
    // Search and Site filtering use the pin-aware page endpoint. An older API silently
    // ignores unknown query parameters on the historical array endpoint, which
    // would turn a search into a plausible-looking unfiltered result. Route
    // these calls through listSessionPage so its rolling-version shape check can
    // fail explicitly on an older server; retain the array endpoint for every
    // pre-existing call shape.
    if (options.search?.trim() || options.originSiteId) {
      const page = await this.listSessionPage(workspaceId, options);
      return [...page.pinned, ...page.sessions];
    }
    return await this.requestJson<Session[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/sessions`,
      undefined,
      sessionListQuery(options),
    );
  }

  /** Pin-aware ordinary-session page with a stable keyset cursor. */
  async listSessionPage(
    workspaceId: string,
    options: SessionListPageOptions = {},
  ): Promise<SessionListResponse> {
    const response = await this.requestSessionPage(
      `/v1/workspaces/${workspaceId}/sessions`,
      options,
    );
    if ("projection" in response) throw unsupportedSessionPage("full session details");
    return response;
  }

  /** Compact rail records; safely projects full pages from older APIs. */
  async listSessionSummaryPage(
    workspaceId: string,
    options: SessionListPageOptions = {},
  ): Promise<SessionListEntryResponse> {
    const response = await this.requestSessionPage(
      `/v1/workspaces/${workspaceId}/sessions`,
      options,
      true,
    );
    if ("projection" in response) return response;
    const { sessionListEntry } = await import("../session-list-entries");
    return {
      ...response,
      projection: "summary",
      pinned: response.pinned.map(sessionListEntry),
      sessions: response.sessions.map(sessionListEntry),
    };
  }

  /**
   * The newest chats of several projects in as few requests as possible: up to
   * 40 projects each, 1 to 5 chats per project (5 by default). A project that
   * is empty, unknown or hidden from the caller has no chats. With
   * `available: false` (an older server, or one still preparing this read)
   * list each project with `listSessionSummaryPage` instead.
   */
  async listProjectChats(
    workspaceId: string,
    options: { channelIds: readonly string[]; limit?: number; signal?: AbortSignal },
  ): Promise<SessionProjectChatsResponse> {
    // As the server returns them, so one project in two spellings is asked for once.
    const channelIds = [...new Set(options.channelIds.map((id) => id.toLowerCase()))];
    const projects: SessionProjectChatsResponse["projects"] = [];
    for (let start = 0; start < channelIds.length; start += PROJECT_CHATS_MAX_PROJECTS) {
      const response = await this.requestJson<SessionProjectChatsResponse | Session[]>(
        "GET",
        `/v1/workspaces/${workspaceId}/sessions`,
        undefined,
        {
          view: "project_chats",
          channelIds: channelIds.slice(start, start + PROJECT_CHATS_MAX_PROJECTS).join(","),
          // Always sent: an older server reads it as the size of its plain list.
          limit: String(options.limit ?? 5),
        },
        { signal: options.signal },
      );
      // An older server ignores the view and returns its plain list.
      if (Array.isArray(response) || !response.available) return { available: false, projects: [] };
      projects.push(...response.projects);
    }
    return { available: true, projects };
  }

  private async requestSessionPage(
    path: string,
    options: SessionListPageOptions,
    summary = false,
  ): Promise<SessionListResponse | SessionListEntryResponse> {
    const search = options.search?.trim();
    if (options.sessionIds !== undefined && options.sessionIds.length === 0) {
      // An empty selection matches nothing; the server requires at least one id.
      const empty = {
        pinned: [],
        sessions: [],
        nextCursor: null,
        sessionIdsApplied: true as const,
      };
      return summary ? { ...empty, projection: "summary" } : empty;
    }
    let result: SessionListResponse | SessionListEntryResponse | Session[];
    try {
      const query: Record<string, string> = {
        view: "page",
        ...sessionListQuery(options),
      };
      if (summary) query.projection = "summary";
      if (options.cursor !== undefined) query.cursor = options.cursor;
      if (search) query.search = search;
      if (options.channelId !== undefined) query.channelId = options.channelId ?? "null";
      if (options.createdBy) {
        if (options.createdBy.kind) query.createdByKind = options.createdBy.kind;
        query.createdBySubjectId = options.createdBy.subjectId;
      }
      for (const key of SESSION_PAGE_STRING_QUERY_KEYS) {
        const value = options[key];
        if (value) query[key] = value;
      }
      if (options.pinsOnly) query.pinsOnly = "true";
      if (options.includeTotals) query.includeTotals = "true";
      if (options.counts === "all") query.counts = "all";
      else if (options.counts) {
        query.counts = "changed";
        query.countsAfter = options.counts.after;
        if (options.counts.changed.length) query.countsChanged = options.counts.changed.join(",");
        if (options.counts.trees.length) query.countsTrees = options.counts.trees.join(",");
      }
      if (options.treeStats) query.treeStats = options.treeStats;
      if (options.needsYouOnly) query.needsYouOnly = "true";
      if (options.contentArchivedOnly) query.contentArchivedOnly = "true";
      if (options.mineOnly) query.mineOnly = "true";
      if (options.includePinned === false) query.includePinned = "false";
      if (options.archivedOnly) query.archivedOnly = "true";
      if (options.sessionIds !== undefined) {
        // An empty selection is answered locally below: it matches nothing.
        query.sessionIds = options.sessionIds.join(",");
      }
      if (options.siteConversations) query.siteConversations = options.siteConversations;
      result = await this.requestJson<SessionListResponse | SessionListEntryResponse | Session[]>(
        "GET",
        path,
        undefined,
        query,
        { signal: options.signal },
      );
    } catch (error) {
      if (error instanceof OpenGeniApiError && error.status === 410) {
        throw new OpenGeniSessionListCursorError(error.status, error.body, {
          ...(error.code ? { code: error.code } : {}),
          retryable: error.retryable,
          ...(error.correlationId ? { correlationId: error.correlationId } : {}),
          outcomeUnknown: error.outcomeUnknown,
          displayMessage: "The session list changed — refresh and try again.",
        });
      }
      throw error;
    }
    const response = result;
    const legacy = Array.isArray(response);
    const filtered = hasSessionPageFilters(options);
    if (
      (options.sortBy !== undefined && (legacy || response.sortBy !== options.sortBy)) ||
      (options.archiveStatus !== undefined &&
        (legacy || response.archiveStatus !== options.archiveStatus))
    ) {
      throw unsupportedSessionPage("the requested session sorting/archive filter");
    }
    if (legacy) {
      // Rolling/same-major compatibility: an older API ignores `view=page` and
      // returns the historical array. That is an honest one-page projection;
      // never pretend it honored a cursor supplied directly by a caller.
      // Older APIs ignore unknown query parameters. Treating their unfiltered
      // array as a successful search would be worse than an explicit rolling-
      // upgrade error (and client-side filtering cannot recover matches beyond
      // the old endpoint's bounded first page).
      const unsupported = options.includeTotals
        ? "complete session totals"
        : options.cursor
          ? "stable session-page cursors"
          : search
            ? "session search"
            : options.pinsOnly
              ? "pins-only session lists"
              : options.archivedOnly
                ? "archived session lists"
                : filtered
                  ? "filtered session lists"
                  : null;
      if (unsupported) throw unsupportedSessionPage(unsupported);
      return { pinned: [], sessions: response, nextCursor: null };
    }
    if (
      options.includeTotals &&
      response.totals === undefined &&
      !(options.counts && response.counts)
    )
      throw unsupportedSessionPage("complete session totals");
    if (options.needsYouOnly && response.needsYouOnly !== true)
      throw unsupportedSessionPage("attention session filtering");
    if (options.contentArchivedOnly && response.contentArchivedOnly !== true)
      throw unsupportedSessionPage("read-only session filtering");
    if (options.mineOnly && response.mineOnly !== true)
      throw unsupportedSessionPage("your-sessions filtering");
    if (options.sessionIds !== undefined && response.sessionIdsApplied !== true)
      throw unsupportedSessionPage("session id filtering");
    if (filtered && response.filtersApplied !== true) {
      throw unsupportedSessionPage("filtered session lists");
    }
    if (
      options.scheduledTaskId !== undefined &&
      response.scheduledTaskId !== options.scheduledTaskId
    )
      throw unsupportedSessionPage("automation-filtered session lists");
    if (
      options.originSiteId &&
      (!response.originSiteId ||
        (options.originSiteId !== "current" && response.originSiteId !== options.originSiteId))
    ) {
      throw unsupportedSessionPage("app-filtered session lists");
    }
    if (
      options.siteAccessId &&
      (!response.siteAccessId ||
        (options.siteAccessId !== "current" && options.siteAccessId !== response.siteAccessId))
    )
      throw unsupportedSessionPage("app access-filtered session lists");
    return response;
  }

  /** Compact, bounded workspace agent hierarchy page. */
  async listAgentTopology(
    workspaceId: string,
    options: {
      limit?: number;
      parentSessionId?: string | null;
      rootSessionId?: string;
      cursor?: string;
      query?: string;
      /** @deprecated use query. */
      search?: string;
      statuses?: SessionStatus[];
      activeOnly?: boolean;
      recentHours?: number;
      subject?: {
        namespace: string;
        type: WorkClaimSubjectType;
        canonicalKey: string;
      };
      claimLimit?: number;
    } = {},
  ): Promise<AgentTopologyPageResponse> {
    const query = options.query?.trim() || options.search?.trim();
    if (query && options.subject) {
      throw new TypeError("listAgentTopology query cannot be combined with an exact subject");
    }
    const params = sessionListQuery(options);
    if (options.rootSessionId) params.rootSessionId = options.rootSessionId;
    if (options.cursor) params.cursor = options.cursor;
    if (query) params.query = query;
    if (options.statuses?.length) params.statuses = options.statuses.join(",");
    if (options.activeOnly !== undefined) params.activeOnly = options.activeOnly ? "true" : "false";
    if (options.recentHours !== undefined) params.recentHours = String(options.recentHours);
    if (options.subject) {
      params.subjectNamespace = options.subject.namespace;
      params.subjectType = options.subject.type;
      params.subjectKey = options.subject.canonicalKey;
    }
    if (options.claimLimit !== undefined) params.claimLimit = String(options.claimLimit);
    return await this.requestJson<AgentTopologyPageResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-topology`,
      undefined,
      params,
    );
  }

  /** Set this authenticated member's personal workspace pin for a session. */
  async updateSessionPin(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionPinRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/pin`,
      request,
    );
  }

  /** Set this authenticated member's explicit read/actively-working state. */
  async updateSessionAttention(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionAttentionRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/attention`,
      request,
    );
  }

  /**
   * Archive this authenticated member's root chat, or restore it (at any
   * time; stored content comes back in the background). Archiving refuses
   * while a sub-chat is in use unless `confirmActiveSubChats` lists it.
   */
  async updateSessionArchive(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionArchiveRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/archive`,
      request,
    );
  }

  /**
   * Keep a session out of the idle-session archive (or allow archiving again).
   * Fails with 409 SESSION_ARCHIVED_READ_ONLY once the session is archived.
   */
  async updateSessionRetention(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionRetentionRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/retention`,
      request,
    );
  }

  /**
   * Turn a chat's unattended mode on or off ("work without me"). Applies from
   * the next turn and is an explicit choice: a person's later message does not
   * change it. Fails with 409 SESSION_ARCHIVED_READ_ONLY once archived.
   */
  async updateSessionUnattended(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionUnattendedRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/unattended`,
      request,
    );
  }

  /** Permanently delete one quiescent root session and its full descendant tree. */
  async deleteSession(
    workspaceId: string,
    sessionId: string,
  ): Promise<{ deletedSessionCount: number }> {
    return await this.requestJson<{ deletedSessionCount: number }>(
      "DELETE",
      sessionPath(workspaceId, sessionId),
    );
  }

  async getSessionLineage(
    workspaceId: string,
    sessionId: string,
    options: GetSessionLineageOptions = {},
  ): Promise<SessionLineageResponse> {
    const path = `${sessionPath(workspaceId, sessionId)}/lineage`;
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<SessionLineageResponse>("GET", path, undefined, {}, { signal }),
      options,
    );
  }
}

/**
 * Servers without usage limits strip the unknown create field. A requested
 * limit that is not echoed back would silently run unlimited, so fail loudly.
 */
function assertSessionUsageLimitEcho(
  requested: number | null | undefined,
  created: CreateSessionResponse,
): void {
  if (requested === undefined || requested === null) return;
  if (created.usageLimit?.limitMicros === requested) return;
  throw new OpenGeniSessionUsageLimitUnsupportedError(
    `The session ${created.id} was created, but the server did not confirm its usage limit; it may not support usage limits. Set the limit with setSessionUsageLimit before sending work, or treat the task as unlimited.`,
    { sessionId: created.id },
  );
}
