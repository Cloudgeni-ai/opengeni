import type { AttemptToolDefinition, AttemptToolScope } from "@opengeni/codemode";
import {
  type Settings,
  firstPartyMcpInternalWorkspaceUrl,
  resolveFirstPartyDelegationSecret,
} from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  INTERACTION_ACTION_DEADLINE_MAX_MS,
  OPENGENI_BROWSER_EXTENSION_URL,
  signDelegatedAccessToken,
} from "@opengeni/contracts";
import { OpenGeniClient } from "@opengeni/sdk";
import { createInteractionAttemptToolDefinitions } from "../interaction-tools";
import { guardedMcpFetch } from "../mcp-network";
import type { CreateInteractionAttemptToolsInput } from "./context";

export type CreateFirstPartyInteractionAttemptToolsInput = Omit<
  CreateInteractionAttemptToolsInput,
  "transport" | "workspaceId" | "sessionId"
> & {
  settings: Settings;
  scope: AttemptToolScope;
  subjectId?: string;
  subjectLabel?: string;
  credentialRestriction?: "developer_setup";
  fetch?: typeof globalThis.fetch;
};

/**
 * The API answers an action request only once the action or batch finished,
 * which may take up to its own deadline (at most
 * INTERACTION_ACTION_DEADLINE_MAX_MS). Bun's fetch otherwise ends a request
 * whose connection stays silent for five minutes, so allow that whole bound.
 */
const FIRST_PARTY_INTERACTION_IDLE_TIMEOUT_MS = INTERACTION_ACTION_DEADLINE_MAX_MS + 60_000;

/**
 * Construct the canonical Browser/Computer attempt definitions against the
 * ordinary Opengeni control plane. MCP/Codemode never receive controller keys,
 * raw CDP, or provider credentials; every call re-signs exact attempt authority.
 */
export function createFirstPartyInteractionAttemptToolDefinitions(
  input: CreateFirstPartyInteractionAttemptToolsInput,
): AttemptToolDefinition[] {
  const client = firstPartyInteractionClient(input);
  if (!client) return [];
  return createInteractionAttemptToolDefinitions({
    transport: client,
    workspaceId: input.scope.workspaceId,
    sessionId: input.scope.sessionId,
    browserExtension: {
      name: input.settings.browserExtensionName,
      installUrl: input.settings.browserExtensionInstallUrl ?? OPENGENI_BROWSER_EXTENSION_URL,
    },
    ephemeralBrowserContexts: input.settings.experimentalBrowserContextPoolEnabled,
    selectedTools: input.selectedTools ?? DEFAULT_FIRST_PARTY_MCP_TOOLS,
    permissions: input.permissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
    ...(input.interventionResume ? { interventionResume: input.interventionResume } : {}),
    ...(input.postSetupCard ? { postSetupCard: input.postSetupCard } : {}),
    ...(input.postCardRequired ? { postCardRequired: input.postCardRequired } : {}),
  });
}

/** The attempt's own API client, signed with exactly its delegated authority. */
export function firstPartyInteractionClient(
  input: CreateFirstPartyInteractionAttemptToolsInput,
): OpenGeniClient | null {
  const secret = resolveFirstPartyDelegationSecret(input.settings);
  if (!secret) return null;
  const selectedTools = input.selectedTools ?? DEFAULT_FIRST_PARTY_MCP_TOOLS;
  const permissions = input.permissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS;
  const baseUrl = firstPartyApiBaseUrl(input.settings, input.scope.workspaceId);
  const rawFetch =
    input.fetch ??
    (async (request: string | URL | Request, init?: RequestInit) =>
      await globalThis.fetch(request, {
        ...init,
        timeout: FIRST_PARTY_INTERACTION_IDLE_TIMEOUT_MS,
      } as RequestInit));
  const guarded = guardedMcpFetch(
    { ...input.settings, integrationsAllowPrivateNetworkTargets: true },
    rawFetch,
    {
      requireHttpsOutsideLocalTest: false,
      internalDestination: true,
      ...(process.versions.bun ? { pinResolvedDestination: false } : {}),
    },
  );
  return new OpenGeniClient({
    baseUrl,
    fetch: async (request, init) => {
      const bearer = await signDelegatedAccessToken(secret, {
        accountId: input.scope.accountId,
        workspaceId: input.scope.workspaceId,
        subjectId: input.subjectId ?? "worker:interaction-tools",
        ...(input.subjectLabel ? { subjectLabel: input.subjectLabel } : {}),
        permissions: [...permissions],
        principalKind: "agent_attempt",
        firstPartyMcpTools: [...selectedTools],
        sessionId: input.scope.sessionId,
        turnId: input.scope.turnId,
        attemptId: input.scope.attemptId,
        executionGeneration: input.scope.executionGeneration,
        ...(input.credentialRestriction
          ? { credentialRestriction: input.credentialRestriction }
          : {}),
        exp: Math.floor(Date.now() / 1_000) + 60 * 60,
      });
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${bearer}`);
      return await guarded(request, { ...init, headers });
    },
  });
}

function firstPartyApiBaseUrl(settings: Settings, workspaceId: string): string {
  const url = new URL(firstPartyMcpInternalWorkspaceUrl(settings, workspaceId));
  const suffix = `/v1/workspaces/${workspaceId}/mcp`;
  if (!url.pathname.endsWith(suffix)) {
    throw new Error("First-party MCP URL cannot be projected to the API base URL");
  }
  url.pathname = url.pathname.slice(0, -suffix.length) || "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}
