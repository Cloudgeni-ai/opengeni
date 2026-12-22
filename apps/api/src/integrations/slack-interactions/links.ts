import type { ApiRouteDeps } from "@opengeni/core";
import type { SlackInstallationRoute, SlackInteractionInboxEntry } from "@opengeni/db";
import { safeSlackWebUrl } from "../slack-bot/projections";
import { createSlackUserLinkToken } from "./user-links";

export function openSessionText(deps: ApiRouteDeps, workspaceId: string, sessionId: string) {
  const url = slackAcknowledgementSessionUrl(deps, workspaceId, sessionId);
  if (!url) throw new Error("Slack session acknowledgement requires an absolute web base URL");
  return `<${url}|Open in Opengeni>`;
}

/** The session link an acknowledgement carries, or null without a base URL. */
export function slackAcknowledgementSessionUrl(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
): string | null {
  const base = deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl;
  if (!base) return null;
  return new URL(`/workspaces/${workspaceId}/sessions/${sessionId}`, base).toString();
}

export function slackWorkspaceUrl(deps: ApiRouteDeps, workspaceId: string): string | null {
  return safeSlackActionUrl(deps, `/workspaces/${encodeURIComponent(workspaceId)}`);
}

export function slackSessionUrl(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
): string | null {
  return safeSlackActionUrl(
    deps,
    `/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
  );
}

function safeSlackActionUrl(deps: ApiRouteDeps, pathname: string): string | null {
  return safeSlackWebUrl(deps.settings, pathname);
}

export function slackAppHomeLinkUrl(
  deps: ApiRouteDeps,
  installation: SlackInstallationRoute,
  slackTeamId: string,
  slackUserId: string,
): string | null {
  const signingSecret = deps.settings.slackSigningSecret;
  const base = slackWorkspaceUrl(deps, installation.workspaceId);
  if (!signingSecret || !base) return base;
  const url = new URL(
    `/workspaces/${encodeURIComponent(installation.workspaceId)}/capabilities`,
    base,
  );
  url.hash = new URLSearchParams({
    slack_link: createSlackUserLinkToken(signingSecret, {
      workspaceId: installation.workspaceId,
      connectionId: installation.connectionId,
      slackTeamId,
      slackUserId,
    }),
  }).toString();
  return url.toString();
}

export function makeRecurringText(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
): string | null {
  // Unchanged deep-link contract: the Automations page plus the exact source
  // session UUID, and nothing copied out of Slack. A deployment without an
  // absolute web base URL simply omits the action instead of failing a card.
  const base = slackAutomationsUrl(deps, workspaceId);
  if (!base) return null;
  const url = new URL(base);
  url.searchParams.set("sourceSessionId", sessionId);
  return `<${url.toString()}|Make recurring>`;
}

export function slackAutomationsUrl(deps: ApiRouteDeps, workspaceId: string): string | null {
  return safeSlackActionUrl(deps, `/workspaces/${encodeURIComponent(workspaceId)}/automations`);
}

export function linkUrl(
  deps: ApiRouteDeps,
  entry: Pick<
    SlackInteractionInboxEntry,
    "workspaceId" | "connectionId" | "slackTeamId" | "slackUserId"
  >,
  /**
   * When this URL goes into a message posted under a deterministic operation
   * id, the token has to be deterministic too. The post ledger binds that id to
   * a digest over the text, so a retry that mints a fresh token renders
   * different bytes and is refused as a conflicting request, permanently. Pass
   * the originating inbox row's creation time: the token is then stable for that
   * row and still expires fifteen minutes after the message could first have
   * been read.
   */
  mintedAtMs?: number,
) {
  const base = deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl;
  const signingSecret = deps.settings.slackSigningSecret;
  if (!base || !signingSecret) return "Opengeni Settings → Integrations → Slack";
  const url = new URL(`/workspaces/${entry.workspaceId}/capabilities`, base);
  // Fragments stay out of HTTP request lines, reverse-proxy logs, Referer
  // headers, and managed-auth callback URLs. Query-form bearers are rejected.
  url.hash = new URLSearchParams({
    slack_link: createSlackUserLinkToken(signingSecret, entry, mintedAtMs),
  }).toString();
  return url.toString();
}
