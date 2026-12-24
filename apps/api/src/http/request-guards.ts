import {
  API_MAX_REQUEST_BODY_BYTES,
  ErrorEnvelope,
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
} from "@opengeni/contracts";
import {
  type AppDependencies,
  ManagedAuthActorLeaseOutcomeUnknownError,
  releaseManagedAuthRequestActorLease,
  resolveAccountAdminAuthorizationStamp,
  stampPersonalApiKeyRequest,
  validateManagedAuthRequestActorLease,
} from "@opengeni/core";
import { ManagedAuthActorChangeError } from "@opengeni/core/managed-auth-session-sets";
import { withSubscriptionAccountAdministrators } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ANALYTICS_CONSENT_PATH } from "../routes/analytics-consent";
import { CLIENT_ERRORS_PATH } from "../routes/client-errors";
import { isPersonalGitHubGitBrokerRequest } from "../routes/personal-github-git-broker";
import { isSessionHistoryImportRequest } from "../routes/session-history-imports";
import { ApiHttpError } from "./api-error";
import { tagRequestJsonParseErrors } from "./request-body";
import { unmatchedRoute } from "./unmatched-route";

/** Effective Hono bodyLimit — API JSON ceiling or voice multipart + multipart overhead. */
export function apiRequestBodyLimitBytes(settings: {
  voiceInputMaxSizeBytes: number;
  voiceInputResumableMaxChunkSizeBytes?: number;
}): number {
  return Math.max(
    API_MAX_REQUEST_BODY_BYTES,
    settings.voiceInputMaxSizeBytes + 64 * 1024,
    (settings.voiceInputResumableMaxChunkSizeBytes ?? 0) + 64 * 1024,
  );
}

export function installApiRequestGuards(
  deps: AppDependencies,
  app: Hono,
  observability: Observability,
  correlationIds: WeakMap<Context, string>,
): void {
  // Malformed JSON in a client request body is a 400 wherever a route reads it.
  app.use("/v1/*", async (c, next) => {
    tagRequestJsonParseErrors(c);
    await next();
  });

  // A request no registered handler answers is a 404 (or a 405 when the path
  // exists for other methods) before any authentication, authorization, or
  // contract middleware can turn it into a misleading 401/409/503. This runs
  // after the deployment perimeter so an unauthenticated caller of a
  // key-protected deployment learns nothing new.
  app.use("/v1/*", async (c, next) => {
    const unmatched = unmatchedRoute(app, c);
    if (!unmatched) {
      await next();
      return;
    }
    const requestId = correlationIds.get(c) ?? crypto.randomUUID();
    c.header(OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION);
    if (unmatched.status === 405) c.header("allow", unmatched.allow.join(", "));
    return c.json(
      ErrorEnvelope.parse({
        error: {
          status: unmatched.status,
          code: "not_found",
          message:
            unmatched.status === 405
              ? `Method ${c.req.method} is not supported for this resource. Allowed: ${unmatched.allow.join(", ")}.`
              : "Resource not found.",
          retryable: false,
          requestId,
        },
      }),
      unmatched.status,
    );
  });

  // A personal API key acts as its owner. Verify it and stamp this exact raw
  // Request before any route resolves access; the body limit above may have
  // rebuilt the Request, so this runs after it.
  app.use("/v1/*", async (c, next) => {
    await stampPersonalApiKeyRequest(c.req.raw, deps);
    await next();
  });

  // Subscription administration accepts the account administrators this
  // request authenticated as (configured key, account-scoped key, signed
  // delegation, organization admin). The database records the proof per
  // transaction; nothing is resolved unless a subscription writer asks.
  app.use("/v1/*", async (c, next) => {
    await withSubscriptionAccountAdministrators(
      (input) => resolveAccountAdminAuthorizationStamp(c, deps, input),
      next,
    );
  });

  app.use("/v1/*", async (c, next) => {
    c.header(OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION);
    if (
      deps.settings.environment !== "test" &&
      apiContractAdmission({
        method: c.req.method,
        pathname: new URL(c.req.url).pathname,
        authorization: c.req.header("authorization"),
        claimedRevision: c.req.header(OPENGENI_API_CONTRACT_HEADER),
      }) === "reject"
    ) {
      return c.json(
        {
          code: "API_CONTRACT_CHANGED",
          message: "The service was updated. Reload this client before changing state.",
          apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
        },
        409,
      );
    }
    await next();
  });

  app.use("/v1/*", async (c, next) => {
    try {
      await next();
      try {
        await validateManagedAuthRequestActorLease(c.req.raw);
      } catch (error) {
        if (error instanceof ManagedAuthActorChangeError) {
          c.header("x-opengeni-actor-state", "changed");
          throw new HTTPException(409, { message: error.code, cause: error });
        }
        if (error instanceof ManagedAuthActorLeaseOutcomeUnknownError) {
          throw new ApiHttpError(503, {
            code: "upstream_unavailable",
            message: error.code,
            retryable: true,
            outcomeUnknown: true,
            details: { managedAuthCode: error.code },
          });
        }
        throw error;
      }
    } finally {
      await releaseManagedAuthRequestActorLease(c.req.raw).catch((error) => {
        observability.error("Managed actor mutation lease release failed", {
          error,
          errorClass: error instanceof Error ? error.name : "UnknownError",
        });
      });
    }
  });
}

