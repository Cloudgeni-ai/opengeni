import type { z } from "zod";
import { parseRequestBody } from "../http/request-body";
import { liveStreamSignal } from "../http/server-drain";
import { approvalForbiddenHttpError } from "../http/api-error";
import {
  AuthRun,
  AuthRunListResponse,
  CreateInteractionInterventionRequest,
  CreateNetworkRouteRequest,
  CreateSiteAuthConnectionRequest,
  InteractionIntervention,
  InteractionInterventionListResponse,
  InteractionInterventionMutationResponse,
  NetworkRoute,
  NetworkRouteListResponse,
  NetworkRouteMutationResponse,
  ResolveInteractionInterventionRequest,
  SiteAuthConnection,
  SiteAuthConnectionListResponse,
  SiteAuthConnectionMutationResponse,
  UpdateNetworkRouteRequest,
  UpdateSiteAuthConnectionRequest,
  type AccessGrant,
  type SessionAuthorizationOperation,
} from "@opengeni/contracts";
import {
  BrowserSessionNotFoundError,
  ComputerSessionNotFoundError,
  acceptSessionApprovalDecision,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  InteractionResourceStateError,
  createInteractionIntervention,
  createNetworkRoute,
  createSiteAuthConnection,
  getAuthRun,
  getBrowserSessionControlRecord,
  getComputerSessionControlRecord,
  getInteractionIntervention,
  getInteractionInterventionApprovalTarget,
  getNetworkRoute,
  getSiteAuthConnection,
  interactionSourceSessions,
  listAuthRuns,
  listInteractionInterventions,
  listNetworkRoutes,
  listSiteAuthConnections,
  anyVisibleBadgeApp,
  listVisibleSessionInvalidationHints,
  sessionListChangesFor,
  resolveInteractionIntervention,
  updateNetworkRoute,
  updateSiteAuthConnection,
  type InteractionResourceRef,
} from "@opengeni/db";
import {
  callerHasLimitedCredential,
  getManagedAuthRequestActorEpoch,
  hasPermission,
  siteViewerForGrant,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  hasVerifiedOwningUserAuthorization,
  requireFreshAccessGrant,
  requirePermission,
  requireSessionAuthorization,
  requireSessionAuthorizationListScope,
  type ApiRouteDeps,
  workflowIdForSession,
} from "@opengeni/core";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  browserSseDeliveryOptions,
  sseWorkspaceInteractionRevisionStream,
  sseWorkspaceLiveStream,
} from "../http/sse";
import { filterInteractionSessionsForGrant } from "../interaction-agent-access";
import { observeInterventionMutation } from "../interaction-metrics";
import { workspaceControlEventVisibility } from "../workspace-control-visibility";

