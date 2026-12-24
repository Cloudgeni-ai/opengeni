import type { ApiRouteDeps } from "@opengeni/core";
import {
  type SlackInteractionInboxEntry,
  getWorkspace,
  resolveSlackInstallationRoute,
  slackUserLinkConfirmationVia,
} from "@opengeni/db";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { SLACK_INTERACTION_BOT_SUBJECT_ID, boundedString } from "./text";
import { recordOrNull } from "@opengeni/contracts/values";

const SLACK_USER_LINK_TTL_MS = 15 * 60_000;

/**
 * Prove a Slack link token may name this workspace.
 *
 * Before routing, a token could only ever name the installation's own
 * workspace, and both intent routes asserted exactly that. A routed
 * conversation asks for access to the workspace the work would actually land
 * in, which is a different one, so the assertion becomes: the installation
 * binding resolves for the token's team, it is the same connection the token
 * was minted against, and the named workspace belongs to that installation's
 * organization.
 *
 * That is the same fence the route tables carry. It does not widen access by
 * itself: this only decides which workspace an access REQUEST may be raised
 * for, and the request still goes through the ordinary approval path.
 */
export async function resolveSlackLinkTargetInstallation(
  deps: ApiRouteDeps,
  link: { slackTeamId: string; connectionId: string },
  workspaceId: string,
): Promise<{
  accountId: string;
  connectionId: string;
  workspaceName: string;
  /** Where the identity link lives, which is not the routed workspace. */
  identityHome: { accountId: string; workspaceId: string };
} | null> {
  const route = await resolveSlackInstallationRoute(deps.db, link.slackTeamId);
  if (!route || route.connectionId !== link.connectionId || route.accountId.length === 0) {
    return null;
  }
  const workspace = await getWorkspace(deps.db, workspaceId);
  if (!workspace || workspace.accountId !== route.accountId) return null;
  return {
    accountId: route.accountId,
    connectionId: route.connectionId,
    workspaceName: workspace.name,
    identityHome: { accountId: route.accountId, workspaceId: route.workspaceId },
  };
}

export type SlackLinkTargetInstallation = NonNullable<
  Awaited<ReturnType<typeof resolveSlackLinkTargetInstallation>>
>;

/**
 * What the person linking a prepared request is shown: the Slack account it
 * links, and whether confirming it links that account now. Preparing never
 * links, so a link someone else sent them can't link the sender's account to
 * them unnoticed. Nothing for a request that is no longer prepared.
 */
export async function slackUserLinkOffer(
  deps: ApiRouteDeps,
  installation: SlackLinkTargetInstallation,
  input: {
    workspaceId: string;
    requestId: string;
    status: string;
    subjectId: string;
    slackUserId: string;
  },
): Promise<{
  slackAccountLabel?: string | null;
  canLink?: boolean;
  organizationMemberLink?: { slackAccountLabel: string | null } | null;
}> {
  if (input.status !== "prepared") return {};
  const via = await slackUserLinkConfirmationVia(deps.db, {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    subjectId: input.subjectId,
    identityHome: installation.identityHome,
  });
  // Best effort: without a name the confirmation still asks.
  const label = await createOpenGeniSlackBotInteractionClient(deps, {
    ...installation.identityHome,
    connectionId: installation.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
  })
    .then(async (client) => (await client.userLinkLabel(input.slackUserId)).label)
    .catch(() => null);
  return {
    slackAccountLabel: label,
    canLink: via !== null,
    organizationMemberLink: via === "organization_membership" ? { slackAccountLabel: label } : null,
  };
}

type SlackUserLinkToken = {
  workspaceId: string;
  connectionId: string;
  slackTeamId: string;
  slackUserId: string;
  expiresAt: number;
};

export function createSlackUserLinkToken(
  signingSecret: string,
  entry: Pick<
    SlackInteractionInboxEntry,
    "workspaceId" | "connectionId" | "slackTeamId" | "slackUserId"
  >,
  nowMs = Date.now(),
) {
  const payload = Buffer.from(
    JSON.stringify({
      workspaceId: entry.workspaceId,
      connectionId: entry.connectionId,
      slackTeamId: entry.slackTeamId,
      slackUserId: entry.slackUserId,
      expiresAt: nowMs + SLACK_USER_LINK_TTL_MS,
    } satisfies SlackUserLinkToken),
    "utf8",
  ).toString("base64url");
  const signature = createHmac("sha256", signingSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function verifySlackUserLinkToken(
  signingSecret: string,
  token: string,
  nowMs = Date.now(),
): SlackUserLinkToken | null {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra || payload.length > 1_500 || signature.length > 128)
    return null;
  const expected = createHmac("sha256", signingSecret).update(payload).digest("base64url");
  const actualBytes = Buffer.from(signature, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
    return null;
  }
  try {
    const value = recordOrNull(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    const workspaceId = boundedString(value?.workspaceId, 64);
    const connectionId = boundedString(value?.connectionId, 64);
    const slackTeamId = boundedString(value?.slackTeamId, 64);
    const slackUserId = boundedString(value?.slackUserId, 64);
    const expiresAt = value?.expiresAt;
    if (
      !workspaceId ||
      !connectionId ||
      !slackTeamId ||
      !slackUserId ||
      typeof expiresAt !== "number" ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt < nowMs ||
      expiresAt > nowMs + SLACK_USER_LINK_TTL_MS
    ) {
      return null;
    }
    return { workspaceId, connectionId, slackTeamId, slackUserId, expiresAt };
  } catch {
    return null;
  }
}
