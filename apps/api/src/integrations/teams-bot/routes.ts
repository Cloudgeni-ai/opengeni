import { type ApiRouteDeps, requireAccessGrant } from "@opengeni/core";
import { disconnectTeamsBot, getWorkspaceTeamsInstallation, removeTeamsLink } from "@opengeni/db";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { isAgentActingAsPerson } from "../../http/acting-person";
import { disconnectAuditActor } from "../../http/disconnect-audit-actor";
import { parseRequestJson } from "../../http/request-body";
import { teamsBotConfigured } from "../teams-protocol";
import {
  browserHuman,
  linkTeamsAccount,
  requireTeamsRemover,
  startTeamsLinkSignIn,
  teamsLinker,
} from "./account-link";
import { ENDPOINT } from "./context";
import { runtime, status } from "./runtime";
import { completeTeamsSetup, startTeamsSetupSignIn } from "./setup";

const ROOT = "/v1/workspaces/:workspaceId/integrations/teams";

export function registerTeamsBotRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.post(ENDPOINT, bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    if (
      !teamsBotConfigured(deps.settings) ||
      (!deps.settings.teamsBotEnabled && !deps.settings.teamsBotAllowedTenantIds.length)
    )
      return c.json({ error: "Teams is not enabled" }, 404);
    // Narrow the SDK's accepted issuer families to the classic Teams Connector.
    // This untrusted decode grants nothing: the SDK still verifies signature,
    // audience, issuer, expiry, and the signed service URL below.
    const bearer = c.req.header("authorization")?.match(/^Bearer ([A-Za-z0-9_.-]+)$/i)?.[1];
    try {
      if (
        !bearer ||
        bearer.length > 16384 ||
        JSON.parse(Buffer.from(bearer.split(".")[1] ?? "", "base64url").toString("utf8")).iss !==
          "https://api.botframework.com"
      )
        return c.json({ error: "Invalid Connector token" }, 401);
    } catch {
      return c.json({ error: "Invalid Connector token" }, 401);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid activity" }, 400);
    }
    const result = await (
      await runtime(deps)
    ).server.handleRequest({ body, headers: Object.fromEntries(c.req.raw.headers.entries()) });
    return new Response(result.body === undefined ? null : JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  });
  app.get(`${ROOT}/bot`, async (c) => {
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "connections:read");
    return c.json(await status(deps, grant.workspaceId, grant.subjectId));
  });
  app.post(`${ROOT}/bot/microsoft-sign-in`, async (c) => {
    const human = await browserHuman(c, deps);
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "workspace:admin");
    if (grant.subjectId !== human.subjectId) throw new HTTPException(403);
    const { setupToken } = await parseRequestJson(
      c,
      z.object({ setupToken: z.string().max(4096) }).strict(),
    );
    return c.json(await startTeamsSetupSignIn(deps, grant, setupToken));
  });
  app.put(`${ROOT}/bot`, async (c) => {
    const human = await browserHuman(c, deps);
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "workspace:admin");
    if (grant.subjectId !== human.subjectId) throw new HTTPException(403);
    const input = await parseRequestJson(
      c,
      z
        .object({
          setupToken: z.string().max(4096),
          microsoft: z
            .object({ code: z.string().min(1).max(4096), state: z.string().min(1).max(4096) })
            .strict()
            .optional(),
          replaceOwnLink: z.boolean().optional(),
        })
        .strict(),
    );
    return c.json(
      await completeTeamsSetup(deps, grant, {
        ...input,
        audit: disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
      }),
    );
  });
  app.delete(`${ROOT}/bot`, async (c) => {
    await requireTeamsRemover(c, deps);
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "workspace:admin");
    const i = await getWorkspaceTeamsInstallation(deps.db, grant.workspaceId);
    const removed = i
      ? await disconnectTeamsBot(deps.db, i, {
          audit: disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
        })
      : false;
    return c.json({ ok: true, removed });
  });
  app.post(`${ROOT}/link/microsoft-sign-in`, async (c) => {
    const grant = await teamsLinker(c, deps);
    const { token } = await parseRequestJson(c, z.object({ token: z.string().max(4096) }).strict());
    return c.json(await startTeamsLinkSignIn(deps, grant, token));
  });
  app.post(`${ROOT}/link`, async (c) => {
    const grant = await teamsLinker(c, deps);
    const input = await parseRequestJson(
      c,
      z
        .object({
          token: z.string().max(4096),
          microsoft: z
            .object({ code: z.string().min(1).max(4096), state: z.string().min(1).max(4096) })
            .strict()
            .optional(),
        })
        .strict(),
    );
    await linkTeamsAccount(deps, grant, input);
    return c.json({ ok: true });
  });
  app.delete(`${ROOT}/link`, async (c) => {
    await requireTeamsRemover(c, deps);
    // An agent needs the access linking takes; in the browser, the person can
    // always remove their own link.
    const grant = await requireAccessGrant(
      c,
      deps,
      c.req.param("workspaceId"),
      isAgentActingAsPerson(c) ? "sessions:create" : "sessions:read",
    );
    const i = await getWorkspaceTeamsInstallation(deps.db, grant.workspaceId);
    const removed = i ? await removeTeamsLink(deps.db, i, grant.subjectId) : false;
    return c.json({ ok: true, removed });
  });
}
