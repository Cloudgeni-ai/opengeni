import {
  type AccessGrant,
  type ConnectionMetadata,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  type OpenGeniSlackBotConnectionMetadata,
  type OpenGeniSlackBotDisplayName,
  evaluateOpenGeniSlackBotScopes,
} from "@opengeni/contracts";
import {
  isOpenGeniSlackBotConnection,
  isTrustedScheduledSlackBotSession,
  openGeniSlackBotMetadata,
  requireOpenGeniSlackBotConnection,
  scheduledSlackBotConnectionId,
} from "@opengeni/core";
import {
  type Database,
  availableSlackBotConnectionMetadata,
  getSession,
  hasAvailableSlackBot,
  sharedOrganizationSlackBots,
} from "@opengeni/db";
import { type FetchLike, readResponseJsonBounded } from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import {
  SLACK_API_BASE,
  SLACK_RESPONSE_MAX_BYTES,
  SLACK_TIMEOUT_MS,
  type SlackBotContext,
  SlackBotProviderError,
  type SlackProviderAuthorization,
  requiredSlackString,
  slackApiFetch,
} from "./api";
import { recordOrNull, stringOrEmpty } from "@opengeni/contracts/values";

export type VerifiedOpenGeniSlackBot = {
  grantedScopes: string[];
  metadata: OpenGeniSlackBotConnectionMetadata;
};

export type ExchangedOpenGeniSlackAuthorization = Readonly<{
  accessToken: string;
  appId: string;
}>;

