import {
  InsightsCallsResponse,
  InsightsUsageResponse,
  InsightsSiteUsageQuery,
  InsightsSiteUsageResponse,
  OrganizationInsightsCallsQuery,
  OrganizationInsightsUsageQuery,
  WorkspaceInsightsCallsQuery,
  WorkspaceInsightsUsageQuery,
} from "@opengeni/contracts/insights-usage";
import type { AccessContext } from "@opengeni/contracts";
import {
  accountScopedApiKeyWorkspaceAuthority,
  getInsightsUsage,
  getInsightsSiteUsage,
  hasPermission,
  listInsightsCalls,
  requireAccessContext,
  requireWorkspaceSettingsGrant,
  siteViewerForGrant,
  type ApiRouteDeps,
  type InsightsQueryScope,
} from "@opengeni/core";
import {
  currentSessionRlsActorIdentityKey,
  InvalidInsightsCallsCursorError,
  readInsightsResponseCacheFence,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { createHash } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { withBillingUsageActor } from "./billing";
import { requireSelectedAccount } from "./billing-stripe";
import { createInFlightCoalescer } from "./insights";
import { parseRequestQuery, requestValidationError } from "../http/request-body";
import {
  createInsightsCredentialPartition,
  createInsightsResponseCache,
  insightsWithFriendlyTimeout,
} from "./insights-response-cache";

/** Keep repeated filters, but reject repeated scalar options in the strict schema. */
export function insightsQueryParameters(
  query: Record<string, string[]>,
): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(query).map(([key, values]) => [key, values.length === 1 ? values[0]! : values]),
  );
}

/** Explicit server capabilities: an additive contract must not silently widen a raw query. */
export function insightsRawQuerySupported(
  query: Record<string, unknown>,
  organization: boolean,
  calls: boolean,
): boolean {
  const keys = new Set([
    "range",
    "from",
    "to",
    "provider",
    "model",
    "payer",
    "projectId",
    "person",
    "rootSessionId",
    "scheduleId",
    "limit",
    ...(organization ? (calls ? ["workspaceId"] : ["workspaceId", "automationCursor"]) : []),
    ...(calls ? ["cursor"] : ["groupBy", "seriesGroups", "agentId"]),
  ]);
  if (Object.keys(query).some((key) => !keys.has(key))) return false;
  if (
    query.range !== undefined &&
    !new Set(["today", "week", "month", "30d", "90d", "ytd", "custom", "1h", "3h", "24h"]).has(
      String(query.range),
    )
  )
    return false;
  return (
    query.groupBy === undefined ||
    new Set([
      "model",
      "provider",
      "payer",
      "project",
      "rootSession",
      "person",
      "schedule",
      "agent",
      ...(organization ? ["workspace"] : []),
    ]).has(String(query.groupBy))
  );
}

function organizationCacheAuthority(context: AccessContext, accountId: string) {
  const key = accountScopedApiKeyWorkspaceAuthority(context);
  return [
    context.subjectId,
    context.accountGrants
      .filter((g) => g.accountId === accountId)
      .map((g) => [g.subjectId, g.role, [...g.permissions].sort()]),
    context.workspaceGrants
      .filter((g) => g.accountId === accountId)
      .map((g) => [g.workspaceId, g.subjectId, g.permissionMode, [...g.permissions].sort()])
      .sort(),
    key
      ? [key.accountId, key.permissionMode, [...key.permissions].sort(), key.workspaceScope]
      : null,
  ];
}

function rawUsageResponse(response: Awaited<ReturnType<typeof getInsightsUsage>>) {
  const parsed = InsightsUsageResponse.parse(response);
  // Preserve an older reader's missing capability marker when validation
  // supplies an additive default.
  if (!Object.hasOwn(response.facets, "sources")) Reflect.deleteProperty(parsed.facets, "sources");
  return parsed;
}

/** The actor and its canonical detail authority are part of every sharing key. */
export function insightsUsageCoalesceKey(
  scope: InsightsQueryScope,
  query: unknown,
  actor: string | null,
): string {
  return JSON.stringify([
    scope.accountId,
    scope.workspaceId,
    [...(scope.detailsWorkspaceIds ?? [])].sort(),
    scope.detailsSharedWorkspaces === true,
    [...(scope.automationWorkspaceIds ?? [])].sort(),
    scope.automationSharedWorkspaces === true,
    query,
    actor,
  ]);
}

