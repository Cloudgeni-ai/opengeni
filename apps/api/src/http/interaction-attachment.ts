import { interactionViewerOriginEntries } from "@opengeni/config";
import {
  externalAttributionForAuthorization,
  requireAccessGrantAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { markAutomatedInteractionAttachment } from "../interaction-metrics";
import { validateInteractionRequestOrigin } from "./cors";

/** Callers with no person behind them. A deployment's configured key is left
 * out: on a self-hosted install a person signs in with it. */
const AUTOMATED_PRINCIPALS: ReadonlySet<string | undefined> = new Set([
  "agent_attempt",
  "service",
  "api_key",
]);

/** The viewer origin selects a transport origin, never a grant or a CORS policy. */
export async function requireInteractionAttachmentAccess(context: Context, deps: ApiRouteDeps) {
  const workspaceId = context.req.param("workspaceId") ?? "";
  const requestOrigin = context.req.header("origin");
  const viewerOrigin = context.req.header("x-opengeni-interaction-viewer-origin");
  const access = await requireAccessGrantAuthorization(context, deps, workspaceId, "stream:view");
  const external = externalAttributionForAuthorization(access, access.grant);
  if (!external && AUTOMATED_PRINCIPALS.has(access.grant.principalKind)) {
    markAutomatedInteractionAttachment(context);
  }
  if (viewerOrigin === undefined) {
    return {
      workspaceId,
      grant: access.grant,
      origin: validateInteractionRequestOrigin(requestOrigin, deps.settings),
    };
  }

  // Only a server-to-server request authenticated as a product's external
  // actor may assert a different viewer origin. Cookie auth and direct
  // browser requests remain on the console path above.
  if (
    requestOrigin !== undefined ||
    !external ||
    !interactionViewerOriginEntries(deps.settings.interactionViewerOrigins).includes(viewerOrigin)
  ) {
    throw new HTTPException(403, { message: "interaction viewer origin is not allowed" });
  }
  return { workspaceId, grant: access.grant, origin: viewerOrigin };
}
