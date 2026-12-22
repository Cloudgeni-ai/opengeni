import { AddSessionLinkRequest, type AccessGrant, type SessionLink } from "@opengeni/contracts";
import {
  addSessionLink,
  removeSessionLink,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireSessionAuthorization,
  SessionLinkLimitError,
  SessionLinkUrlError,
  type ApiRouteDeps,
} from "@opengeni/core";
import { getSessionLinks } from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  personalGitHubSessionLinkReader,
  withSessionLinkStatuses,
  workspaceSessionLinkStatusReader,
  type SessionLinkStatusReader,
} from "../integrations/session-link-status";
import {
  type ViewerLinkRead,
  viewerReadsOwnConnections,
  viewerSessionLinkReader,
} from "../integrations/session-link-viewer-status";
import { requireWorkspaceToolGatewayAuthorization } from "../workspace-tool-gateway/authorization";

export type ViewerReaderFactory = (
  deps: ApiRouteDeps,
  grant: AccessGrant,
  links: readonly SessionLink[],
) => { read: (link: SessionLink) => Promise<ViewerLinkRead>; close: () => Promise<void> };

/** The caller's grant for using their own connections, or null (keys, services, agents). */
export function viewerToolGrant(
  authorization: Parameters<typeof requireWorkspaceToolGatewayAuthorization>[0],
): AccessGrant | null {
  try {
    const grant = requireWorkspaceToolGatewayAuthorization(authorization);
    return viewerReadsOwnConnections(grant) ? grant : null;
  } catch {
    return null;
  }
}

/**
 * The links with live status: GitHub through the workspace's App (else, for
 * a person, their own GitHub connection), Linear and Slack as the viewer when
 * there is one (a person), else titles only. The
 * viewer's gateway is released however the read ends.
 */
export async function sessionLinksWithStatus(
  deps: ApiRouteDeps,
  workspaceId: string,
  links: SessionLink[],
  options: {
    reader: SessionLinkStatusReader;
    viewerGrant: AccessGrant | null;
    viewerReader: ViewerReaderFactory;
    fresh: boolean;
  },
) {
  const grant = options.viewerGrant;
  const viewer = grant ? options.viewerReader(deps, grant, links) : null;
  try {
    return await withSessionLinkStatuses(workspaceId, links, options.reader, {
      fresh: options.fresh,
      viewer:
        viewer && grant
          ? {
              subjectId: grant.subjectId,
              read: viewer.read,
              readGitHub: personalGitHubSessionLinkReader(deps, {
                accountId: grant.accountId,
                workspaceId,
                subjectId: grant.subjectId,
              }),
            }
          : null,
    });
  } finally {
    await viewer?.close().catch(() => undefined);
  }
}

/**
 * A chat's Linked panel: list its links with live status, and add or remove
 * one as a person. Each route calls the session authorization seam itself,
 * with the operation the session middleware classifies.
 */
export function registerSessionLinkRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  reader: SessionLinkStatusReader = workspaceSessionLinkStatusReader(deps),
  viewerReader: ViewerReaderFactory = viewerSessionLinkReader,
): void {
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/links", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.read",
      surface: "http",
    });
    const links = await getSessionLinks(deps.db, workspaceId, sessionId);
    if (!links) throw new HTTPException(404, { message: "Session not found" });
    const fresh = c.req.query("fresh") === "true";
    // Linear and Slack are read as the viewer, only when the caller is a
    // person who may use their own connections here.
    return c.json({
      links: await sessionLinksWithStatus(deps, workspaceId, links, {
        reader,
        viewerGrant: viewerToolGrant(authorization),
        viewerReader,
        fresh,
      }),
    });
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/links", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.control",
      surface: "http",
    });
    const parsed = AddSessionLinkRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new HTTPException(422, {
        message: "Give an http or https url, and optionally a title.",
      });
    }
    try {
      const result = await addSessionLink(deps, {
        workspaceId,
        sessionId,
        url: parsed.data.url,
        title: parsed.data.title,
        kind: parsed.data.kind,
        addedBy: "person",
      });
      if (!result) throw new HTTPException(404, { message: "Session not found" });
      return c.json(result.link, result.added ? 201 : 200);
    } catch (error) {
      if (error instanceof SessionLinkLimitError || error instanceof SessionLinkUrlError) {
        throw new HTTPException(422, { message: error.message });
      }
      throw error;
    }
  });

  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId/links/:linkId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.control",
      surface: "http",
    });
    const removed = await removeSessionLink(deps, {
      workspaceId,
      sessionId,
      id: c.req.param("linkId"),
    });
    if (removed === null) throw new HTTPException(404, { message: "Session not found" });
    return c.json({ removed });
  });
}