/** Reuse canonical read grants, never infer session access from billing authority. */
export function organizationInsightsScope(
  context: AccessContext,
  accountId: string,
): InsightsQueryScope {
  const authority = accountScopedApiKeyWorkspaceAuthority(context);
  if (authority?.accountId === accountId) {
    const readable = hasPermission(
      authority.permissions,
      "sessions:read",
      authority.permissionMode,
    );
    const automationReadable = hasPermission(
      authority.permissions,
      "scheduled_tasks:run",
      authority.permissionMode,
    );
    return {
      accountId,
      workspaceId: null,
      detailsWorkspaceIds:
        readable && authority.workspaceScope.kind === "selected"
          ? [...authority.workspaceScope.workspaceIds].sort()
          : [],
      detailsSharedWorkspaces: readable && authority.workspaceScope.kind === "all",
      ...(automationReadable
        ? authority.workspaceScope.kind === "selected"
          ? { automationWorkspaceIds: [...authority.workspaceScope.workspaceIds].sort() }
          : { automationSharedWorkspaces: true }
        : {}),
    };
  }
  const memberGrants = context.workspaceGrants.filter(
    (grant) => grant.accountId === accountId && grant.subjectId === context.subjectId,
  );
  const automationWorkspaceIds = [
    ...new Set(
      memberGrants
        .filter((grant) =>
          hasPermission(grant.permissions, "scheduled_tasks:run", grant.permissionMode),
        )
        .map((grant) => grant.workspaceId),
    ),
  ].sort();
  return {
    accountId,
    workspaceId: null,
    detailsWorkspaceIds: [
      ...new Set(
        memberGrants
          .filter((grant) =>
            hasPermission(grant.permissions, "sessions:read", grant.permissionMode),
          )
          .map((grant) => grant.workspaceId),
      ),
    ].sort(),
    detailsSharedWorkspaces: false,
    ...(automationWorkspaceIds.length ? { automationWorkspaceIds } : {}),
  };
}

async function callsWithValidation(
  read: () => Promise<Awaited<ReturnType<typeof listInsightsCalls>>>,
) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof InvalidInsightsCallsCursorError)
      throw new HTTPException(400, { message: "invalid Insights calls cursor" });
    throw error;
  }
}

