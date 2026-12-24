import {
  DeleteSessionQueueItemRequest,
  EditSessionQueueItemRequest,
  LatencyMode,
  MessageTimeZone,
  MoveSessionQueueItemRequest,
  type Permission,
  ReasoningEffort,
  SaveComposerDraftRequest,
  SessionControlRequest,
  SteerSessionQueueItemRequest,
  SubmitComposerDraftRequest,
  permissionsRequiredByFirstPartyTools,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  withHostSessionUsageLimit,
  withSiteSessionOrigin,
} from "@opengeni/core";
import {
  SITE_RUNTIME_SITE_PRINCIPAL,
  type SiteRuntimeConversationRecord,
  type SiteRuntimeReservation,
  finishSiteRuntimeAdmission,
  getOwnedSiteRuntimeConversation,
  getSession,
  listOwnedSiteRuntimeConversations,
  listSessionEvents,
  releaseSiteRuntimeConversationStart,
  reserveSiteRuntimeConversationStart,
  reserveSiteRuntimeConversationWork,
  withSiteRuntimeAdmission,
  withSiteViewerRlsContext,
} from "@opengeni/db";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  siteAgentDataToolsForStart,
  siteAgentInstructions,
} from "../../site-publishing/agent-data-tools";
import { isSubscriptionBilledModel, siteCreditModelIds } from "../../site-publishing/agent-model";
import {
  SITE_AGENT_DEFAULTS_VERSION,
  normalizeSiteAgentSession,
} from "../../site-publishing/agent-session";
import { requireSitePlatformOpen } from "../../site-publishing/platform-usage";
import {
  type SiteRuntimeHost,
  capSiteConversationUsageLimit,
  liftSiteConversationUsageLimit,
  meterSiteRuntime,
  requireServedSiteRuntimeHost,
  requireSiteAgent,
  resolveSiteAgentViewer,
  resolveSiteRuntimeViewer,
  settleSiteRuntimeSpend,
  siteNotAvailableForViewer,
  siteOutsiderUnfundedRefusal,
  siteReservationRefused,
  siteRuntimeBudgetKey,
  siteRuntimeBudgetLimits,
  siteRuntimeForwardedResponse,
  type siteRuntimeLimitProfile,
  siteRuntimeSessionRequest,
  siteWideBudget,
  sweepSiteRuntimeReservations,
} from "../../site-publishing/runtime";
import { sitePublishingError } from "../../site-publishing/service";
import {
  SITE_VISIBLE_SESSION_EVENT_TYPES,
  siteSessionEventPage,
  siteSessionEventPageResponse,
  siteSessionEventStreamResponse,
} from "../../site-publishing/session-events";
import {
  siteAcceptedEventView,
  siteAcceptedMessageView,
  siteControlResultView,
  siteControlView,
  siteDraftView,
  siteHumanInputListView,
  siteHumanInputRequestView,
  siteQueueMutationView,
  siteQueueView,
} from "../../site-publishing/session-views";
import type { SiteRuntimeViewer } from "../../site-publishing/viewer";
import { type RuntimeRequest, parseJson, unsupported, invalidSiteRequest } from "./requests";
import type { SiteViewerAccess } from "./viewer-access";

/** Conversations a viewer's list shows. */
const LIST_LIMIT = 20;

const MESSAGE_MAX_CHARS = 20_000;

const ClientEventId = z.string().min(1).max(200).optional();

const CreateConversationRequest = z
  .object({
    initialMessage: z.string().trim().min(1).max(MESSAGE_MAX_CHARS),
    idempotencyKey: z.string().min(1).max(200).optional(),
    model: z.string().min(1).optional(),
    reasoningEffort: ReasoningEffort.optional(),
    latencyMode: LatencyMode.optional(),
    // The viewer's IANA time zone, so the assistant sees the message's local time.
    timeZone: MessageTimeZone.optional(),
  })
  .passthrough();

const SendMessageRequest = z
  .object({
    type: z.literal("user.message"),
    clientEventId: ClientEventId,
    payload: z
      .object({
        text: z.string().trim().min(1).max(MESSAGE_MAX_CHARS),
        timeZone: MessageTimeZone.optional(),
      })
      .passthrough(),
  })
  .passthrough();

const SteerRequest = z
  .object({
    text: z.string().trim().min(1).max(MESSAGE_MAX_CHARS),
    clientEventId: ClientEventId,
    timeZone: MessageTimeZone.optional(),
  })
  .passthrough();

/** Fields of a session a Site viewer sees: the conversation, not the workspace behind it. */
const SITE_SESSION_FIELDS = [
  "id",
  "status",
  "title",
  "titleSource",
  "initialMessage",
  "model",
  "reasoningEffort",
  "latencyMode",
  "parentSessionId",
  "activeTurnId",
  "initialTurnId",
  "lastSequence",
  "queueVersion",
  "queueHeadPosition",
  "queueTailPosition",
  "effectiveControl",
  "inputWait",
  "activelyWorking",
  "requiresActionSince",
  "awaitingConnectionSince",
  "createdAt",
  "updatedAt",
] as const;