export function registerInteractionResourceRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/live-events/stream", async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    await requireAccessGrant(context, deps, workspaceId, "workspace:read");
    // Host ACLs can change outside our database. Without an invalidation
    // contract from that host, retain polling rather than promise completeness.
    const source = deps.sessionAuthorization ? undefined : sessionListChangesFor(deps.db);
    return await sseWorkspaceLiveStream(
      deps.db,
      deps.bus,
      grant.accountId,
      workspaceId,
      nonnegativeSafeIntegerQuery(context, "controlAfter", 0),
      nonnegativeSafeIntegerQuery(context, "interactionAfter", 0),
      liveStreamSignal(context),
      {
        ...browserSseDeliveryOptions(context.req.query("transport")),
        observability: deps.observability,
        actorEpoch: getManagedAuthRequestActorEpoch(context.req.raw) ?? undefined,
        visibleControlEvents: workspaceControlEventVisibility(deps, workspaceId, authorization),
        sessionLists: source
          ? {
              source,
              subjectId: grant.subjectId,
              authorizeIds: async (ids) => {
                const freshGrant = await requireFreshAccessGrant(
                  context,
                  deps,
                  workspaceId,
                  "sessions:read",
                );
                requirePermission(freshGrant, "workspace:read");
                const authorizationScope = await requireSessionAuthorizationListScope(
                  deps,
                  freshGrant,
                  "http",
                );
                return await listVisibleSessionInvalidationHints(deps.db, workspaceId, ids, {
                  subjectId: freshGrant.subjectId,
                  ...(authorizationScope ? { authorizationScope } : {}),
                  personalWorkspaceOwnerException:
                    hasVerifiedOwningUserAuthorization(authorization),
                });
              },
              authorizeBadgeApps: async (appIds) => {
                const freshGrant = await requireFreshAccessGrant(
                  context,
                  deps,
                  workspaceId,
                  "sessions:read",
                );
                if (
                  !hasPermission(
                    freshGrant.permissions,
                    "artifacts:read",
                    freshGrant.permissionMode,
                  )
                )
                  return false;
                if (appIds === null) return true;
                const viewer = await siteViewerForGrant(deps.db, freshGrant);
                return viewer.privateSubject
                  ? await anyVisibleBadgeApp(deps.db, {
                      workspaceId,
                      subjectId: viewer.privateSubject,
                      siteIds: appIds,
                    })
                  : false;
              },
            }
          : undefined,
        reauthorize: async () => {
          const freshGrant = await requireFreshAccessGrant(
            context,
            deps,
            workspaceId,
            "sessions:read",
          );
          requirePermission(freshGrant, "workspace:read");
        },
      },
    );
  });

  app.get("/v1/workspaces/:workspaceId/interaction-events/stream", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
    const after = nonnegativeSafeIntegerQuery(context, "after", 0);
    return await sseWorkspaceInteractionRevisionStream(
      deps.db,
      grant.accountId,
      workspaceId,
      after,
      liveStreamSignal(context),
      {
        ...browserSseDeliveryOptions(context.req.query("transport")),
        observability: deps.observability,
        actorEpoch: getManagedAuthRequestActorEpoch(context.req.raw) ?? undefined,
        reauthorize: async () => {
          await requireFreshAccessGrant(context, deps, workspaceId, "sessions:read");
        },
      },
    );
  });

  app.get("/v1/workspaces/:workspaceId/network-routes", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
    try {
      return context.json(
        NetworkRouteListResponse.parse(
          await listNetworkRoutes(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            includeArchived: context.req.query("includeArchived") === "true",
          }),
        ),
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/network-routes", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:control");
    const request = await parseJsonBody(context, CreateNetworkRouteRequest);
    try {
      const response = await createNetworkRoute(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        ...request,
      });
      return context.json(
        NetworkRouteMutationResponse.parse(response),
        response.replayed ? 200 : 201,
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/network-routes/:networkRouteId", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
    try {
      return context.json(
        NetworkRoute.parse(
          await getNetworkRoute(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            routeId: uuidParam(context, "networkRouteId"),
          }),
        ),
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.patch("/v1/workspaces/:workspaceId/network-routes/:networkRouteId", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:control");
    const routeId = uuidParam(context, "networkRouteId");
    const request = await parseJsonBody(context, UpdateNetworkRouteRequest);
    try {
      return context.json(
        NetworkRouteMutationResponse.parse(
          await updateNetworkRoute(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            actorSubjectId: grant.subjectId,
            routeId,
            ...request,
          }),
        ),
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/site-auth-connections", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
    try {
      return context.json(
        SiteAuthConnectionListResponse.parse(
          await listSiteAuthConnections(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            includeArchived: context.req.query("includeArchived") === "true",
          }),
        ),
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/site-auth-connections", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:control");
    const request = await parseJsonBody(context, CreateSiteAuthConnectionRequest);
    try {
      const response = await createSiteAuthConnection(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        ...request,
      });
      return context.json(
        SiteAuthConnectionMutationResponse.parse(response),
        response.replayed ? 200 : 201,
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.get(
    "/v1/workspaces/:workspaceId/site-auth-connections/:siteAuthConnectionId",
    async (context) => {
      const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
      try {
        return context.json(
          SiteAuthConnection.parse(
            await getSiteAuthConnection(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              siteAuthConnectionId: uuidParam(context, "siteAuthConnectionId"),
            }),
          ),
        );
      } catch (error) {
        throw interactionResourceRouteError(error);
      }
    },
  );

  app.patch(
    "/v1/workspaces/:workspaceId/site-auth-connections/:siteAuthConnectionId",
    async (context) => {
      const { workspaceId, grant } = await preamble(context, deps, "sessions:control");
      const siteAuthConnectionId = uuidParam(context, "siteAuthConnectionId");
      const request = await parseJsonBody(context, UpdateSiteAuthConnectionRequest);
      try {
        return context.json(
          SiteAuthConnectionMutationResponse.parse(
            await updateSiteAuthConnection(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              actorSubjectId: grant.subjectId,
              siteAuthConnectionId,
              ...request,
            }),
          ),
        );
      } catch (error) {
        throw interactionResourceRouteError(error);
      }
    },
  );

  app.get("/v1/workspaces/:workspaceId/auth-runs", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
    const browserSessionId = optionalUuidQuery(context, "browserSessionId");
    const siteAuthConnectionId = optionalUuidQuery(context, "siteAuthConnectionId");
    try {
      return context.json(
        AuthRunListResponse.parse({
          runs: await readableInteractions(
            deps,
            grant,
            (
              await listAuthRuns(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                ...(browserSessionId ? { browserSessionId } : {}),
                ...(siteAuthConnectionId ? { siteAuthConnectionId } : {}),
                includeSettled: context.req.query("includeSettled") === "true",
              })
            ).runs,
            authRunResource,
          ),
        }),
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/auth-runs/:authRunId", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
    try {
      const authRunId = uuidParam(context, "authRunId");
      const run = AuthRun.parse(
        await getAuthRun(deps.db, { accountId: grant.accountId, workspaceId, authRunId }),
      );
      if ((await readableInteractions(deps, grant, [run], authRunResource)).length === 0)
        throw new InteractionResourceNotFoundError("Auth run not found");
      return context.json(run);
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/interaction-interventions", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
    const resourceKind = optionalResourceKind(context);
    const resourceId = optionalUuidQuery(context, "resourceId");
    try {
      return context.json(
        InteractionInterventionListResponse.parse({
          interventions: await readableInterventions(
            deps,
            grant,
            (
              await listInteractionInterventions(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                ...(resourceKind ? { resourceKind } : {}),
                ...(resourceId ? { resourceId } : {}),
                includeSettled: context.req.query("includeSettled") === "true",
              })
            ).interventions,
          ),
        }),
      );
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/interaction-interventions", async (context) => {
    const { workspaceId, grant } = await preamble(context, deps, "sessions:control");
    const request = await parseJsonBody(context, CreateInteractionInterventionRequest);
    try {
      const resourceSessionId = await resourceSourceSessionId(deps, grant, workspaceId, request);
      await authorizeSession(deps, grant, resourceSessionId, "session.control");
      const actor = interactionProvenance(grant);
      const actorSessionId = actor.sessionId ?? resourceSessionId;
      if (actorSessionId !== resourceSessionId) {
        await authorizeSession(deps, grant, actorSessionId, "session.control");
      }
      const response = await createInteractionIntervention(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        ...request,
        originatingSessionId: actorSessionId,
        originatingTurnId: actor.turnId,
        originatingAttemptId: actor.attemptId,
        originatingToolOperationId: actor.attemptId ? request.operationId : null,
      });
      const parsed = InteractionInterventionMutationResponse.parse(response);
      observeInterventionMutation(deps.observability, parsed);
      return context.json(parsed, response.replayed ? 200 : 201);
    } catch (error) {
      throw interactionResourceRouteError(error);
    }
  });

  app.get(
    "/v1/workspaces/:workspaceId/interaction-interventions/:interventionId",
    async (context) => {
      const { workspaceId, grant } = await preamble(context, deps, "sessions:read");
      try {
        const intervention = InteractionIntervention.parse(
          await getInteractionIntervention(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            interventionId: uuidParam(context, "interventionId"),
          }),
        );
        if ((await readableInterventions(deps, grant, [intervention])).length === 0)
          throw new InteractionResourceNotFoundError("Interaction intervention not found");
        return context.json(intervention);
      } catch (error) {
        throw interactionResourceRouteError(error);
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/interaction-interventions/:interventionId/resolve",
    async (context) => {
      const { workspaceId, grant } = await preamble(context, deps, "sessions:control");
      const interventionId = uuidParam(context, "interventionId");
      const request = await parseJsonBody(context, ResolveInteractionInterventionRequest);
      try {
        const approvalTarget = await getInteractionInterventionApprovalTarget(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          interventionId,
        });
        if (approvalTarget) {
          await authorizeSession(deps, grant, approvalTarget.sessionId, "session.approval.write");
        }
        if (!approvalTarget) {
          const intervention = await getInteractionIntervention(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            interventionId,
          });
          const resource = interventionResource(intervention);
          const sourceOf = await interactionSourceSessions(
            deps.db,
            { accountId: grant.accountId, workspaceId },
            [resource],
          );
          const sourceSessionId = sourceOf(resource);
          if (!sourceSessionId)
            throw new InteractionResourceNotFoundError("Interaction intervention not found");
          for (const sessionId of new Set([sourceSessionId, intervention.originatingSessionId]))
            await authorizeSession(deps, grant, sessionId, "session.control");
          const response = InteractionInterventionMutationResponse.parse(
            await resolveInteractionIntervention(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              actorSubjectId: grant.subjectId,
              interventionId,
              ...request,
            }),
          );
          observeInterventionMutation(deps.observability, response);
          return context.json(response);
        }
        const decision = request.outcome === "completed" ? "approve" : "reject";
        const accepted = await acceptSessionApprovalDecision(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId: approvalTarget.sessionId,
          subjectId: grant.subjectId,
          limitedCredential: await callerHasLimitedCredential(deps.db, grant),
          payload: {
            approvalId: approvalTarget.toolCallId,
            decision,
            ...(decision === "reject"
              ? { message: "Human interaction was dismissed or expired." }
              : {}),
          },
          clientEventId: request.operationId,
          interactionIntervention: {
            interventionId,
            operationId: request.operationId,
            expectedVersion: request.expectedVersion,
            outcome: request.outcome,
          },
        });
        if (accepted.action === "conflict") {
          throw new InteractionResourceConflictError(
            "Another response already advanced this waiting agent turn",
          );
        }
        await publishDurableSessionEvents(
          deps.bus,
          workspaceId,
          approvalTarget.sessionId,
          accepted.events,
        );
        await deps.workflowClient.signalApprovalDecision({
          accountId: grant.accountId,
          workspaceId,
          sessionId: approvalTarget.sessionId,
          eventId: accepted.event.id,
          workflowId: workflowIdForSession(approvalTarget.sessionId),
          workflowWakeRevision: accepted.workflowWakeRevision,
        });
        const response = InteractionInterventionMutationResponse.parse({
          intervention: await getInteractionIntervention(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            interventionId,
          }),
          operationId: request.operationId,
          replayed: accepted.events.length === 0,
        });
        observeInterventionMutation(deps.observability, response);
        return context.json(response);
      } catch (error) {
        throw interactionResourceRouteError(error);
      }
    },
  );
}

