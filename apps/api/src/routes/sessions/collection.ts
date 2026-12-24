import {
  type AccessGrant,
  type AgentTopologyPageResponse,
  CreateSessionRequest,
  SaveNewSessionDraftRequest,
  type Session,
  SessionMessageSearchRequest,
  type SessionProjectChatsResponse,
  sessionAgentFieldNamesOrgAgent,
} from "@opengeni/contracts";
import {
  SITE_FRAME_HEADER,
  siteFrameBodyRefusal,
  withoutFileResources,
} from "@opengeni/contracts/site-session-http";
import {
  SessionUsageLimitHttpError,
  createSessionForRequest,
  currentSiteSessionOrigin,
  getActorNewSessionDraft,
  getManagedHumanSessionCreateCapabilities,
  hasPermission,
  hasVerifiedOwningUserAuthorization,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireSessionAuthorizationListScope,
  resolveMemberExecutionDefault,
  resolveWorkspaceCatalogSettings,
  saveActorNewSessionDraft,
  sessionUsageLimitForRead,
  updateSessionProfile,
  withSiteSessionOrigin,
} from "@opengeni/core";
import {
  type Database,
  NewSessionDraftConflictError,
  type SessionDiscoveryAncestor,
  type SessionDiscoveryOrderBy,
  SessionListAccessError,
  SessionListCursorError,
  SessionListCursorExpiredError,
  type SessionListWithoutSkillsResponse,
  SessionMessageSearchCursorError,
  type SessionWithoutSkills,
  currentSiteViewerRlsContext,
  getAgent,
  listSessionDiscoveryAncestorPaths,
  listSessionDiscoverySummaries,
  listSessionEntriesForSubject,
  listSessionProjectPreviewsForSubject,
  listSessionsForSubject,
  listWorkspaceBackgroundCommandsForSubject,
  searchSessionMessagesForSubject,
  setSessionKeepLive,
  withDatabaseQueryCancellation,
} from "@opengeni/db";
import { backgroundCommandActivityForSessions } from "@opengeni/db/session-background-commands";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError, z } from "zod";
import { prepareAgentChatCreate } from "../../agent-chats";
import { isAgentActingAsPerson } from "../../http/acting-person";
import { boundedLimit } from "../../http/common";
import { parseRequestQuery } from "../../http/request-body";
import { allSettledInOrder } from "../../http/settled-in-order";
import { measureSessionCreatePhase } from "../../session-create-observability";
import { resolveSiteSessionOrigin, siteViewConversationContext } from "../../site-session-origin";
import {
  observeWorkDiscovery,
  summarizeWorkDiscoveryRows,
} from "../../work-discovery-observability";
import { requireAiProcessingConsent } from "../ai-processing-consent";
import { requireUsableSessionAvatar } from "../session-avatar";
import type { SessionChatResponse } from "../session-chat-response";
import {
  prewarmSessionCreateResponseReads,
  readSessionResponsePair,
} from "../session-response-reads";
import { sessionAuthorizationHttpError, sessionCreateErrorResponse } from "./http-responses";
import {
  agentTopologyQuery,
  encodeAgentTopologyCursor,
  sessionListQuery,
  sessionProjectChatsQuery,
} from "./list-query";
import {
  acceptsCompactSessionResponse,
  compactSessionResponse,
  loadEffectivePolicyContext,
  sessionAutomationFacts,
  sessionResponse,
  sessionScheduleTargetsForGrant,
  withEffectivePolicy,
  zodErrorFields,
} from "./projection";
import type { SessionRouteDeps } from "./route-context";