const SITE_USAGE_LIMIT_FIELDS = [
  "basis",
  "rootSessionId",
  "inherited",
  "status",
  "limitMicros",
  "usedMicros",
  "coverage",
] as const;

function pick(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (key in value) out[key] = value[key];
  return out;
}

/**
 * The Site-safe projection of a session: no account or workspace ids,
 * instructions, tools or policies, metadata, creator, sandbox or diagnostics.
 */
export function siteSessionProjection(session: unknown): Record<string, unknown> {
  if (!session || typeof session !== "object" || Array.isArray(session)) return {};
  const value = session as Record<string, unknown>;
  const projected = pick(value, SITE_SESSION_FIELDS);
  if ("effectiveControl" in projected)
    projected.effectiveControl = siteControlView(projected.effectiveControl);
  const usage = value.usageLimit;
  if (usage && typeof usage === "object" && !Array.isArray(usage))
    projected.usageLimit = pick(usage as Record<string, unknown>, SITE_USAGE_LIMIT_FIELDS);
  return projected;
}

/**
 * Query parameters a Site viewer may pass to an event page (anything else is
 * dropped). Class filters and `latest` are not offered: they select hidden
 * event types by class, and the Site projection hides those anyway.
 */
const EVENT_QUERY = ["after", "before", "direction", "excludeTypes", "compact"] as const;

/** Monitoring-read page sizes: the default, and the most one page returns. */
const SITE_EVENT_PAGE_DEFAULT = 40;

const SITE_EVENT_PAGE_MAX = 500;

