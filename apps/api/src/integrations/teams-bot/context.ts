import type { ApiRouteDeps } from "@opengeni/core";
import type { TeamsInstallation } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  type TeamsMessage,
  mintTeamsProof,
  teamsBotConfigured,
  verifyTeamsProof,
} from "../teams-protocol";

export const ENDPOINT = "/v1/integrations/teams/messages";

export function configuredBase(deps: ApiRouteDeps): string {
  const base = deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl;
  if (!base) throw new Error("teams_public_url_missing");
  return base;
}

export type TeamsPersonalContact = Pick<
  TeamsMessage,
  "tenantId" | "actorId" | "actorName" | "conversationId" | "serviceUrl" | "personal"
>;

export function proofLink(
  deps: ApiRouteDeps,
  m: TeamsPersonalContact,
  i: TeamsInstallation | null,
): string {
  const purpose = i ? "link" : "setup";
  const token = mintTeamsProof(deps.settings.integrationsStateSecret!, {
    purpose,
    tenantId: m.tenantId,
    actorId: m.actorId,
    workspaceId: i?.workspace_id ?? null,
    generation: i?.generation ?? null,
    // A refused account link names whose link it is.
    ...(i && m.actorName ? { actorName: m.actorName } : {}),
    // Setup confirms in the chat that asked for it once the organization is connected.
    ...(i ? {} : { conversation: { id: m.conversationId, serviceUrl: m.serviceUrl } }),
  });
  // With workspace routing, a link is an organization matter: any member of
  // the organization links on the Teams page, workspace access or not.
  const routed = Boolean(i) && deps.settings.teamsWorkspaceRoutingEnabled;
  const url = new URL(
    i && !routed ? `/workspaces/${i.workspace_id}/plugins` : "/teams/connect",
    configuredBase(deps),
  );
  url.hash = new URLSearchParams(
    i
      ? { teams_link: token, ...(routed ? { teams_workspace: i.workspace_id } : {}) }
      : { teams_setup: token },
  ).toString();
  return url.toString();
}

export type TeamsTarget = Pick<
  TeamsMessage,
  "serviceUrl" | "conversationId" | "threadId" | "botId"
>;

/** Whether any group chat or channel of this tenant is on the allowlists. */
export function teamsSharedConversationsEnabled(deps: ApiRouteDeps, tenantId: string): boolean {
  const prefix = `${tenantId}:`;
  return [
    ...deps.settings.teamsBotAllowedGroupChatIds,
    ...deps.settings.teamsBotAllowedChannelIds,
  ].some((id) => id.startsWith(prefix));
}

/** What a routed 1:1 message's inbox payload adds: what the first reply names. */
export type TeamsRoutedPayload = TeamsMessage & {
  teamsRouting?: {
    workspaceLabel: string;
    agentName: string | null;
    announce: boolean;
    /** A one-off `in <Workspace>: …` (or app-name) message; its replies name the workspace. */
    oneOff?: boolean;
  };
};

export function proof(deps: ApiRouteDeps, token: string) {
  if (!teamsBotConfigured(deps.settings))
    throw new HTTPException(404, { message: "Teams is not enabled." });
  try {
    return verifyTeamsProof(deps.settings.integrationsStateSecret!, token);
  } catch {
    throw new HTTPException(400, {
      message: "This Teams link is invalid or expired. Send the bot a new direct message.",
    });
  }
}
