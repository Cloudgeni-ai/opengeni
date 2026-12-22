import type { Settings } from "@opengeni/config";
import { openGeniSlackBotMetadata, requireOpenGeniSlackBotConnection } from "@opengeni/core";
import { type Database, sharedOrganizationSlackBots } from "@opengeni/db";
import type { SlackProviderAuthorization } from "./api";
import { OpenGeniSlackBotClient } from "./client";
import type { resolveSlackBotConnectionForTool } from "./installation";

export function createOpenGeniSlackBotClient(
  deps: {
    db: Database;
    settings: Settings;
    slackFetch?: typeof fetch;
    authorizeProviderRequest?: SlackProviderAuthorization;
    authorizeBotMutation?: () => Promise<void>;
  },
  resolved: Awaited<ReturnType<typeof resolveSlackBotConnectionForTool>>,
): OpenGeniSlackBotClient {
  return new OpenGeniSlackBotClient(
    deps.db,
    deps.settings,
    resolved.connection,
    resolved.metadata,
    resolved.context,
    deps.slackFetch,
    deps.authorizeProviderRequest,
    async (method) => {
      if (method === "chat.postMessage") await deps.authorizeBotMutation?.();
      if (
        resolved.authorizeOrganizationAccess &&
        (await resolved.authorizeOrganizationAccess()) === false
      )
        return false;
      return true;
    },
  );
}

export async function createOpenGeniSlackBotInteractionClient(
  deps: {
    db: Database;
    settings: Settings;
    slackFetch?: typeof fetch;
    authorizeProviderRequest?: SlackProviderAuthorization;
  },
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    subjectId: string;
    sessionId?: string | null;
  },
): Promise<OpenGeniSlackBotClient> {
  const connection = await requireOpenGeniSlackBotConnection(
    deps.db,
    input.workspaceId,
    input.connectionId,
  );
  if (connection.accountId !== input.accountId) {
    throw new Error("Opengeni Slack bot connection tenant mismatch");
  }
  const metadata = openGeniSlackBotMetadata(connection.metadata);
  if (!metadata) throw new Error("Opengeni Slack bot connection metadata is invalid");
  return new OpenGeniSlackBotClient(
    deps.db,
    deps.settings,
    connection,
    metadata,
    {
      accountId: input.accountId,
      workspaceId: connection.workspaceId,
      subjectId: input.subjectId,
      sessionId: input.sessionId ?? null,
      scheduledTaskId: null,
    },
    deps.slackFetch,
    deps.authorizeProviderRequest,
    async () => {
      if (
        connection.workspaceId !== input.workspaceId &&
        !(await sharedOrganizationSlackBots(deps.db, input)).some(
          (share) =>
            share.connectionId === connection.id &&
            share.homeWorkspaceId === connection.workspaceId &&
            share.generation === Number(connection.metadata.organizationSharingGeneration) &&
            share.connectionVersion === connection.version,
        )
      )
        return false;
      return true;
    },
  );
}