function allowedQuery(url: URL, names: readonly string[], extra: Record<string, string> = {}) {
  const params = new URLSearchParams();
  for (const name of names) {
    const value = url.searchParams.get(name);
    if (value !== null) params.set(name, value);
  }
  for (const [name, value] of Object.entries(extra)) params.set(name, value);
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** A session id derived from the viewer's create idempotency key (same key, same conversation). */
function idempotentSessionId(seed: string): string {
  const hex = createHash("sha256").update(seed, "utf8").digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** State and helpers that several of the route groups below share. */
export function createSiteSessionOperations(deps: ApiRouteDeps, access: SiteViewerAccess) {
  const { dispatch, siteViewerModels } = access;
  /** The viewer's own conversations, with native member or viewer-bound outsider authority. */
  const sessions = async (
    request: RuntimeRequest,
    id: string,
    host: SiteRuntimeHost & { versionId: string },
    viewer: SiteRuntimeViewer,
    limits: Awaited<ReturnType<typeof siteRuntimeLimitProfile>>["limits"],
  ): Promise<Response> => {
    const { context, url } = request;
    const base = `/v1/workspaces/${host.scope.workspaceId}/sessions`;
    // Every forwarded call runs inside the Site's origin, and also
    // carries the Site and version headers the API's Site frame guard
    // validates; sessions and turns it starts record this Site and version.
    const siteOrigin = { siteId: host.site.id, title: host.site.title, versionId: host.versionId };
    const reauthorizeViewer = async () => {
      const liveHost = await requireServedSiteRuntimeHost(deps, host.domain, request.fields.host);
      const liveViewer = (
        await resolveSiteAgentViewer(
          deps,
          liveHost,
          await resolveSiteRuntimeViewer(deps, liveHost, request.fields),
        )
      ).viewer;
      if (
        liveHost.site.id !== host.site.id ||
        liveViewer.principal !== viewer.principal ||
        liveViewer.kind !== viewer.kind ||
        liveViewer.sessionId !== viewer.sessionId
      )
        throw siteNotAvailableForViewer(
          "agent",
          "This conversation is no longer available to this viewer",
        );
    };
    let pendingAdmission: { sessionId: string; admissionId: string } | undefined;
    const send = async (
      method: string,
      path: string,
      body?: unknown,
      extraPermissions?: readonly Permission[],
    ) => {
      await reauthorizeViewer();
      const execute = () =>
        withSiteViewerRlsContext({ siteId: host.site.id, principal: viewer.principal }, () =>
          withSiteSessionOrigin(siteOrigin, async () =>
            dispatch(
              await siteRuntimeSessionRequest(deps, host, viewer, {
                origin: url.origin,
                method,
                path,
                reauthorize: reauthorizeViewer,
                ...(body === undefined ? {} : { body }),
                ...(extraPermissions ? { extraPermissions } : {}),
              }),
            ),
          ),
        );
      const pending = pendingAdmission;
      if (!pending) return await execute();
      // The trusted context fences every session write through enqueue commit.
      // A thrown/unknown dispatch retains its marker; recovery reconciles it.
      const response = await withSiteRuntimeAdmission(
        { ...pending, workspaceId: host.scope.workspaceId },
        execute,
      );
      await finishSiteRuntimeAdmission(deps.db, host.scope, pending);
      pendingAdmission = undefined;
      if (!response.ok) {
        const current = await getOwnedSiteRuntimeConversation(deps.db, host.scope, {
          sessionId: pending.sessionId,
          siteId: host.site.id,
          viewerPrincipal: viewer.principal,
        });
        if (current) await settleSiteRuntimeSpend(deps, host, current, { release: true });
      }
      return response;
    };
    /** A forwarded session read, answered with the Site-safe projection. */
    const projected = async (response: Response, status = response.status) => {
      if (!response.ok) return siteRuntimeForwardedResponse(response);
      return context.json(siteSessionProjection(await response.json()), status as 200);
    };
    /** Forward, and answer a success with a Site-safe view of its body. */
    const forwardView = async (
      method: string,
      path: string,
      view: (value: unknown) => unknown,
      body?: unknown,
    ) => {
      const response = await send(method, path, body);
      if (!response.ok) {
        const unfunded = await siteOutsiderUnfundedRefusal(viewer, response);
        if (unfunded) throw unfunded;
        return siteRuntimeForwardedResponse(response);
      }
      return context.json(view(await response.json()) as object, response.status as 200);
    };
    const notFound = () =>
      sitePublishingError(
        404,
        "not_found",
        "site_conversation_not_found",
        "Conversation not found",
      );
    const budgets = siteRuntimeBudgetLimits(limits, deps.settings);
    /**
     * Reserve, and when a Site-wide budget refuses, release reservations
     * finished conversations no longer need and retry once (unless the Site
     * was swept moments ago).
     */
    const reserve = async (run: () => Promise<SiteRuntimeReservation>) => {
      let reservation = await run();
      if (siteWideBudget(reservation) && (await sweepSiteRuntimeReservations(deps, host)))
        reservation = await run();
      if (!reservation.ok) throw siteReservationRefused(reservation);
      return reservation;
    };

    if (id === "sessions.list") {
      const owned = await listOwnedSiteRuntimeConversations(deps.db, host.scope, {
        siteId: host.site.id,
        viewerPrincipal: viewer.principal,
        limit: LIST_LIMIT,
      });
      const listed: unknown[] = [];
      for (const conversation of owned) {
        const response = await send("GET", `${base}/${conversation.sessionId}`);
        if (response.ok) listed.push(siteSessionProjection(await response.json()));
        else await response.body?.cancel();
      }
      return context.json({
        pinned: [],
        sessions: listed,
        nextCursor: null,
        originSiteId: host.site.id,
        // The runtime lists this Site's current viewer only. Confirm that
        // filter for the native SDK, not unsupported workspace search/filter
        // semantics that this bounded projection does not implement.
        filtersApplied: [...url.searchParams.keys()].every((key) =>
          ["originSiteId", "view", "projection", "limit"].includes(key),
        ),
      });
    }

    if (id === "sessions.create") {
      const input = parseJson(request.body, CreateConversationRequest);
      requireSiteAgent(deps, host, viewer, limits);
      // The Opengeni-wide platform brake stops public visitors' agent turns.
      if (viewer.kind === "guest" || viewer.kind === "user")
        await requireSitePlatformOpen(deps, "guest_agent");
      const models = await siteViewerModels(host, viewer, limits);
      if (input.model && !models.allowed.includes(input.model))
        throw siteNotAvailableForViewer(
          "agent_model",
          "This model is not available to you on this app",
        );
      if (models.unavailable)
        throw siteNotAvailableForViewer(
          "agent_model",
          "This app's assistant is only available to workspace members right now",
          { reason: "no_credit_billed_model" },
        );
      if (
        viewer.kind === "guest" &&
        deps.settings.sitesGuestAgentHumanCheck &&
        !request.fields.human
      )
        throw sitePublishingError(
          403,
          "forbidden",
          "site_human_check_required",
          "Confirm you are human to use this app's assistant",
        );
      // A replayed idempotency key names the same conversation: answer it again.
      const requestedSessionId = input.idempotencyKey
        ? idempotentSessionId(`${host.site.id}\n${viewer.principal}\n${input.idempotencyKey}`)
        : randomUUID();
      let repair: { conversation: SiteRuntimeConversationRecord; model: string } | undefined;
      if (input.idempotencyKey) {
        const replay = await getOwnedSiteRuntimeConversation(deps.db, host.scope, {
          sessionId: requestedSessionId,
          siteId: host.site.id,
          viewerPrincipal: viewer.principal,
        });
        if (replay) {
          // A lost start response may have left only a reservation. Reconcile
          // before replay so this key cannot remain stuck on a missing session.
          await settleSiteRuntimeSpend(deps, host, replay);
          const retained = await getOwnedSiteRuntimeConversation(deps.db, host.scope, {
            sessionId: requestedSessionId,
            siteId: host.site.id,
            viewerPrincipal: viewer.principal,
          });
          if (retained) {
            const shell = await getSession(deps.db, host.scope.workspaceId, requestedSessionId);
            const started = await listSessionEvents(
              deps.db,
              host.scope.workspaceId,
              requestedSessionId,
              {
                includeTypes: ["session.created"],
                payloadMode: "none",
                limit: 1,
              },
            );
            if (!shell || started.length > 0)
              return await projected(await send("GET", `${base}/${replay.sessionId}`), 202);
            // Core deliberately retains a keyed shell when initialization fails.
            // Re-enter its keyed Start repair, never insert/count a new conversation.
            repair = { conversation: retained, model: shell.model };
          }
        }
      }
      // Settle the viewer's recent spend so the day budget sees it.
      if (!repair && viewer.kind !== "member" && deps.settings.privacyOnlyMeAllowed === false)
        throw siteNotAvailableForViewer(
          "private_conversations",
          "Private app conversations are disabled by this deployment",
        );
      for (const conversation of await listOwnedSiteRuntimeConversations(deps.db, host.scope, {
        siteId: host.site.id,
        viewerPrincipal: viewer.principal,
        limit: 5,
      }))
        await settleSiteRuntimeSpend(deps, host, conversation);
      const agent = host.publication.agent;

      if (repair) {
        const previous = repair.conversation;
        const legacyMember =
          viewer.kind === "member" &&
          previous.viewerKind === "member" &&
          previous.budgetKey === SITE_RUNTIME_SITE_PRINCIPAL;
        if (
          (previous.budgetKey !== siteRuntimeBudgetKey(viewer) && !legacyMember) ||
          (viewer.kind !== "member" && previous.toolIds.length > 0)
        )
          throw sitePublishingError(
            409,
            "conflict",
            "site_conversation_outdated",
            "This app's assistant changed since this conversation started; start a new one",
          );
        if (
          viewer.kind !== "member" &&
          !(await siteCreditModelIds(deps, host.scope, host.site.id)).includes(repair.model)
        )
          throw siteNotAvailableForViewer(
            "agent_model",
            "This app's assistant cannot use that model for you",
            { reason: "subscription_model" },
          );
        if (viewer.kind === "member" && previous.limitMicros !== null)
          await liftSiteConversationUsageLimit(
            deps,
            host,
            requestedSessionId,
            previous.limitMicros,
            null,
          );
      }
      // People outside the workspace get this Site's own data tools, pinned
      // to this Site and acting as this viewer (site-publishing/agent-data-tools.ts).
      // Members chat with their own tools, so they get none here.
      const dataTools =
        viewer.kind === "member"
          ? []
          : await siteAgentDataToolsForStart(deps, host.scope, host.site.id);
      const dataToolPermissions = permissionsRequiredByFirstPartyTools(dataTools);
      // One transaction counts the start and reserves a per-turn estimate
      // against the visitor's and the Site's windows; only the funded allowance
      // becomes the session's usage limit, set in the create transaction. The
      // row also records the tools the conversation gets, so narrowing them
      // later stops it.
      const admissionId = randomUUID();
      const reservation = await reserve(() =>
        repair
          ? reserveSiteRuntimeConversationWork(deps.db, host.scope, {
              admissionId,
              sessionId: requestedSessionId,
              limits: budgets,
              newTurn: false,
              uncapped: viewer.kind === "member",
              repairStart: true,
            })
          : reserveSiteRuntimeConversationStart(deps.db, host.scope, {
              admissionId,
              sessionId: requestedSessionId,
              siteId: host.site.id,
              viewerPrincipal: viewer.principal,
              viewerKind: viewer.kind,
              viewerEmail: viewer.email,
              toolIds: [],
              versionId: host.versionId,
              limits: budgets,
              budgetKey: siteRuntimeBudgetKey(viewer),
            }),
      );
      if (reservation.alreadyStarted)
        return await projected(await send("GET", `${base}/${requestedSessionId}`), 202);
      pendingAdmission = { sessionId: requestedSessionId, admissionId };
      const body = {
        initialMessage: input.initialMessage,
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
        requestedSessionId,
        ...(viewer.kind === "member" ? { visibility: "private" } : {}),
        startMode: "standard",
        ...(viewer.kind === "member"
          ? {}
          : {
              agentAccess: "session",
              memoryScope: "off",
              rigId: null,
              // Only this Site's data tools; never management or workspace tools.
              firstPartyMcpTools: dataTools,
              ...(dataTools.length > 0 ? { firstPartyMcpPermissions: dataToolPermissions } : {}),
              agent: {
                capabilities: {
                  from: "none",
                  humanInput: false,
                  skills: false,
                  // A visitor may ask how the chat processes their data.
                  privacyFacts: true,
                  ...(dataTools.length > 0 ? { artifacts: true } : {}),
                },
              },
              // No sandbox: a Site's agent answers from the page and the Site's
              // data, with no shell or workspace files.
              sandboxBackend: "none",
              tools: [],
            }),
        ...(repair
          ? { model: repair.model }
          : input.model || models.default
            ? { model: input.model ?? models.default }
            : {}),
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        ...(input.latencyMode === undefined ? {} : { latencyMode: input.latencyMode }),
        ...(viewer.kind === "member"
          ? agent.instructions?.trim()
            ? { instructions: agent.instructions.trim() }
            : {}
          : { instructions: siteAgentInstructions(host, viewer, dataTools, agent.instructions) }),
        metadata: {
          opengeniPublishedSite: {
            siteId: host.site.id,
            versionId: host.versionId,
            viewerKind: viewer.kind,
            ...(viewer.kind === "member"
              ? {}
              : { agentDefaultsVersion: SITE_AGENT_DEFAULTS_VERSION }),
          },
        },
        ...(input.idempotencyKey ? { idempotencyKey: `site-runtime:${requestedSessionId}` } : {}),
      };
      const start = () => send("POST", base, body, dataToolPermissions);
      // Workspace members get no Site budget at all: their conversation is an
      // ordinary session under the workspace's normal limits, so no session
      // usage limit is stamped on it, whatever the Site's limits say.
      const usageLimitMicros =
        viewer.kind === "member" || repair ? null : reservation.executionLimitMicros;
      let created: Response;
      try {
        // Initial create's limit command is idempotent, not a top-up. A retained
        // shell must receive its newly funded ceiling before core repairs it.
        if (repair && viewer.kind !== "member" && reservation.executionLimitMicros !== null) {
          try {
            await capSiteConversationUsageLimit(deps, host, requestedSessionId, null);
          } catch (error) {
            // Dispatch has not begun: this failure is definitive, unlike a
            // lost response from core's initialization transaction.
            await finishSiteRuntimeAdmission(deps.db, host.scope, pendingAdmission);
            pendingAdmission = undefined;
            const retained = await getOwnedSiteRuntimeConversation(deps.db, host.scope, {
              sessionId: requestedSessionId,
              siteId: host.site.id,
              viewerPrincipal: viewer.principal,
            });
            if (retained) await settleSiteRuntimeSpend(deps, host, retained, { release: true });
            throw error;
          }
        }
        created =
          usageLimitMicros === null
            ? await start()
            : await withHostSessionUsageLimit(
                { subjectId: `site:${host.site.id}`, limitMicros: usageLimitMicros },
                start,
              );
      } catch (error) {
        await releaseUnstarted(host.scope, requestedSessionId);
        throw error;
      }
      if (created.status !== 202) {
        await releaseUnstarted(host.scope, requestedSessionId);
        const unfunded = await siteOutsiderUnfundedRefusal(viewer, created);
        if (unfunded) throw unfunded;
        return siteRuntimeForwardedResponse(created);
      }
      const session = (await created.json().catch(() => null)) as { id?: unknown } | null;
      if (session?.id !== requestedSessionId) {
        // Never leave a conversation running that its owner record does not track.
        if (typeof session?.id === "string")
          await send("POST", `${base}/${session.id}/control`, {
            action: "cancel",
            clientEventId: `site-runtime-untracked:${session.id}`,
            reason: "The conversation could not be tracked",
          }).then((response) => response.body?.cancel());
        await releaseUnstarted(host.scope, requestedSessionId);
        throw sitePublishingError(
          502,
          "upstream_unavailable",
          "site_conversation_failed",
          "The conversation could not be started",
        );
      }
      await meterSiteRuntime(deps, host, { type: "conversation", viewer });
      return context.json(siteSessionProjection(session), 202);
    }

    const sessionId = /^\/sessions\/([^/]+)/u.exec(request.suffix)?.[1] ?? "";
    const conversation = await getOwnedSiteRuntimeConversation(deps.db, host.scope, {
      sessionId,
      siteId: host.site.id,
      viewerPrincipal: viewer.principal,
    });
    if (!conversation) throw notFound();
    const target = `${base}/${conversation.sessionId}`;
    // An EventSource reconnect resumes from Last-Event-ID (forwarded by the
    // gateway); in-process dispatch carries it as the stream's `after` cursor.
    const streamQuery = () => {
      const extra: Record<string, string> = {};
      const lastEventId = request.context.req.header("last-event-id")?.trim();
      const after = Number(url.searchParams.get("after") ?? 0);
      if (lastEventId && /^\d{1,15}$/u.test(lastEventId) && !(after > Number(lastEventId)))
        extra.after = lastEventId;
      return allowedQuery(url, ["after", "transport"], extra);
    };
    /**
     * Event pages and the stream deliver the same Site-safe projection
     * (site-publishing/session-events.ts): allowlisted event types and
     * payload fields, with hidden events as placeholders so sequences stay
     * contiguous. The page is read whole from the API (every type, stored
     * payloads) because the projection, not the read mode, decides what a
     * viewer sees, and message text must not be cut to a preview. Page sizes
     * and the default newest-first order are those of a monitoring read;
     * `payloadMode=none` drops payloads.
     */
    const payloadNone = url.searchParams.get("payloadMode") === "none";
    const eventQuery = (includeTypes: string | null) => {
      const requested = Number(url.searchParams.get("limit") ?? SITE_EVENT_PAGE_DEFAULT);
      const limit = Number.isFinite(requested)
        ? Math.min(SITE_EVENT_PAGE_MAX, Math.max(1, Math.floor(requested)))
        : SITE_EVENT_PAGE_DEFAULT;
      const ordered = ["after", "before", "direction"].some((name) => url.searchParams.has(name));
      return allowedQuery(url, EVENT_QUERY, {
        mode: "forensic",
        payloadMode: payloadNone ? "none" : "full",
        limit: String(limit),
        ...(ordered ? {} : { direction: "before" }),
        ...(includeTypes ? { includeTypes } : {}),
      });
    };
    /** Requested types a viewer can see; null when none of them is visible. */
    const visibleIncludeTypes = (): string | null | undefined => {
      const raw = url.searchParams.get("includeTypes");
      if (raw === null) return undefined;
      const visible = raw
        .split(",")
        .map((type) => type.trim())
        .filter((type) => SITE_VISIBLE_SESSION_EVENT_TYPES.has(type));
      return visible.length > 0 ? [...new Set(visible)].join(",") : null;
    };
    // The agent and budget checks every message-bearing operation passes.
    const admitAgentWork = async (newTurn: boolean) => {
      requireSiteAgent(deps, host, viewer, limits);
      if (viewer.kind === "guest" || viewer.kind === "user")
        await requireSitePlatformOpen(deps, "guest_agent");
      // Tools and budgets are bound when a conversation starts. One holding a
      // tool the Site no longer gives this viewer (removed, or the viewer left
      // the workspace or lost the permission), or counted as a member's while
      // the viewer no longer is one (or the reverse), takes no more work.

      // A member's conversation started before members were kept out of the
      // Site's windows counts in `*` and stays usable; its reservations stay
      // in the windows they were made in.
      const legacyMember =
        viewer.kind === "member" &&
        conversation.viewerKind === "member" &&
        conversation.budgetKey === SITE_RUNTIME_SITE_PRINCIPAL;
      if (
        (conversation.budgetKey !== siteRuntimeBudgetKey(viewer) && !legacyMember) ||
        (viewer.kind !== "member" && conversation.toolIds.length > 0)
      )
        throw sitePublishingError(
          409,
          "conflict",
          "site_conversation_outdated",
          "This app's assistant changed since this conversation started; start a new one",
        );
      // People outside the workspace never use a subscription-billed model,
      // whatever model the conversation holds.
      if (viewer.kind !== "member") {
        const session = await getSession(deps.db, host.scope.workspaceId, conversation.sessionId);
        if (
          session &&
          !(await siteCreditModelIds(deps, host.scope, host.site.id)).includes(session.model)
        )
          throw siteNotAvailableForViewer(
            "agent_model",
            "This app's assistant cannot use that model for you",
            { reason: "subscription_model" },
          );
      }
      await normalizeSiteAgentSession(
        deps,
        host,
        viewer,
        conversation.sessionId,
        conversation.toolIds,
      );
      const usage = await settleSiteRuntimeSpend(deps, host, conversation);
      // Clear the stamped session cap before dropping the durable conversation
      // marker. Failure refuses admission and preserves the marker for retry.
      if (viewer.kind === "member" && conversation.limitMicros !== null)
        await liftSiteConversationUsageLimit(
          deps,
          host,
          conversation.sessionId,
          conversation.limitMicros,
          usage,
        );
      const admissionId = randomUUID();
      const admitted = await reserve(() =>
        reserveSiteRuntimeConversationWork(deps.db, host.scope, {
          admissionId,
          sessionId: conversation.sessionId,
          limits: budgets,
          newTurn,
          uncapped: viewer.kind === "member",
        }),
      );
      // Stamp the funded ceiling before work, including atomic top-ups and
      // reduced caps. Members never carry a Site-imposed usage limit.
      pendingAdmission = { sessionId: conversation.sessionId, admissionId };
      try {
        if (admitted.executionLimitMicros !== null && viewer.kind !== "member")
          await capSiteConversationUsageLimit(deps, host, conversation.sessionId, usage);
      } catch (error) {
        // No dispatch has begun, so failure here is definitive. Reconcile the
        // queue before refunding: a previous turn may still be executing.
        await finishSiteRuntimeAdmission(deps.db, host.scope, pendingAdmission);
        pendingAdmission = undefined;
        await settleSiteRuntimeSpend(
          deps,
          host,
          { sessionId: conversation.sessionId, admissions: conversation.admissions + 1 },
          { release: true },
        );
        throw error;
      }
    };
    /**
     * A Site's composer drafts are text only: no workspace resources,
     * timeline annotations, credentials or connection accounts, and only a
     * model the Site allows (or the conversation's own).
     */
    const siteDraft = async (
      draft: Pick<
        z.infer<typeof SaveComposerDraftRequest>,
        "text" | "resources" | "annotations" | "model" | "reasoningEffort" | "latencyMode"
      >,
    ) => {
      if (draft.text.length > MESSAGE_MAX_CHARS)
        throw invalidSiteRequest(`A message is at most ${MESSAGE_MAX_CHARS} characters`);
      if (draft.resources.length > 0 || (draft.annotations?.length ?? 0) > 0)
        throw invalidSiteRequest("Messages on a published app are text only");
      const conversationModel = async () => {
        const current = await send("GET", target);
        const session = current.ok
          ? ((await current.json().catch(() => null)) as { model?: unknown } | null)
          : (await current.body?.cancel(), null);
        return typeof session?.model === "string" ? session.model : null;
      };
      // Without a model the draft follows the conversation's own settings,
      // which are always allowed; only the billing rule still applies.
      const model = draft.model ?? (await conversationModel());
      if (model === null) throw invalidSiteRequest("This conversation is not available");
      const allowed = new Set((await siteViewerModels(host, viewer, limits)).allowed);
      // People outside the workspace never use a subscription-billed model.
      if (viewer.kind !== "member" && isSubscriptionBilledModel([], model))
        throw siteNotAvailableForViewer(
          "agent_model",
          "This app's assistant cannot use that model for you",
          { reason: "subscription_model" },
        );
      if (draft.model !== undefined && !allowed.has(draft.model)) {
        if ((await conversationModel()) !== draft.model)
          throw sitePublishingError(
            400,
            "validation_failed",
            "site_model_not_allowed",
            "This app's assistant cannot use that model",
          );
      }
      return {
        text: draft.text,
        annotations: [],
        resources: [],
        ...(draft.model !== undefined ? { model: draft.model } : {}),
        ...(draft.reasoningEffort !== undefined ? { reasoningEffort: draft.reasoningEffort } : {}),
        ...(draft.latencyMode !== undefined ? { latencyMode: draft.latencyMode } : {}),
      };
    };
    switch (id) {
      case "sessions.get":
        await settleSiteRuntimeSpend(deps, host, conversation);
        return await projected(await send("GET", target));
      case "sessions.events": {
        const payload = payloadNone ? ("none" as const) : ("summary" as const);
        const includeTypes = visibleIncludeTypes();
        // Asking only for hidden types yields nothing rather than everything.
        if (includeTypes === null) return siteSessionEventPage([], { payload });
        return await siteSessionEventPageResponse(
          await send("GET", `${target}/events${eventQuery(includeTypes ?? null)}`),
          { payload },
        );
      }
      case "sessions.stream":
        return siteSessionEventStreamResponse(
          await send("GET", `${target}/events/stream${streamQuery()}`),
        );
      case "sessions.queue":
        return await forwardView("GET", `${target}/queue`, siteQueueView);
      case "sessions.humanInput":
        return await forwardView(
          "GET",
          `${target}/human-input-requests${allowedQuery(url, ["status"])}`,
          siteHumanInputListView,
        );
      case "sessions.humanInput.get": {
        const requestId = /\/human-input-requests\/([^/]+)$/u.exec(request.suffix)?.[1];
        if (!requestId) throw unsupported();
        return await forwardView(
          "GET",
          `${target}/human-input-requests/${requestId}`,
          siteHumanInputRequestView,
        );
      }
      case "sessions.queue.item": {
        const item = /\/queue\/([^/]+)\/(move|edit|steer|delete)$/u.exec(request.suffix);
        if (!item) throw unsupported();
        const [, turnId, action] = item;
        const path = `${target}/queue/${turnId}/${action}`;
        switch (action) {
          case "move": {
            const move = parseJson(request.body, MoveSessionQueueItemRequest);
            requireSiteAgent(deps, host, viewer, limits);
            return await forwardView("POST", path, siteQueueMutationView, move);
          }
          case "edit": {
            const edit = parseJson(request.body, EditSessionQueueItemRequest);
            requireSiteAgent(deps, host, viewer, limits);
            return await forwardView("POST", path, siteQueueMutationView, edit);
          }
          case "delete": {
            const remove = parseJson(request.body, DeleteSessionQueueItemRequest);
            requireSiteAgent(deps, host, viewer, limits);
            return await forwardView("POST", path, siteQueueMutationView, remove);
          }
          default: {
            // Steering a queued message runs it now: the message was counted
            // when it was sent, but the agent and spend checks still apply.
            const steer = parseJson(request.body, SteerSessionQueueItemRequest);
            await admitAgentWork(false);
            return await forwardView("POST", path, siteQueueMutationView, steer);
          }
        }
      }
      case "sessions.composerDraft.get":
        return await forwardView("GET", `${target}/composer-draft`, siteDraftView);
      case "sessions.composerDraft.put": {
        const draft = parseJson(request.body, SaveComposerDraftRequest);
        requireSiteAgent(deps, host, viewer, limits);
        return await forwardView("PUT", `${target}/composer-draft`, siteDraftView, {
          ...(await siteDraft(draft)),
          expectedRevision: draft.expectedRevision,
        });
      }
      case "sessions.composerDraft.submit": {
        const submit = parseJson(request.body, SubmitComposerDraftRequest);
        if (
          submit.modelContext !== undefined ||
          (submit.mcpCredentialUpdates?.length ?? 0) > 0 ||
          submit.connectionAccounts.length > 0 ||
          submit.personalResourceAttachment !== undefined
        )
          throw invalidSiteRequest("Messages on a published app are text only");
        const draft = await siteDraft(submit);
        await admitAgentWork(true);
        return await forwardView(
          "POST",
          `${target}/composer-draft/submit`,
          siteAcceptedMessageView,
          {
            ...draft,
            expectedDraftRevision: submit.expectedDraftRevision,
            clientEventId: submit.clientEventId,
            delivery: submit.delivery,
            ...(submit.controlEtag ? { controlEtag: submit.controlEtag } : {}),
            ...(submit.timeZone ? { timeZone: submit.timeZone } : {}),
          },
        );
      }
      case "sessions.send": {
        const message = parseJson(request.body, SendMessageRequest);
        await admitAgentWork(true);
        return await forwardView("POST", `${target}/events`, siteAcceptedEventView, {
          type: "user.message",
          ...(message.clientEventId ? { clientEventId: message.clientEventId } : {}),
          payload: {
            text: message.payload.text,
            ...(message.payload.timeZone ? { timeZone: message.payload.timeZone } : {}),
          },
        });
      }
      case "sessions.steer": {
        const steer = parseJson(request.body, SteerRequest);
        await admitAgentWork(false);
        return await forwardView("POST", `${target}/steer`, siteAcceptedMessageView, {
          text: steer.text,
          ...(steer.clientEventId ? { clientEventId: steer.clientEventId } : {}),
          ...(steer.timeZone ? { timeZone: steer.timeZone } : {}),
        });
      }
      case "sessions.control": {
        const control = parseJson(request.body, SessionControlRequest);
        // Pausing or cancelling is always allowed; resuming starts work again.
        if (control.action === "resume") await admitAgentWork(false);
        const controlled = await send("POST", `${target}/control`, {
          action: control.action,
          clientEventId: control.clientEventId,
          ...(control.reason ? { reason: control.reason } : {}),
          ...(control.action === "stop" && control.expectOnlyReply === true
            ? { expectOnlyReply: true }
            : {}),
        });
        // Settled after the control applied: a cancelled conversation releases
        // its reservation at once.
        if (control.action !== "resume" && controlled.ok)
          await settleSiteRuntimeSpend(deps, host, conversation);
        if (!controlled.ok) return siteRuntimeForwardedResponse(controlled);
        return context.json(
          siteControlResultView(await controlled.json()) as object,
          controlled.status as 200,
        );
      }
      default:
        throw unsupported();
    }
  };

  /**
   * Undo a conversation start whose session does not exist (the create was
   * refused or failed before commit). A session that does exist stays
   * tracked: its usage limit caps it and settling releases what it does not use.
   */
  const releaseUnstarted = async (
    scope: { accountId: string; workspaceId: string },
    sessionId: string,
  ) => {
    // A failed read keeps the reservation: settling releases it once the
    // session is known to be missing or idle.
    const exists = await getSession(deps.db, scope.workspaceId, sessionId).then(
      (session) => session !== null,
      () => true,
    );
    if (!exists) await releaseSiteRuntimeConversationStart(deps.db, scope, { sessionId });
  };

  return { sessions };
}

export type SiteSessionOperations = ReturnType<typeof createSiteSessionOperations>;
