import {
  SessionAuthorizationUnavailableError,
  requireAccessGrant,
  requireSessionAuthorization,
  withResolvedSessionAuthorization,
  withSessionAuthorizationReadReuse,
} from "@opengeni/core";
import type { Hono, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { ApiHttpError } from "../../http/api-error";
import { stripCreditUsageForRelayedBrowsers } from "../../http/credit-usage-audience";
import { registeredMethods } from "../../http/unmatched-route";
import {
  sessionAuthorizationHttpError,
  sessionAuthorizationOperationForHttp,
} from "./http-responses";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

/** Session resources that clients probe with HEAD, which none of them supports. */
const HEAD_REFUSED_SUFFIXES: ReadonlySet<string> = new Set([
  "",
  "/events",
  "/goal",
  "/composer-draft",
  "/queue",
]);

export function registerSessionAccessMiddleware(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { requestSessionAuthorization } = helpers;
  // Every deployment has one fail-closed authorization seam for every HTTP
  // session surface. The core boundary always enforces durable Opengeni-owned
  // private-session rules; an embedding host port can add narrower policy.
  // Register it before the routes so a newly added path cannot accidentally
  // inherit workspace access without an explicit operation classification. The
  // long-lived event stream performs its own initial check and bounded
  // reauthorization below.
  const resolveSessionHttp: MiddlewareHandler = async (c, next) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const sessionId = c.req.param("sessionId") ?? "";
    // Reject malformed route identifiers before the authorization resolver
    // reaches UUID-typed persistence queries. Besides avoiding a needless DB
    // round trip, this preserves the session surface's non-enumerating 404
    // contract instead of leaking a driver-level 500.
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const pathname = new URL(c.req.url).pathname;
    const operation = sessionAuthorizationOperationForHttp(c.req.method, pathname, sessionId);
    if (operation === "session.stream.read") {
      await next();
      return;
    }
    if (!operation) {
      // Hono routes HEAD to the GET handler, so the unmatched-route guard lets
      // it through. The sign-in and workspace gates have already run. Decided
      // from the path alone, before any session lookup, so the answer says
      // nothing about whether the session exists.
      const marker = `/sessions/${sessionId}`;
      const suffix = pathname.slice(pathname.indexOf(marker) + marker.length);
      if (c.req.method === "HEAD" && HEAD_REFUSED_SUFFIXES.has(suffix)) {
        // A host can mount this API under a prefix; the router has no prefix.
        const routed = pathname.slice(pathname.indexOf("/v1/workspaces/"));
        const allow = registeredMethods(app, routed).join(", ");
        c.header("allow", allow);
        throw new HTTPException(405, {
          message: `Method HEAD is not supported for this resource. Allowed: ${allow}.`,
        });
      }
      throw sessionAuthorizationHttpError(new SessionAuthorizationUnavailableError());
    }
    if (operation === "session.visibility.write" || operation === "session.fork.create") {
      // These product mutations perform their target-free managed-cookie,
      // permission, and activation gates inside core before resolving the
      // target exactly once. Visibility changes remain owner-only; a shared
      // source may be forked by any currently authorized workspace member.
      // Running the generic middleware here would both create a pre-gate
      // existence oracle and double-call the host.
      await next();
      return;
    }
    const grant = await requireAccessGrant(
      c,
      deps,
      workspaceId,
      operation === "session.model.write" ? "sessions:control" : undefined,
    );
    if (operation === "session.model.write" && grant.principalKind === "agent_attempt") {
      throw new ApiHttpError(403, {
        code: "forbidden",
        message: "This route does not accept agent attempt credentials.",
        retryable: false,
      });
    }
    try {
      const authorization = await requireSessionAuthorization(deps, grant, {
        sessionId,
        operation,
        surface: "http",
      });
      if (authorization) requestSessionAuthorization.set(c.req.raw, authorization);
      if (authorization) {
        await withResolvedSessionAuthorization(authorization, next);
        return;
      }
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    await next();
  };

  const authorizeSessionHttp: MiddlewareHandler = async (c, next) => {
    // Reuse only facts for a bounded HTTP read; the host still decides each
    // operation. Streams reauthorize over time and writers must read live facts.
    if (c.req.method === "GET" && !c.req.path.endsWith("/events/stream")) {
      return await withSessionAuthorizationReadReuse(() => resolveSessionHttp(c, next));
    }
    return await resolveSessionHttp(c, next);
  };

  app.use("/v1/workspaces/:workspaceId/sessions/:sessionId/*", authorizeSessionHttp);

  // Turn usage is the product server's billing data, never a relayed browser's.
  for (const route of ["events", "events/stream", "turns"]) {
    app.use(
      `/v1/workspaces/:workspaceId/sessions/:sessionId/${route}`,
      stripCreditUsageForRelayedBrowsers,
    );
  }
}
