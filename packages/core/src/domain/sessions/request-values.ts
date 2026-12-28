import type {
  PersonalResourceAttachmentIntent,
  SessionPromptDelivery,
  SessionToolPolicy,
  SteerSessionMessageDelivery,
  ToolRef,
} from "@opengeni/contracts";
import { SessionRepositoryRemovedError } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import type { AccessGrantAuthorization } from "../../access";
import { requireVerifiedOwningUser } from "../../application/session-tenancy";
import type { ApiRouteDeps } from "../../dependencies";

/** Every delivery a message admission accepts (Send, Steer and the Steer route's). */
export type MessageDelivery = SessionPromptDelivery | SteerSessionMessageDelivery;

export function withoutExcludedMcpServers(
  tools: ToolRef[],
  excludedIds: readonly string[] = [],
): ToolRef[] {
  const excluded = new Set(excludedIds);
  return tools.filter((tool) => tool.id === "opengeni" || !excluded.has(tool.id));
}

export function defaultPolicyExclusions(
  ids: readonly string[] = [],
): Pick<SessionToolPolicy, "excludedMcpServerIds"> {
  const sorted = [...new Set(ids)].filter((id) => id !== "opengeni").sort();
  if (sorted.length > 64 || sorted.some((id) => id.length > 200 || !/^[A-Za-z0-9_-]+$/.test(id))) {
    throw new HTTPException(422, {
      message: "connector exclusions must contain at most 64 valid MCP server IDs",
    });
  }
  return sorted.length ? { excludedMcpServerIds: sorted } : {};
}

export async function requireAtomicPersonalResourceAttachment(
  deps: Pick<ApiRouteDeps, "db">,
  authorization: AccessGrantAuthorization | undefined,
  workspaceId: string,
  intent: PersonalResourceAttachmentIntent | undefined,
  existingSession: boolean,
): Promise<void> {
  if (!intent) return;
  if (!authorization) {
    throw new HTTPException(403, {
      message: "Personal resources require the owning managed-human session.",
    });
  }
  try {
    requireVerifiedOwningUser(authorization, workspaceId);
  } catch (error) {
    throw new HTTPException(403, {
      message: "Personal resources require the owning managed-human session.",
      cause: error,
    });
  }
  if (existingSession && intent.expectedAuthorityEpoch === undefined) {
    throw new HTTPException(422, {
      message: "Personal-resource attachment requires expectedAuthorityEpoch.",
    });
  }
}

/**
 * A person removed the repository from the chat; an agent cannot attach it
 * again (to the chat or to a child it creates). Other errors pass through.
 */
export function repositoryRemovedHttpError(error: unknown): unknown {
  return error instanceof SessionRepositoryRemovedError
    ? new HTTPException(403, { message: error.message, cause: error })
    : error;
}
