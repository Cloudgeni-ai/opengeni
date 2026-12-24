import {
  type AccessGrantAuthorization,
  externalActorContinuationForAuthorization,
  requireAccessGrant,
  requireAccessGrantAuthorization,
} from "@opengeni/core";
import {
  getSessionToolEventBindings,
  getToolActionReview,
  getToolReviewDetailsPage,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { hidesCreditUsage } from "../../http/credit-usage-audience";
import { parseRequestBody, parseRequestQuery } from "../../http/request-body";
import type { SessionRouteDeps } from "./route-context";
import { decidesAsSignedInPerson } from "./signed-in-person";

export function registerToolEventRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db } = deps;
  // Server-to-server companion to the event read, never a browser route.
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/tool-event-bindings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const auth = await requireAccessGrantAuthorization(c, deps, workspaceId, "sessions:read");
    if (!isToolPresentationRead(c, auth)) throw new HTTPException(404, { message: "Not found" });
    const input = parseRequestBody(
      z
        .object({
          eventIds: z.array(z.string().uuid()).min(1).max(64),
          connections: z
            .array(
              z
                .object({ serverId: z.string().min(1).max(256), connectionId: z.string().uuid() })
                .strict(),
            )
            .min(1)
            .max(128),
        })
        .strict(),
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid event selection" },
    );
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await getSessionToolEventBindings(db, {
        ...input,
        accountId: auth.grant.accountId,
        workspaceId,
        sessionId: c.req.param("sessionId"),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/tool-reviews/:approvalId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const auth = await requireAccessGrantAuthorization(c, deps, workspaceId, "sessions:read");
    const { grant } = auth;
    const input = {
      expectedTurnId: presentationReviewTurnId(c, auth),
      accountId: grant.accountId,
      workspaceId,
      sessionId: c.req.param("sessionId"),
      approvalId: c.req.param("approvalId"),
    };
    const review = await getToolActionReview(db, {
      ...input,
      viewerSubjectId: grant.subjectId,
      viewerIsSignedInPerson: decidesAsSignedInPerson(deps.settings, grant, auth),
    });
    if (!review) throw new HTTPException(404, { message: "Review not found" });
    c.header("Cache-Control", "private, no-store");
    return c.json(review);
  });

  app.get(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/tool-reviews/:approvalId/details",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
      const query = parseRequestQuery(
        z.object({
          actionDigest: z.string().regex(/^[0-9a-f]{64}$/),
          path: z.string().max(2048).default(""),
          offset: z.coerce.number().int().min(0).max(4_194_304).default(0),
        }),
        c.req.query(),
        { status: 400, message: "Invalid review page" },
      );
      const input = {
        accountId: grant.accountId,
        workspaceId,
        sessionId: c.req.param("sessionId"),
        approvalId: c.req.param("approvalId"),
        ...query,
      };
      const page = await getToolReviewDetailsPage(db, input);
      if (!page) throw new HTTPException(404, { message: "Review details unavailable" });
      c.header("Cache-Control", "private, no-store");
      return c.json(page);
    },
  );
}

function isToolPresentationRead(c: Context, auth: AccessGrantAuthorization): boolean {
  return !!externalActorContinuationForAuthorization(auth) && !hidesCreditUsage(c, auth.grant);
}

// Only the embedding server ties a saved review to a matched event. Ordinary
// browser and agent reads keep looking up a review by its approval id alone.
function presentationReviewTurnId(c: Context, auth: AccessGrantAuthorization) {
  if (!isToolPresentationRead(c, auth)) return undefined;
  return parseRequestQuery(
    z.object({ expectedTurnId: z.string().uuid().optional() }),
    c.req.query(),
    { status: 400, message: "Invalid review request" },
  ).expectedTurnId;
}
