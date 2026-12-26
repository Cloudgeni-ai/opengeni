import {
  BotTemplateResponse,
  CreateBotTemplateRequest,
  ListBotTemplatesResponse,
  UpdateBotTemplateRequest,
} from "@opengeni/contracts";
import {
  botTemplateViewerForGrant,
  createBotTemplateForViewer,
  deleteBotTemplateForViewer,
  getBotTemplateForViewer,
  listBotTemplatesForViewer,
  requireAccessGrant,
  updateBotTemplateForViewer,
  type ApiRouteDeps,
} from "@opengeni/core";
import { getSessionForSubject } from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { requireAgentEveryWorkspace } from "../http/acting-person";
import { parseRequestJson } from "../http/request-body";
import { ensureAgentInLinkedSlack } from "../integrations/agent-slack-availability";
import { requireUsableSessionAvatar } from "./session-avatar";

/**
 * Bot templates a workspace keeps: where a new bot chat starts. Reading needs
 * what reading chats needs; saving, changing and deleting need what starting a
 * chat needs, for any template shared with the workspace. An Only me template
 * is visible only to whoever saved it, and only they or an admin can make a
 * shared template Only me.
 */
export function registerBotTemplateRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db } = deps;
  const path = "/v1/workspaces/:workspaceId/bot-templates";

  async function viewerFor(c: Context, permission: "sessions:read" | "sessions:create") {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, permission);
    const viewer = await botTemplateViewerForGrant(db, grant);
    return { grant, viewer, workspaceId };
  }

  // A template is an agent (same id), so a shared one works in every linked
  // Slack workspace too. Best effort: this older API keeps accepting names
  // Slack can't use, and the agent page says why such an agent isn't there.
  async function placeInLinkedSlack(
    accountId: string,
    workspaceId: string,
    template: { id: string; visibility: "private" | "workspace" },
  ): Promise<void> {
    try {
      await ensureAgentInLinkedSlack(deps, { accountId, workspaceId }, template);
    } catch (error) {
      console.warn("[bot-templates] could not make a template available in Slack", {
        templateId: template.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // An agent or key limited to some workspaces changes no agent that the whole
  // organization uses (see routes/agents.ts).
  const reachOf = (c: Context) => (agent: { organizationAccess: unknown }) => {
    if (agent.organizationAccess) requireAgentEveryWorkspace(c, "An agent for the organization");
  };

  function templateIdParam(c: Context): string {
    const templateId = c.req.param("templateId") ?? "";
    if (!z.string().uuid().safeParse(templateId).success) {
      throw new HTTPException(404, { message: "bot template not found" });
    }
    return templateId;
  }

  app.get(path, async (c) => {
    const { viewer, workspaceId } = await viewerFor(c, "sessions:read");
    const templates = await listBotTemplatesForViewer(db, workspaceId, viewer);
    return c.json(ListBotTemplatesResponse.parse({ templates }));
  });

  app.get(`${path}/:templateId`, async (c) => {
    const { viewer, workspaceId } = await viewerFor(c, "sessions:read");
    const template = await getBotTemplateForViewer(db, workspaceId, templateIdParam(c), viewer);
    return c.json(BotTemplateResponse.parse({ template }));
  });

  app.post(path, async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "sessions:create");
    const request = await parseRequestJson(c, CreateBotTemplateRequest);
    // The chat a template was saved from is a link people follow, so it must
    // be one the caller can open here.
    if (
      request.sourceSessionId !== null &&
      !(await getSessionForSubject(db, workspaceId, request.sourceSessionId, grant.subjectId))
    ) {
      throw new HTTPException(422, {
        message: "sourceSessionId must be a chat in this workspace that you can open.",
      });
    }
    await requireUsableSessionAvatar(deps, grant, request.avatar, {
      sharedWithWorkspace: request.visibility === "workspace",
    });
    const template = await createBotTemplateForViewer({
      db,
      accountId: grant.accountId,
      workspaceId,
      viewer,
      request,
    });
    await placeInLinkedSlack(grant.accountId, workspaceId, template);
    return c.json(BotTemplateResponse.parse({ template }), 201);
  });

  app.patch(`${path}/:templateId`, async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "sessions:create");
    const templateId = templateIdParam(c);
    const request = await parseRequestJson(c, UpdateBotTemplateRequest);
    if (request.avatar !== undefined || request.visibility !== undefined) {
      // Check the avatar the template ends up with against who ends up seeing it.
      const current = await getBotTemplateForViewer(db, workspaceId, templateId, viewer);
      await requireUsableSessionAvatar(
        deps,
        grant,
        request.avatar === undefined ? current.avatar : request.avatar,
        { sharedWithWorkspace: (request.visibility ?? current.visibility) === "workspace" },
      );
    }
    const template = await updateBotTemplateForViewer({
      db,
      workspaceId,
      templateId,
      viewer,
      request,
      requireReach: reachOf(c),
    });
    await placeInLinkedSlack(grant.accountId, workspaceId, template);
    return c.json(BotTemplateResponse.parse({ template }));
  });

  app.delete(`${path}/:templateId`, async (c) => {
    const { viewer, workspaceId } = await viewerFor(c, "sessions:create");
    const templateId = templateIdParam(c);
    await deleteBotTemplateForViewer({
      db,
      workspaceId,
      templateId,
      viewer,
      requireReach: reachOf(c),
    });
    return c.json({ ok: true });
  });
}
