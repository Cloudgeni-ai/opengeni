import { OpenGeniSlackBotInstallStart, openGeniSlackBotRequestedScopes } from "@opengeni/contracts";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import {
  isOpenGeniSlackBotConnection,
  requireEnvironmentEncryption,
  type ApiRouteDeps,
} from "@opengeni/core";
import { encryptEnvironmentValue, getConnectionMetadata } from "@opengeni/db";
import { createSignedState } from "@opengeni/github";
import { HTTPException } from "hono/http-exception";
import { connectOwnerStateFields } from "../connection-ownership";
import type { OAuthStateBrowserBinding } from "./oauth-browser-binding";
import { integrationBaseUrl } from "./oauth-client/state";
import { oauthStateTtlMs, requireIntegrationsStateSecret } from "./oauth-state-reference";
import { referenceOAuthState } from "./oauth-state-reference";

export function requireOpenGeniSlackOAuthSettings(settings: ApiRouteDeps["settings"]) {
  const clientId = settings.slackClientId?.trim();
  const clientSecret = settings.slackClientSecret?.trim();
  if (!clientId || !clientSecret || !settings.slackSigningSecret?.trim())
    throw new HTTPException(503, {
      message:
        "Opengeni Slack bot installation requires OPENGENI_SLACK_CLIENT_ID, OPENGENI_SLACK_CLIENT_SECRET, and OPENGENI_SLACK_SIGNING_SECRET",
    });
  return { clientId, clientSecret };
}

/** Only authenticated route admission may invoke this workspace-bot starter.
 * Hosted personal Slack MCP deliberately uses its own OAuth profile. */
export async function startSlackBotInstall(
  deps: ApiRouteDeps,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    /** `isPersonalConnectionOwnerPrincipal` of the live start request. The bot
     * is workspace-owned; the callback needs this claim only to re-check an
     * owner in their own Personal workspace. */
    personalOwnershipAllowed: boolean;
    requestUrl: string;
    connectionId?: string;
    connectAttemptId?: string;
    externalContinuation?: ExternalActorContinuation;
    /** How the callback proves it finishes in the starter's browser (oauth-browser-binding.ts). */
    browserBinding: OAuthStateBrowserBinding;
  },
) {
  const slack = requireOpenGeniSlackOAuthSettings(deps.settings);
  const key = requireEnvironmentEncryption(deps.settings);
  const existing = input.connectionId
    ? await getConnectionMetadata(deps.db, input.workspaceId, input.connectionId, input.subjectId)
    : null;
  if (input.connectionId && !existing)
    throw new HTTPException(404, { message: "connection not found" });
  if (existing && !isOpenGeniSlackBotConnection(existing))
    throw new HTTPException(422, {
      message: "connectionId is not an Opengeni Slack bot connection",
    });
  const redirectUri = `${integrationBaseUrl(deps.settings.publicBaseUrl, input.requestUrl)}/v1/integrations/slack/callback`;
  const fullState = createSignedState(requireIntegrationsStateSecret(deps.settings), {
    kind: "slack_bot_install",
    ...connectOwnerStateFields(input, input.personalOwnershipAllowed),
    returnPath: `/workspaces/${input.workspaceId}/capabilities`,
    ...input.browserBinding,
    ...(input.connectAttemptId ? { connectAttemptId: input.connectAttemptId } : {}),
    ...(input.externalContinuation
      ? {
          encryptedExternalContinuation: encryptEnvironmentValue(
            key,
            JSON.stringify(ExternalActorContinuation.parse(input.externalContinuation)),
          ),
        }
      : {}),
    ...(existing ? { connectionId: existing.id, connectionVersion: existing.version } : {}),
  });
  // Only a short signed reference goes to the provider (oauth-state-reference.ts).
  const state = await referenceOAuthState(deps.db, deps.settings, {
    flow: "slack",
    state: fullState,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    connectAttemptId: input.connectAttemptId,
  });
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", slack.clientId);
  url.searchParams.set(
    "scope",
    openGeniSlackBotRequestedScopes(deps.settings.slackAccessMode).join(","),
  );
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return OpenGeniSlackBotInstallStart.parse({
    authorizationUrl: url.toString(),
    expiresAt: new Date(Date.now() + oauthStateTtlMs).toISOString(),
  });
}