export async function exchangeOpenGeniSlackAuthorizationCode(
  input: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  },
  fetchImpl: FetchLike = fetch,
): Promise<ExchangedOpenGeniSlackAuthorization> {
  const body = new URLSearchParams({
    code: input.code,
    client_id: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
  });
  let response: Response;
  try {
    response = await fetchImpl(`${SLACK_API_BASE}oauth.v2.access`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
  } catch {
    throw new HTTPException(502, {
      message: "Slack installation token exchange failed",
    });
  }
  if (!response.ok) {
    throw new HTTPException(502, {
      message: "Slack installation token exchange failed",
    });
  }
  const payload = await readResponseJsonBounded<unknown>(
    response,
    SLACK_RESPONSE_MAX_BYTES,
    "Slack OAuth response",
  );
  const record = recordOrNull(payload);
  if (!record || record.ok !== true) {
    throw new SlackBotProviderError(stringOrEmpty(record?.error) || "oauth_exchange_failed");
  }
  const accessToken = stringOrEmpty(record.access_token);
  if (!accessToken?.startsWith("xoxb-")) {
    throw new HTTPException(502, {
      message: "Slack installation did not return a bot token",
    });
  }
  const appId = stringOrEmpty(record.app_id);
  if (!appId) {
    throw new HTTPException(502, {
      message: "Slack installation did not return an app identity",
    });
  }
  return { accessToken, appId };
}

export type SlackBotCredentialVerificationFailureReason = "scope_mismatch" | "identity_mismatch";

export class SlackBotCredentialVerificationError extends HTTPException {
  constructor(
    readonly failureReason: SlackBotCredentialVerificationFailureReason,
    message: string,
  ) {
    super(422, { message });
    this.name = "SlackBotCredentialVerificationError";
  }
}

/**
 * Validates a write-only xoxb credential before it can enter encrypted storage.
 * The OAuth exchange's app_id is the immutable app authority. Slack bot profile
 * names are mutable presentation data and may lag manifest/App Home changes, so
 * they must not decide whether a credential belongs to this installation.
 */
export async function verifyOpenGeniSlackBotCredential(
  token: string,
  expected: Readonly<{
    appId: string;
    displayName: OpenGeniSlackBotDisplayName;
  }>,
  fetchImpl: FetchLike = fetch,
  now: Date = new Date(),
): Promise<VerifiedOpenGeniSlackBot> {
  const authResponse = await slackApiFetch(fetchImpl, "auth.test", token, {});
  const grantedScopes = parseGrantedScopes(authResponse.response.headers.get("x-oauth-scopes"));
  assertOpenGeniSlackBotScopes(grantedScopes);
  const auth = authResponse.payload;
  const slackTeamId = requiredSlackString(auth.team_id, "team_id");
  const slackTeamName = requiredSlackString(auth.team, "team");
  const botUserId = requiredSlackString(auth.user_id, "user_id");
  const botId = requiredSlackString(auth.bot_id, "bot_id");

  const userResponse = await slackApiFetch(fetchImpl, "users.info", token, {
    user: botUserId,
  });
  const user = recordOrNull(userResponse.payload.user);
  if (!user || user.is_bot !== true || user.deleted === true) {
    throw new SlackBotCredentialVerificationError(
      "identity_mismatch",
      "Slack credential must identify an active bot user",
    );
  }
  const profile = recordOrNull(user.profile);
  const installedAppId = stringOrEmpty(profile?.api_app_id);
  if (installedAppId !== expected.appId) {
    throw new SlackBotCredentialVerificationError(
      "identity_mismatch",
      "Slack credential does not belong to the authorized Slack app",
    );
  }

  return {
    grantedScopes,
    metadata: {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId,
      slackTeamName,
      botUserId,
      botId,
      botDisplayName: expected.displayName,
      verifiedAt: now.toISOString(),
    },
  };
}

/**
 * Whether this workspace has an active Opengeni Slack bot it can use: one
 * installed here, or one an organization administrator shared with it. The
 * first-party MCP lists the `slack_bot_*` tools only when it does, so a chat
 * in a workspace without a bot is offered the Slack Connect card instead of
 * tools that can only fail. The same installs the tools' own connection
 * resolver selects, read in one statement on each tool listing; it never
 * reads credentials. A failed read keeps the tools listed, as they were
 * before this check existed.
 */
export async function slackBotToolsAvailable(
  db: Database,
  scope: { accountId: string; workspaceId: string },
): Promise<boolean> {
  try {
    return await hasAvailableSlackBot(db, scope);
  } catch (error) {
    console.warn("[slack-bot] bot availability unavailable; listing bot tools", {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function resolveSlackBotConnectionForTool(input: {
  db: Database;
  grant: AccessGrant;
  sessionId: string | null;
  requestedConnectionId?: string;
}): Promise<{
  connection: ConnectionMetadata;
  metadata: OpenGeniSlackBotConnectionMetadata;
  context: SlackBotContext;
  sharingGeneration?: number;
  authorizeOrganizationAccess?: SlackProviderAuthorization;
}> {
  const session = input.sessionId
    ? await getSession(input.db, input.grant.workspaceId, input.sessionId)
    : null;
  if (input.sessionId && !session) {
    throw new Error("signed Slack bot session was not found");
  }
  const boundConnectionId = scheduledSlackBotConnectionId(session?.metadata);
  if (boundConnectionId && (!session || !isTrustedScheduledSlackBotSession(session))) {
    throw new Error("Opengeni Slack bot routing metadata is not scheduler-authorized");
  }
  const usesLegacyDefault = boundConnectionId && !input.requestedConnectionId;
  if (!usesLegacyDefault && !input.grant.permissions.includes("connections:read")) {
    throw new Error("connections:read is required to select an Opengeni Slack bot connection");
  }
  let connectionId = input.requestedConnectionId ?? boundConnectionId;
  if (!connectionId) {
    const activeConnections = (
      await availableSlackBotConnectionMetadata(input.db, input.grant)
    ).filter(
      (connection) => connection.status === "active" && isOpenGeniSlackBotConnection(connection),
    );
    if (activeConnections.length === 0) {
      throw new Error(
        "No active Opengeni bot is available. Connect it in Capabilities or ask an organization administrator to share the installed bot.",
      );
    }
    if (activeConnections.length > 1) {
      const principals = new Set(
        activeConnections.map((candidate) => {
          const metadata = openGeniSlackBotMetadata(candidate.metadata)!;
          return `${metadata.slackTeamId}:${metadata.botId}:${metadata.botUserId}`;
        }),
      );
      if (principals.size > 1) {
        throw new Error(
          `Choose connectionId because multiple Opengeni bots are available: ${activeConnections
            .slice(0, 20)
            .map((bot) => `${openGeniSlackBotMetadataLabel(bot)} (${bot.id})`)
            .join(", ")}`,
        );
      }
    }
    connectionId = activeConnections[0]!.id;
  }
  const connection = await requireOpenGeniSlackBotConnection(
    input.db,
    input.grant.workspaceId,
    connectionId,
  );
  const metadata = openGeniSlackBotMetadata(connection.metadata);
  if (!metadata) {
    throw new Error("Opengeni Slack bot connection metadata is invalid");
  }
  const sharingGeneration =
    connection.workspaceId === input.grant.workspaceId
      ? 0
      : Number(connection.metadata.organizationSharingGeneration);
  return {
    connection,
    metadata,
    sharingGeneration,
    ...(connection.workspaceId !== input.grant.workspaceId
      ? {
          authorizeOrganizationAccess: async () =>
            (await sharedOrganizationSlackBots(input.db, input.grant)).some(
              (share) =>
                share.connectionId === connection.id &&
                share.homeWorkspaceId === connection.workspaceId &&
                share.generation === sharingGeneration &&
                share.connectionVersion === connection.version,
            ),
        }
      : {}),
    context: {
      accountId: input.grant.accountId,
      workspaceId: connection.workspaceId,
      subjectId: input.grant.subjectId,
      sessionId: input.sessionId,
      scheduledTaskId:
        typeof session?.metadata.scheduledTaskId === "string"
          ? session.metadata.scheduledTaskId
          : null,
    },
  };
}

function openGeniSlackBotMetadataLabel(connection: ConnectionMetadata): string {
  const metadata = openGeniSlackBotMetadata(connection.metadata);
  return metadata?.slackTeamName ?? "Slack workspace";
}

function assertOpenGeniSlackBotScopes(grantedScopes: string[]): void {
  const policy = evaluateOpenGeniSlackBotScopes(grantedScopes);
  if (!policy.accepted) {
    const facts = [
      ...(policy.missingRequired.length ? [`missing: ${policy.missingRequired.join(", ")}`] : []),
      ...(policy.unsupported.length ? [`unsupported: ${policy.unsupported.join(", ")}`] : []),
    ];
    throw new SlackBotCredentialVerificationError(
      "scope_mismatch",
      `Slack bot scopes do not satisfy the Opengeni manifest (${facts.join("; ")})`,
    );
  }
}

function parseGrantedScopes(header: string | null): string[] {
  if (!header) {
    throw new SlackBotCredentialVerificationError(
      "scope_mismatch",
      "Slack did not report granted bot scopes",
    );
  }
  return [
    ...new Set(
      header
        .split(",")
        .map((scope) => scope.trim())
        .filter(Boolean),
    ),
  ].sort();
}