async function preamble(
  context: Context,
  deps: ApiRouteDeps,
  permission: "sessions:read" | "sessions:control",
): Promise<{ workspaceId: string; grant: AccessGrant }> {
  const workspaceId = context.req.param("workspaceId") ?? "";
  return {
    workspaceId,
    grant: await requireAccessGrant(context, deps, workspaceId, permission),
  };
}

async function resourceSourceSessionId(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  request: { resourceKind: "browser_session" | "computer_session"; resourceId: string },
): Promise<string> {
  if (request.resourceKind === "browser_session") {
    return (
      await getBrowserSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        browserSessionId: request.resourceId,
      })
    ).sourceSessionId;
  }
  return (
    await getComputerSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      computerSessionId: request.resourceId,
    })
  ).sourceSessionId;
}

const authRunResource = (run: { browserSessionId: string }): InteractionResourceRef => ({
  resourceKind: "browser_session",
  resourceId: run.browserSessionId,
});

const interventionResource = (intervention: InteractionResourceRef): InteractionResourceRef => ({
  resourceKind: intervention.resourceKind,
  resourceId: intervention.resourceId,
});

/** The items whose browser or computer session was created by a chat this caller may read. */
async function readableInteractions<T>(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  items: readonly T[],
  resourceOf: (item: T) => InteractionResourceRef,
): Promise<T[]> {
  const sourceOf = await interactionSourceSessions(
    deps.db,
    { accountId: grant.accountId, workspaceId: grant.workspaceId },
    items.map(resourceOf),
  );
  return await itemsOfReadableChats(deps, grant, items, (item) => sourceOf(resourceOf(item)));
}