export function registerInsightsUsageRoutes(app: Hono, deps: ApiRouteDeps): void {
  const usage = createInFlightCoalescer<InsightsUsageResponse>();
  const calls = createInFlightCoalescer<InsightsCallsResponse>();
  const cache = createInsightsResponseCache();
  const credentialPartition = createInsightsCredentialPartition();
  async function cached<T>(
    c: Context,
    kind: "usage" | "calls",
    scope: InsightsQueryScope,
    query: object,
    authority: unknown,
    coalescer: { run(key: string, work: () => Promise<T>): Promise<T> },
    read: () => Promise<T>,
  ): Promise<T> {
    // This runs only after this request's normal authentication and scope checks.
    const normalized = Object.fromEntries(
      Object.entries(query)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, Array.isArray(value) ? [...new Set(value)].sort() : value]),
    );
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          kind,
          authority,
          insightsUsageCoalesceKey(scope, normalized, currentSessionRlsActorIdentityKey()),
          credentialPartition(c.req.header("authorization"), c.req.header("cookie")),
          new Date().toISOString().slice(0, 10),
        ]),
      )
      .digest("hex");
    const fence = await readInsightsResponseCacheFence(deps.db, scope);
    if (fence !== null) {
      const hit = cache.get<T>(key, fence);
      if (hit !== null) return hit;
    }
    return await coalescer.run(`${key}:${fence ?? "uncached"}`, async () => {
      const response = await insightsWithFriendlyTimeout(read);
      // Store validated successes only, and only if metadata remained stable.
      if (fence !== null && fence === (await readInsightsResponseCacheFence(deps.db, scope)))
        cache.put(key, fence, response);
      return response;
    });
  }

  app.get("/v1/workspaces/:workspaceId/insights/sites", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const query = parseRequestQuery(
      InsightsSiteUsageQuery,
      insightsQueryParameters(c.req.queries()),
      {
        status: 400,
        message: "invalid app Insights query",
      },
    );
    const viewer = await siteViewerForGrant(deps.db, grant);
    const response = await insightsWithFriendlyTimeout(() =>
      getInsightsSiteUsage(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        query,
        viewerSubjectId: viewer.privateSubject,
      }),
    );
    c.header("cache-control", "private, no-store");
    return c.json(InsightsSiteUsageResponse.parse(response));
  });

  app.get("/v1/workspaces/:workspaceId/insights/usage", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const query = insightsQueryParameters(c.req.queries());
    if (!insightsRawQuerySupported(query, false, false))
      throw new HTTPException(400, { message: "unsupported interim Insights query" });
    const parsed = WorkspaceInsightsUsageQuery.safeParse(query);
    if (!parsed.success)
      throw requestValidationError(parsed.error, "query", {
        status: 400,
        message: "invalid Insights usage query",
      });
    const scope = {
      accountId: grant.accountId,
      workspaceId,
      detailsWorkspaceIds: hasPermission(grant.permissions, "sessions:read", grant.permissionMode)
        ? [workspaceId]
        : [],
    };
    // The API's workspace middleware already binds/revalidates this grant's RLS actor.
    const response = await cached(
      c,
      "usage",
      scope,
      parsed.data,
      [grant.subjectId, grant.permissionMode, [...grant.permissions].sort()],
      usage,
      async () =>
        rawUsageResponse(await getInsightsUsage(deps.db, { ...scope, query: parsed.data })),
    );
    c.header("cache-control", "private, no-store");
    c.header("x-opengeni-insights-max-staleness-seconds", "60");
    return c.json(response);
  });

  app.get("/v1/workspaces/:workspaceId/insights/calls", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const query = insightsQueryParameters(c.req.queries());
    if (!insightsRawQuerySupported(query, false, true))
      throw new HTTPException(400, { message: "unsupported interim Insights query" });
    const parsed = WorkspaceInsightsCallsQuery.safeParse(query);
    if (!parsed.success)
      throw requestValidationError(parsed.error, "query", {
        status: 400,
        message: "invalid Insights calls query",
      });
    const scope = {
      accountId: grant.accountId,
      workspaceId,
      detailsWorkspaceIds: hasPermission(grant.permissions, "sessions:read", grant.permissionMode)
        ? [workspaceId]
        : [],
    };
    const response = await cached(
      c,
      "calls",
      scope,
      parsed.data,
      [grant.subjectId, grant.permissionMode, [...grant.permissions].sort()],
      calls,
      async () =>
        InsightsCallsResponse.parse(
          await callsWithValidation(() =>
            listInsightsCalls(deps.db, { ...scope, query: parsed.data }),
          ),
        ),
    );
    c.header("cache-control", "private, no-store");
    c.header("x-opengeni-insights-max-staleness-seconds", "60");
    return c.json(response);
  });

  app.get("/v1/organizations/:accountId/insights/usage", async (c) => {
    const context = await requireAccessContext(c, deps);
    const accountId = requireSelectedAccount(context, c.req.param("accountId"), "billing:read");
    const query = insightsQueryParameters(c.req.queries());
    if (!insightsRawQuerySupported(query, true, false))
      throw new HTTPException(400, { message: "unsupported interim Insights query" });
    const parsed = OrganizationInsightsUsageQuery.safeParse(query);
    if (!parsed.success)
      throw requestValidationError(parsed.error, "query", {
        status: 400,
        message: "invalid Insights usage query",
      });
    const scope = organizationInsightsScope(context, accountId);
    const response = await withBillingUsageActor(deps, context, accountId, () =>
      cached(
        c,
        "usage",
        scope,
        parsed.data,
        organizationCacheAuthority(context, accountId),
        usage,
        async () =>
          rawUsageResponse(await getInsightsUsage(deps.db, { ...scope, query: parsed.data })),
      ),
    );
    c.header("cache-control", "private, no-store");
    c.header("x-opengeni-insights-max-staleness-seconds", "60");
    return c.json(response);
  });

  app.get("/v1/organizations/:accountId/insights/calls", async (c) => {
    const context = await requireAccessContext(c, deps);
    const accountId = requireSelectedAccount(context, c.req.param("accountId"), "billing:read");
    const query = insightsQueryParameters(c.req.queries());
    if (!insightsRawQuerySupported(query, true, true))
      throw new HTTPException(400, { message: "unsupported interim Insights query" });
    const parsed = OrganizationInsightsCallsQuery.safeParse(query);
    if (!parsed.success)
      throw requestValidationError(parsed.error, "query", {
        status: 400,
        message: "invalid Insights calls query",
      });
    const scope = organizationInsightsScope(context, accountId);
    // Call readers intersect these canonical grants with current actor visibility.
    const response = await withBillingUsageActor(deps, context, accountId, () =>
      cached(
        c,
        "calls",
        scope,
        parsed.data,
        organizationCacheAuthority(context, accountId),
        calls,
        async () =>
          InsightsCallsResponse.parse(
            await callsWithValidation(() =>
              listInsightsCalls(deps.db, { ...scope, query: parsed.data }),
            ),
          ),
      ),
    );
    c.header("cache-control", "private, no-store");
    c.header("x-opengeni-insights-max-staleness-seconds", "60");
    return c.json(response);
  });
}