const publicWorkspaceBrowserRoutePatterns = [
  /^\/v1\/workspaces\/[^/]+\/github\/connect$/,
  /^\/v1\/workspaces\/[^/]+\/github\/installations\/[^/]+\/configure$/,
  /^\/v1\/workspaces\/[^/]+\/github\/installations\/select$/,
] as const;

/**
 * Whether a workspace route applies its own gate instead of the ordinary
 * actor middleware. `routingPath` is the decoded path Hono routes by
 * (`c.req.path`); it defaults to `pathname`.
 */
export function workspaceActorContextExempt(
  method: string,
  pathname: string,
  routingPath: string = pathname,
): boolean {
  // Import adapters apply their own exact create/control gates and request-local RLS in core.
  if (isSessionHistoryImportRequest(method, pathname)) return true;
  // Organization budget authority is independent of ordinary workspace
  // membership; these routes apply their own exact account/workspace gate.
  if (
    (["GET", "PUT", "DELETE"].includes(method) &&
      /^\/v1\/workspaces\/[^/]+\/allowance$/.test(pathname)) ||
    (method === "GET" && /^\/v1\/workspaces\/[^/]+\/allowance\/state$/.test(pathname)) ||
    (method === "POST" && /^\/v1\/workspaces\/[^/]+\/allowance\/grants$/.test(pathname))
  )
    return true;
  if (/^\/v1\/workspaces\/[^/]+\/mcp(?:\/(?:docs|files))?$/.test(pathname)) return true;
  // Linking a Slack account from a Slack link is for people who may have no
  // access to the workspace yet: an organization member links without it, and
  // anyone else asks for it. These routes require a managed sign-in and the
  // signed link (or the request it prepared for that person) and scope their
  // own reads and writes to the workspace. Matched on the path the request
  // is routed by, so the exemption and the handler always agree.
  if (isSlackUserLinkIntentRequest(method, routingPath)) return true;
  if (
    method === "GET" &&
    publicWorkspaceBrowserRoutePatterns.some((route) => route.test(pathname))
  ) {
    return true;
  }
  return method === "POST" && /^\/v1\/workspaces\/[^/]+\/github\/installations$/.test(pathname);
}

const SLACK_USER_LINK_INTENTS = String.raw`^/v1/workspaces/[^/]+/integrations/slack/user-link-intents`;

const slackUserLinkIntentRoutes = {
  POST: [
    new RegExp(`${SLACK_USER_LINK_INTENTS}$`),
    new RegExp(`${SLACK_USER_LINK_INTENTS}/[^/]+/(?:link|request-access|cancel)$`),
  ],
  GET: [new RegExp(`${SLACK_USER_LINK_INTENTS}/[^/]+$`)],
} as const;

function isSlackUserLinkIntentRequest(method: string, pathname: string): boolean {
  const routes = slackUserLinkIntentRoutes[method as keyof typeof slackUserLinkIntentRoutes];
  return routes?.some((route) => route.test(pathname)) ?? false;
}