export function registerSessionCollectionRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { settings, db, objectStorage } = deps;
  app.get("/v1/workspaces/:workspaceId/session-tenancy/capabilities", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:create",
    );
    return c.json(await getManagedHumanSessionCreateCapabilities(deps, authorization, workspaceId));
  });

  app.post("/v1/workspaces/:workspaceId/sessions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await measureSessionCreatePhase(deps.observability, "authorization", () =>
      requireAccessGrantAuthorization(c, deps, workspaceId, "sessions:create"),
    );
    const grant = authorization.grant;
    let payload: unknown;
    try {
      payload = await measureSessionCreatePhase(deps.observability, "body_read", () =>
        c.req.json(),
      );
    } catch {
      return c.json(
        {
          code: "INVALID_SESSION_CREATE_REQUEST",
          message: "Invalid session create request: request body must contain valid JSON",
        },
        422,
      );
    }
    // A realtime shell admits no turn; the realtime entry points gate provider use separately.
    const intent = payload as { initialMessage?: unknown; goal?: unknown } | null;
    if (typeof intent?.initialMessage === "string" || intent?.goal != null) {
      await requireAiProcessingConsent(c, deps);
    }
    let session: Session;
    try {
      const requestedProfile = CreateSessionRequest.parse(
        withoutOrgAgentFieldsForPreflight(payload),
      ).profile;
      // only a person present in the app or the host's server sets a
      // task usage limit; an agent acting for a person cannot, even null.
      if (
        (payload as { usageLimitMicros?: unknown }).usageLimitMicros !== undefined &&
        isAgentActingAsPerson(c)
      ) {
        throw new SessionUsageLimitHttpError(
          403,
          "session_usage_limit_forbidden",
          "Only a person or the application's server can set a task usage limit.",
        );
      }
      const origin = await measureSessionCreatePhase(deps.observability, "site_origin", () =>
        resolveSiteSessionOrigin(
          db,
          grant,
          c.req.header("x-opengeni-site-id"),
          c.req.header("x-opengeni-site-version"),
          // A frame without a published Site (inline HTML, a preview) is
          // recorded as that frame, so its later requests reach this session.
          {
            marker: c.req.header("x-opengeni-site-frame"),
            frameId: c.req.header("x-opengeni-site-frame-id"),
          },
        ),
      );
      // Site provenance binds the private audience, not the agent's tools or
      // capabilities. Ordinary session creation resolves the viewer's settings.
      const siteOrigin = origin ?? currentSiteSessionOrigin();
      if (siteOrigin && currentSiteViewerRlsContext()?.siteId !== siteOrigin.siteId) {
        // The console's own Site view (this request names the Site's id and
        // version without a frame marker; Site code is always marked)
        // attaches the person's files to the first message, as it does to
        // every later one. Site code still may not, and neither does an
        // origin carried over from elsewhere in the request.
        const consoleSiteView =
          Boolean(origin?.siteId) && c.req.header(SITE_FRAME_HEADER) === undefined;
        const refused = siteFrameBodyRefusal(
          "sessions.create",
          "/sessions",
          consoleSiteView ? withoutFileResources(payload) : payload,
        );
        if (refused)
          return c.json(
            {
              code: "SITE_SESSION_TOOLS_FORBIDDEN",
              message: "This session field must be set in the console, not by an app page",
              details: { code: "site_frame_field_forbidden", field: refused },
            },
            403,
          );
        // Ordinary Site viewers use native Only-me ownership. An agent preview
        // inherits its parent's native visibility; the Site audience binding
        // additionally restricts that execution to the parent's real owner.
        if (grant.principalKind !== "agent_attempt")
          (payload as Record<string, unknown>).visibility = "private";
        // Started beside the Site in the console's Site view (its id and
        // version without a frame marker: not Site code, which the bridge
        // always marks), by someone who may publish it: the first message
        // says which Site "the Site" is. Later messages carry the console's
        // own context. Server-authored; the caller's context was refused above.
        if (
          siteOrigin.siteId &&
          c.req.header(SITE_FRAME_HEADER) === undefined &&
          hasPermission(grant.permissions, "artifacts:publish", grant.permissionMode) &&
          typeof (payload as { initialMessage?: unknown }).initialMessage === "string"
        ) {
          const context = await siteViewConversationContext(db, grant, siteOrigin);
          if (context) (payload as Record<string, unknown>).modelContext = context;
        }
      }
      // A chat with an Only me agent is Only me unless the caller chose;
      // choosing shared is refused when the chat is bound.
      await defaultAgentChatVisibility(deps, grant, workspaceId, payload);
      // Checked before anything is created: an avatar the chat could not show
      // refuses the request instead of leaving a half-made chat.
      if (requestedProfile?.avatar) {
        await requireUsableSessionAvatar(deps, grant, requestedProfile.avatar, {
          sharedWithWorkspace: (payload as { visibility?: unknown }).visibility !== "private",
        });
      }
      const agentChat = await prepareAgentChatCreate(deps, grant, workspaceId, payload);
      // The response reads after the commit use more pooled connections at
      // once than the create does. Ask for them now, so they open while the
      // create runs instead of holding the response. Only a hint: it writes
      // nothing, decides nothing and cannot fail the request.
      await measureSessionCreatePhase(deps.observability, "connection_prewarm", () =>
        prewarmSessionCreateResponseReads(db, acceptsCompactSessionResponse(c)),
      );
      const create = () =>
        createSessionForRequest(deps, grant, workspaceId, payload, authorization, agentChat);
      session = await measureSessionCreatePhase(deps.observability, "core_create", () =>
        origin ? withSiteSessionOrigin(origin, create) : create(),
      );
    } catch (error) {
      return sessionCreateErrorResponse(c, error);
    }
    // A creator may exempt its new session from the idle-session archive (a
    // persistent agent, for example). Creation committed; this only marks it.
    if ((payload as { keepLive?: unknown }).keepLive === true) {
      const kept = await setSessionKeepLive(db, {
        workspaceId,
        sessionId: session.id,
        keepLive: true,
      });
      if (kept.status === "updated") session = { ...session, retention: kept.retention };
    }
    // The requested name, description and avatar, written as the person's own
    // (a user title stays pinned over automatic titling). Creation committed;
    // a failure here leaves an ordinary chat that can still be renamed.
    const profile = (payload as { profile?: CreateSessionRequest["profile"] }).profile;
    if (profile && (profile.title || profile.description || profile.avatar)) {
      try {
        const updated = await updateSessionProfile(
          deps,
          grant,
          session.id,
          {
            title: profile.title,
            description: profile.description ?? undefined,
            avatar: profile.avatar,
          },
          "user",
        );
        session = {
          ...session,
          title: updated.title,
          titleSource: profile.title ? "user" : session.titleSource,
          description: updated.description,
          avatar: updated.avatar,
        };
      } catch (error) {
        deps.observability?.warn("session create profile write failed", {
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Creation committed. Independent response reads may overlap on a pool;
    // keep policy failures outside the create-rejection boundary.
    const [response, usageLimit] = await readSessionResponsePair(
      db,
      () =>
        measureSessionCreatePhase(deps.observability, "response_projection", () =>
          withEffectivePolicy(
            deps,
            workspaceId,
            grant.subjectId,
            session,
            compactSessionResponse(c),
          ),
        ),
      () =>
        (payload as { usageLimitMicros?: unknown }).usageLimitMicros !== undefined
          ? sessionUsageLimitForRead(db, session, { subjectId: grant.subjectId })
          : Promise.resolve(undefined),
    );
    return c.json(usageLimit ? { ...response, usageLimit } : response, 202);
  });

  app.get("/v1/workspaces/:workspaceId/new-session-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    const catalog = await resolveWorkspaceCatalogSettings(db, settings, {
      accountId: grant.accountId,
      workspaceId,
    });
    const [draft, memberDefault] = await Promise.all([
      getActorNewSessionDraft(
        { settings: catalog.settings, db },
        grant,
        workspaceId,
        authorization,
      ),
      resolveMemberExecutionDefault(db, settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }),
    ]);
    // A fresh form starts on the caller's own default when it is usable now.
    // Without one the draft keeps its usual shape and the form follows the
    // workspace default.
    return c.json(
      memberDefault.usable && memberDefault.target
        ? { ...draft, memberDefaultExecutionTarget: memberDefault.target }
        : draft,
    );
  });

  app.put("/v1/workspaces/:workspaceId/new-session-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:create",
    );
    const grant = authorization.grant;
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        {
          code: "INVALID_NEW_SESSION_DRAFT_REQUEST",
          message: "Invalid new-session draft request: request body must contain valid JSON",
        },
        422,
      );
    }
    try {
      SaveNewSessionDraftRequest.parse(payload);
      const catalog = await resolveWorkspaceCatalogSettings(db, settings, {
        accountId: grant.accountId,
        workspaceId,
      });
      return c.json(
        await saveActorNewSessionDraft(
          { settings: catalog.settings, db, objectStorage },
          grant,
          workspaceId,
          payload,
          authorization.canonicalManagedHumanSession,
          authorization,
        ),
      );
    } catch (error) {
      if (error instanceof NewSessionDraftConflictError) {
        return c.json(
          {
            code: "NEW_SESSION_DRAFT_CONFLICT",
            message: error.message,
            currentRevision: error.currentRevision,
          },
          409,
        );
      }
      if (error instanceof ZodError) {
        return c.json(
          {
            code: "INVALID_NEW_SESSION_DRAFT_REQUEST",
            message: `Invalid new-session draft request: ${zodErrorFields(error)} failed schema validation`,
          },
          422,
        );
      }
      throw error;
    }
  });

  app.get("/v1/workspaces/:workspaceId/session-message-search", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    // A single-session filter is not authority: both searches use the complete
    // live host/agent list scope, plus ordinary private/archive/RLS boundaries.
    let authorizationScope;
    try {
      authorizationScope = await requireSessionAuthorizationListScope(deps, grant, "http");
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    const raw = c.req.query();
    const parsed = parseRequestQuery(
      SessionMessageSearchRequest,
      {
        ...raw,
        ...(raw.limit !== undefined ? { limit: Number(raw.limit) } : {}),
        ...(raw.recentSessions !== undefined ? { recentSessions: Number(raw.recentSessions) } : {}),
      },
      { status: 400, message: "Invalid session message search request" },
    );
    try {
      return c.json(
        await searchSessionMessagesForSubject(
          db,
          workspaceId,
          parsed,
          {
            subjectId: grant.subjectId,
            ...(authorizationScope ? { authorizationScope } : {}),
            personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
          },
          { signal: c.req.raw.signal },
        ),
      );
    } catch (error) {
      if (error instanceof SessionListAccessError)
        throw new HTTPException(403, { message: error.message, cause: error });
      if (error instanceof SessionMessageSearchCursorError)
        throw new HTTPException(400, { message: error.message });
      // Clients are told to cancel superseded searches, so an abort here is a
      // routine client disconnect, never a server failure. Match the existing
      // client-gone convention (mcp/request-abort.ts): 499 with an empty body,
      // which a departed client never reads and monitors never count as 5xx.
      if (c.req.raw.signal.aborted || (error instanceof Error && error.name === "AbortError"))
        return new Response(null, { status: 499 });
      throw error;
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // First-use authorization may admit a member. Do not cancel that write.
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const signal = c.req.raw.signal;
    const readSessionList = async () => {
      const grant = authorization.grant;
      let authorizationScope;
      try {
        authorizationScope = await requireSessionAuthorizationListScope(deps, grant, "http");
      } catch (error) {
        throw sessionAuthorizationHttpError(error);
      }
      // Console-only command projection shares chat discovery authorization; it
      // neither adds a command lifecycle nor changes ordinary session responses.
      if (c.req.query("view") === "running_commands") {
        const cursor = c.req.query("cursor");
        if (cursor !== undefined && !z.string().uuid().safeParse(cursor).success)
          throw new HTTPException(400, { message: "Invalid running command cursor" });
        try {
          return c.json(
            await listWorkspaceBackgroundCommandsForSubject(
              db,
              workspaceId,
              {
                subjectId: grant.subjectId,
                ...(authorizationScope ? { authorizationScope } : {}),
                personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
              },
              cursor,
            ),
          );
        } catch (error) {
          if (error instanceof SessionListAccessError)
            throw new HTTPException(403, { message: error.message, cause: error });
          throw error;
        }
      }
      // An older API ignores this view and answers with the plain array, which
      // tells a client to list each project instead.
      if (c.req.query("view") === "project_chats") {
        const { channelIds, limit } = sessionProjectChatsQuery(c.req.query());
        let previews;
        try {
          previews = await listSessionProjectPreviewsForSubject(db, workspaceId, {
            subjectId: grant.subjectId,
            ...(authorizationScope ? { authorizationScope } : {}),
            personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
            channelIds,
            limit,
          });
        } catch (error) {
          if (error instanceof SessionListAccessError)
            throw new HTTPException(403, { message: error.message, cause: error });
          throw error;
        }
        const decorateEntry = await sessionEntryDecorator(
          db,
          grant,
          workspaceId,
          previews.projects.flatMap((project) => project.sessions.map((session) => session.id)),
        );
        return c.json({
          available: previews.available,
          projects: previews.projects.map((project) => ({
            ...project,
            sessions: project.sessions.map((session) => decorateEntry(session)),
          })),
        } satisfies SessionProjectChatsResponse);
      }
      const pageView = c.req.query("view") === "page";
      const query = sessionListQuery(c.req.query(), pageView);
      const projection = c.req.query("projection");
      if (projection !== undefined && projection !== "summary")
        throw new HTTPException(400, { message: 'projection must be "summary"' });
      if (projection && !pageView)
        throw new HTTPException(400, { message: 'summary projection requires view="page"' });
      const summary = projection === "summary";
      let page:
        | SessionListWithoutSkillsResponse
        | Awaited<ReturnType<typeof listSessionEntriesForSubject>>;
      try {
        const listOptions: Parameters<typeof listSessionsForSubject>[2] = {
          subjectId: grant.subjectId,
          limit: boundedLimit(query.limit),
          materializeSnapshot: pageView,
          ...(query.cursor ? { cursor: query.cursor } : {}),
          ...(query.search ? { search: query.search } : {}),
          ...(query.pinsOnly ? { pinsOnly: true } : {}),
          ...(query.includeTotals ? { includeTotals: true } : {}),
          ...(query.counts ? { counts: query.counts } : {}),
          ...(query.treeStats ? { treeStats: query.treeStats } : {}),
          ...(query.needsYouOnly ? { needsYouOnly: true } : {}),
          ...(query.contentArchivedOnly ? { contentArchivedOnly: true } : {}),
          ...(query.mineOnly ? { mineOnly: true } : {}),
          ...(query.includePinned === false ? { includePinned: false } : {}),
          ...(query.archivedOnly ? { archivedOnly: true } : {}),
          ...(query.sortBy ? { sortBy: query.sortBy } : {}),
          ...(query.archiveStatus ? { archiveStatus: query.archiveStatus } : {}),
          ...(query.parentSessionId !== undefined
            ? { parentSessionId: query.parentSessionId }
            : {}),
          ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
          ...(query.originSiteId ? { originSiteId: query.originSiteId } : {}),
          ...(query.siteAccessId ? { siteAccessId: query.siteAccessId } : {}),
          ...(query.siteConversations ? { siteConversations: query.siteConversations } : {}),
          ...(query.scheduledRuns ? { scheduledRuns: query.scheduledRuns } : {}),
          ...(query.scheduledTaskId !== undefined
            ? { scheduledTaskId: query.scheduledTaskId }
            : {}),
          ...(query.createdBy ? { createdBy: query.createdBy } : {}),
          ...(query.updatedFrom ? { updatedFrom: query.updatedFrom } : {}),
          ...(query.updatedBefore ? { updatedBefore: query.updatedBefore } : {}),
          ...(query.createdFrom ? { createdFrom: query.createdFrom } : {}),
          ...(query.createdBefore ? { createdBefore: query.createdBefore } : {}),
          ...(query.scopeSubjectId ? { scopeSubjectId: query.scopeSubjectId } : {}),
          ...(query.sessionIds ? { sessionIds: query.sessionIds } : {}),
          ...(authorizationScope ? { authorizationScope } : {}),
          // A managed human's own personal workspace has no membership row, so
          // the list's removal fence must fall back to the organization-membership
          // pointer, only with verified native or external owning-user provenance.
          personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        };
        // A compact response never carries Skill folders, so its read leaves them unread.
        page = summary
          ? await listSessionEntriesForSubject(db, workspaceId, listOptions)
          : await listSessionsForSubject(
              db,
              workspaceId,
              listOptions,
              acceptsCompactSessionResponse(c) ? "omit" : "read",
            );
      } catch (error) {
        if (error instanceof SessionListAccessError) {
          throw new HTTPException(403, { message: error.message, cause: error });
        }
        if (error instanceof SessionListCursorExpiredError) {
          // The caller's short-lived snapshot is no longer usable. Keep this
          // distinct from auth, network, and validation failures so clients can
          // rebase a retained continuation exactly once instead of retrying the
          // expired cursor forever.
          throw new HTTPException(410, { message: error.message });
        }
        if (error instanceof SessionListCursorError) {
          throw new HTTPException(400, { message: error.message });
        }
        throw error;
      }
      // The page body carries this fact directly. Preserve the historical array
      // body for older clients while still making its older-pin omission visible
      // to raw HTTP consumers without changing that response shape.
      c.header("x-opengeni-pinned-truncated", page.pinnedTruncated === true ? "true" : "false");
      const pageSessionIds = [...page.pinned, ...page.sessions].map((session) => session.id);
      // The decorations read independent facts about the same page, so they run
      // together instead of adding one database round trip after another. The
      // compact projection carries no execution configuration to decorate.
      const policyRead =
        "projection" in page
          ? null
          : loadEffectivePolicyContext(
              deps,
              workspaceId,
              grant.subjectId,
              [...page.pinned, ...page.sessions],
              acceptsCompactSessionResponse(c),
            );
      // Its failure is reported below, after the reads before it, as before.
      void policyRead?.catch(() => undefined);
      const decorateEntry = await sessionEntryDecorator(db, grant, workspaceId, pageSessionIds);
      if ("projection" in page) {
        return c.json({
          ...page,
          ...(query.hasPageFilters ? { filtersApplied: true as const } : {}),
          ...(query.originSiteId ? { originSiteId: query.originSiteId } : {}),
          ...(query.scheduledTaskId !== undefined
            ? { scheduledTaskId: query.scheduledTaskId }
            : {}),
          pinned: page.pinned.map((session) => decorateEntry(session)),
          ...(query.siteAccessId ? { siteAccessId: query.siteAccessId } : {}),
          sessions: page.sessions.map((session) => decorateEntry(session)),
        });
      }
      // The response varies by Accept from the point the policy read used to start.
      compactSessionResponse(c);
      const policy = await policyRead;
      if (!policy) throw new Error("Session list policy context was not loaded");
      const decorate = (session: SessionWithoutSkills): SessionChatResponse =>
        sessionResponse(decorateEntry(session), policy);
      if (pageView) {
        return c.json({
          ...page,
          ...(query.hasPageFilters ? { filtersApplied: true as const } : {}),
          ...(query.originSiteId ? { originSiteId: query.originSiteId } : {}),
          ...(query.scheduledTaskId !== undefined
            ? { scheduledTaskId: query.scheduledTaskId }
            : {}),
          pinned: page.pinned.map(decorate),
          ...(query.siteAccessId ? { siteAccessId: query.siteAccessId } : {}),
          sessions: page.sessions.map(decorate),
        });
      }
      // Same-major compatibility: listSessions() has historically returned an
      // array. Preserve that wire shape while adding personal pin metadata/order;
      // cursor consumers opt into the additive page view. A query flag rather
      // than a /sessions/page path is deliberate: an older API safely ignores it
      // and returns its historical array instead of treating "page" as a UUID.
      return c.json([...page.pinned, ...page.sessions].map(decorate));
    };
    try {
      signal.throwIfAborted();
      // PostgreSQL joins its protocol cancel before returning the transaction
      // connection to the pool.
      const response = await withDatabaseQueryCancellation(db, signal, readSessionList);
      return signal.aborted ? new Response(null, { status: 499 }) : response;
    } catch (error) {
      // A superseded search is a client disconnect, not a server failure.
      if (signal.aborted) return new Response(null, { status: 499 });
      throw error;
    }
  });

  app.get("/v1/workspaces/:workspaceId/agent-topology", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    let authorizationScope;
    try {
      authorizationScope = await requireSessionAuthorizationListScope(deps, grant, "http");
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    const query = agentTopologyQuery(c.req.query());
    const startedAtMs = performance.now();
    const mode = query.subject ? "subject" : query.query ? "query" : "browse";
    const metricAuthorizationScope = authorizationScope?.kind === "scoped" ? "scoped" : "workspace";
    try {
      const orderBy: SessionDiscoveryOrderBy =
        query.query || query.subject ? "relevance" : "updatedAt";
      const page = await listSessionDiscoverySummaries(db, workspaceId, {
        limit: query.limit,
        orderBy,
        subjectId: grant.subjectId,
        ...(query.cursor ? { cursor: query.cursor } : {}),
        ...(query.parentSessionId !== undefined ? { parentSessionId: query.parentSessionId } : {}),
        ...(query.rootSessionId ? { rootSessionId: query.rootSessionId } : {}),
        ...(query.query ? { query: query.query } : {}),
        ...(query.statuses ? { statuses: query.statuses } : {}),
        activeOnly: query.activeOnly,
        ...(query.recentHours !== undefined ? { recentHours: query.recentHours } : {}),
        ...(query.subject ? { subject: query.subject } : {}),
        ...(query.claimLimit !== undefined ? { claimLimit: query.claimLimit } : {}),
        includeWorkDiscovery: true,
        ...(authorizationScope ? { authorizationScope } : {}),
      });
      const ancestorPaths =
        query.query || query.subject
          ? await listSessionDiscoveryAncestorPaths(
              db,
              workspaceId,
              page.sessions.map((session) => session.id),
              authorizationScope ?? undefined,
              grant.subjectId,
            )
          : new Map<string, SessionDiscoveryAncestor[]>();
      const sessions: AgentTopologyPageResponse["sessions"] = page.sessions.map((session) => {
        const blocker = session.effectiveControl.primaryBlocker;
        return {
          id: session.id,
          title: session.title,
          titleTruncated:
            session.titleOriginalChars !== null &&
            session.titleOriginalChars > Array.from(session.title ?? "").length,
          parentSessionId: session.parentSessionId,
          rootSessionId: session.rootSessionId,
          nestedAgentDepth: session.nestedAgentDepth,
          ancestorPath: (ancestorPaths.get(session.id) ?? []).map((ancestor) => ({
            id: ancestor.id,
            title: ancestor.title,
            titleTruncated:
              ancestor.titleOriginalChars !== null &&
              ancestor.titleOriginalChars > Array.from(ancestor.title ?? "").length,
          })),
          status: session.status,
          goal: session.goal
            ? {
                status: session.goal.status,
                summary: session.goal.text,
                summaryTruncated:
                  session.goal.textOriginalChars > Array.from(session.goal.text).length,
              }
            : null,
          pause: {
            state: session.effectiveControl.state,
            additionalBlockerCount: session.effectiveControl.additionalBlockerCount,
            source: blocker
              ? {
                  kind: blocker.kind,
                  ...(blocker.sessionId ? { sessionId: blocker.sessionId } : {}),
                  displayName: blocker.displayName,
                  displayNameTruncated:
                    blocker.displayNameOriginalChars > Array.from(blocker.displayName).length,
                }
              : null,
          },
          children: session.treeStats,
          relatedWork: session.workDiscovery,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        };
      });
      const response = {
        sessions,
        total: page.total,
        hasMore: page.hasMore,
        humanAdvisoriesEnabled: true,
        nextCursor: page.nextCursor
          ? encodeAgentTopologyCursor({
              cursor: page.nextCursor,
              parentSessionId: query.parentSessionId === undefined ? "all" : query.parentSessionId,
              rootSessionId: query.rootSessionId ?? null,
              query: query.query ?? null,
              statuses: query.statuses ?? [],
              activeOnly: query.activeOnly,
              recentHours: query.recentHours ?? null,
              subject: query.subject ?? null,
              claimLimit: query.claimLimit ?? null,
            })
          : null,
      } satisfies AgentTopologyPageResponse;
      observeWorkDiscovery(deps.observability, {
        surface: "agent_topology",
        mode,
        outcome: sessions.length === 0 ? "empty" : "ok",
        authorizationScope: metricAuthorizationScope,
        durationMs: performance.now() - startedAtMs,
        responseBytes: Buffer.byteLength(JSON.stringify(response), "utf8"),
        ...summarizeWorkDiscoveryRows(sessions),
      });
      return c.json(response);
    } catch (error) {
      observeWorkDiscovery(deps.observability, {
        surface: "agent_topology",
        mode,
        outcome: "error",
        authorizationScope: metricAuthorizationScope,
        durationMs: performance.now() - startedAtMs,
        responseBytes: 0,
        resultCount: 0,
        overlapCount: 0,
        matchCounts: {},
      });
      throw error;
    }
  });
}