/**
 * The help requests this caller may read. A chat can ask for help in a browser
 * another chat created, so both chats must be readable.
 */
async function readableInterventions<
  T extends InteractionResourceRef & { originatingSessionId: string },
>(deps: ApiRouteDeps, grant: AccessGrant, interventions: readonly T[]): Promise<T[]> {
  return await itemsOfReadableChats(
    deps,
    grant,
    await readableInteractions(deps, grant, interventions, interventionResource),
    (intervention) => intervention.originatingSessionId,
  );
}

async function itemsOfReadableChats<T>(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  items: readonly T[],
  chatOf: (item: T) => string | null | undefined,
): Promise<T[]> {
  try {
    const readable = await filterInteractionSessionsForGrant(
      deps,
      grant,
      items.map((item) => {
        const sessionId = chatOf(item);
        return { item, associations: sessionId ? [{ sessionId, relationship: "created" }] : [] };
      }),
    );
    return readable.map(({ item }) => item);
  } catch (error) {
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, {
        message: "session authorization is unavailable",
        cause: error,
      });
    }
    throw error;
  }
}

async function authorizeSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: SessionAuthorizationOperation,
): Promise<void> {
  try {
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation,
      surface: "http",
    });
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, { message: "session not found", cause: error });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, {
        message: "session authorization is unavailable",
        cause: error,
      });
    }
    throw error;
  }
}