/**
 * API contract revisions no longer admitted from ANY caller, including bearer
 * integrations that would otherwise be accepted across revisions. Add a
 * revision here only for a truly breaking wire change (which also requires a
 * major release-train change); ordinary revision bumps stay additive.
 */
export const REFUSED_API_CONTRACT_REVISIONS: ReadonlySet<string> = new Set<string>([]);

const BEARER_AUTHORIZATION = /^bearer\s+\S/i;

/**
 * The rollout fence for state-changing product calls.
 *
 * The exact-revision check exists to stop a stale first-party browser tab
 * (cookie session, or unauthenticated local mode) from writing with an old
 * request shape after a deployment; it answers 409 so the page reloads onto
 * the matching bundle. That tab never sends `Authorization`, so this is not a
 * header a stale bundle can choose to bypass it with.
 *
 * Bearer-authenticated callers (organization/workspace API keys, delegated
 * tokens, the deployment key sent as a bearer) are integrations pinned to an
 * SDK version: reloading cannot upgrade them, and the API is additive within a
 * major release train. They are admitted with an older revision or with no
 * revision claim at all. Only a revision listed in
 * `REFUSED_API_CONTRACT_REVISIONS` is refused for them.
 *
 * This is a compatibility fence, not an authorization boundary: every route
 * still authenticates and authorizes the request independently.
 */
export function apiContractAdmission(
  input: {
    method: string;
    pathname: string;
    authorization: string | undefined;
    claimedRevision: string | undefined;
  },
  refusedRevisions: ReadonlySet<string> = REFUSED_API_CONTRACT_REVISIONS,
): "admit" | "reject" {
  if (!isApiContractProtectedMutation(input.method, input.pathname)) return "admit";
  if (input.claimedRevision === OPENGENI_API_CONTRACT_REVISION) return "admit";
  if (input.claimedRevision !== undefined && refusedRevisions.has(input.claimedRevision)) {
    return "reject";
  }
  return input.authorization !== undefined && BEARER_AUTHORIZATION.test(input.authorization)
    ? "admit"
    : "reject";
}

/**
 * State-changing Opengeni HTTP calls must never cross an incompatible rollout
 * boundary. Standard third-party protocols and externally initiated callbacks
 * are intentionally outside this product API contract.
 */
export function isApiContractProtectedMutation(method: string, pathname: string): boolean {
  if (!new Set(["POST", "PUT", "PATCH", "DELETE"]).has(method.toUpperCase())) {
    return false;
  }
  if (!pathname.startsWith("/v1/")) {
    return false;
  }
  if (
    pathname === "/v1/auth/organization-onboarding" ||
    pathname === "/v1/auth/organization-onboarding/use-case" ||
    pathname === "/v1/auth/organization-setup"
  ) {
    return true;
  }
  if (
    pathname.startsWith("/v1/auth/") ||
    pathname.startsWith("/v1/webhooks/") ||
    pathname.startsWith("/v1/integrations/oauth/") ||
    isPersonalGitHubGitBrokerRequest(method, pathname) ||
    pathname === "/v1/integrations/teams/messages" ||
    pathname === "/v1/integrations/slack/events" ||
    pathname === "/v1/integrations/slack/commands" ||
    pathname === "/v1/integrations/slack/interactions" ||
    // Nango calls this itself and signs it with the webhook signing key.
    pathname === "/v1/integrations/nango/webhook" ||
    pathname.startsWith("/v1/github/") ||
    // A stale tab must still report the error that follows a rollout.
    pathname === CLIENT_ERRORS_PATH ||
    pathname === ANALYTICS_CONSENT_PATH ||
    pathname === "/v1/enrollments/device/start" ||
    pathname === "/v1/enrollments/device/poll" ||
    pathname === "/v1/enrollments/token/exchange" ||
    // The runner authenticates these with its install-key proof, not a
    // browser cookie or the product-client revision header.
    pathname === "/v1/enrollments/renew" ||
    pathname === "/v1/enrollments/remove" ||
    // The Site gateway's signed protocol carries its own signature version (v1).
    pathname.startsWith("/v1/site-runtime/")
  ) {
    return false;
  }
  const segments = pathname.split("/");
  return !segments.includes("mcp") && !segments.includes("codemode");
}