/**
 * The create body as the route's early check reads it. An `agent` that names
 * an organization agent (a key, an id or `{ ref }`) is not today's agent
 * object; the core create resolves and validates it, so the early check reads
 * the rest of the body. Every other body is returned unchanged.
 */
export function withoutOrgAgentFieldsForPreflight(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const request = payload as Record<string, unknown>;
  if (!sessionAgentFieldNamesOrgAgent(request["agent"])) return payload;
  const { agent: _orgAgent, ...rest } = request;
  return rest;
}

/** Adds what every session list row shows about its commands and automations. */
async function sessionEntryDecorator(
  db: Database,
  grant: AccessGrant,
  workspaceId: string,
  sessionIds: string[],
) {
  const [commandActivity, scheduleTargets] = await allSettledInOrder([
    backgroundCommandActivityForSessions(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionIds,
    }),
    sessionScheduleTargetsForGrant(db, grant, workspaceId, sessionIds),
  ] as const);
  return <Row extends { id: string }>(session: Row) => {
    const activity = commandActivity.get(session.id);
    return {
      ...session,
      ...sessionAutomationFacts(scheduleTargets, session.id),
      ...(activity ? { backgroundCommandActivity: activity } : {}),
    };
  };
}

/** Stable, value-free JSON errors for only the create-session boundary. */
/** An Only me agent's chat defaults to Only me (see sessionAgentBinding). */
async function defaultAgentChatVisibility(
  deps: SessionRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  payload: unknown,
): Promise<void> {
  if (!payload || typeof payload !== "object") return;
  const request = payload as Record<string, unknown>;
  if (typeof request["agentId"] !== "string" || request["visibility"] !== undefined) return;
  const agent = await getAgent(
    deps.db,
    { accountId: grant.accountId, workspaceId },
    request["agentId"],
  ).catch(() => null);
  if (agent?.visibility === "private") request["visibility"] = "private";
}