function interactionProvenance(grant: AccessGrant): {
  sessionId: string | null;
  turnId: string | null;
  attemptId: string | null;
} {
  if (grant.principalKind !== "agent_attempt") {
    return { sessionId: null, turnId: null, attemptId: null };
  }
  const sessionId = uuidValue(grant.metadata?.["sessionId"]);
  const turnId = uuidValue(grant.metadata?.["turnId"]);
  const attemptId = uuidValue(grant.metadata?.["attemptId"]);
  if (!sessionId || !turnId || !attemptId) {
    throw new HTTPException(403, { message: "agent attempt provenance is invalid" });
  }
  return {
    sessionId,
    turnId,
    attemptId,
  };
}

async function parseJsonBody<Schema extends z.ZodType>(
  context: Context,
  schema: Schema,
): Promise<z.output<Schema>> {
  return parseRequestBody(schema, await context.req.json().catch(() => undefined), {
    status: 400,
    message: "invalid request body",
  });
}

function optionalResourceKind(context: Context): "browser_session" | "computer_session" | null {
  const value = context.req.query("resourceKind");
  if (value === undefined) return null;
  if (value !== "browser_session" && value !== "computer_session") {
    throw new HTTPException(400, { message: "resourceKind is invalid" });
  }
  return value;
}

function nonnegativeSafeIntegerQuery(context: Context, name: string, fallback: number): number {
  const raw = context.req.query(name);
  if (raw === undefined || raw === "") return fallback;
  if (!/^(0|[1-9][0-9]*)$/u.test(raw)) {
    throw new HTTPException(400, { message: `${name} must be a non-negative integer` });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new HTTPException(400, { message: `${name} exceeds the supported integer range` });
  }
  return value;
}

function optionalUuidQuery(context: Context, name: string): string | null {
  const value = context.req.query(name);
  if (value === undefined) return null;
  const parsed = uuidValue(value);
  if (!parsed) throw new HTTPException(400, { message: `${name} must be a UUID` });
  return parsed;
}

function uuidParam(context: Context, name: string): string {
  const value = uuidValue(context.req.param(name));
  if (!value) throw new HTTPException(400, { message: `${name} must be a UUID` });
  return value;
}

function uuidValue(value: unknown): string | null {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
    ? value
    : null;
}

export function interactionResourceRouteError(error: unknown): HTTPException {
  if (error instanceof HTTPException) return error;
  if (
    error instanceof InteractionResourceNotFoundError ||
    error instanceof BrowserSessionNotFoundError ||
    error instanceof ComputerSessionNotFoundError
  ) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  const forbidden = approvalForbiddenHttpError(error);
  if (forbidden) return forbidden;
  if (
    error instanceof InteractionResourceConflictError ||
    error instanceof InteractionResourceStateError
  ) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  return new HTTPException(500, {
    message: "Interaction resource request failed",
    cause: error,
  });
}
