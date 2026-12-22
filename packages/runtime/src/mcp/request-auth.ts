import {
  type Settings,
  firstPartyMcpInternalWorkspaceUrl,
  resolveFirstPartyDelegationSecret,
} from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  signDelegatedAccessToken,
} from "@opengeni/contracts";
import { createMcpTransportLogger } from "../mcp-transport-logger";
import type { PrepareToolsOptions } from "../tools/prepare-tools-options";
import { fetchInputForAttempt, withConnectionHeaders } from "./auth-needed";
import type { FetchLike } from "./connection-credentials";
import { isCodexAppsMcpServer, isFirstPartyMcpServer } from "./server-identity";
import { mcpErrorFields } from "./setup-errors";

export function mcpTransportLogger(serverId: string, cancelled: () => boolean) {
  return createMcpTransportLogger(serverId, mcpErrorFields, cancelled);
}

export async function mcpServerRequestInit(
  settings: Settings,
  config: Settings["mcpServers"][number],
): Promise<{ requestInit: { headers: Record<string, string> } } | {}> {
  // codex_apps auth is applied by codexAppsAuthFetch on every request. Never
  // allow a static header to become an alternate credential source.
  if (isCodexAppsMcpServer(config)) {
    return {};
  }
  if (isFirstPartyMcpServer(settings, config)) {
    return await firstPartyMcpRequestInit(settings, config);
  }
  // Third-party MCP servers get their configured credential headers (for
  // example workspace-enabled capability MCP credentials) and nothing else —
  // never Opengeni's own access key or delegated tokens.
  if (config.headers && Object.keys(config.headers).length > 0) {
    return { requestInit: { headers: { ...config.headers } } };
  }
  return {};
}

async function firstPartyMcpRequestInit(
  settings: Settings,
  config: Settings["mcpServers"][number],
): Promise<{ requestInit: { headers: Record<string, string> } } | {}> {
  if (!isFirstPartyMcpServer(settings, config)) {
    return {};
  }
  const headers: Record<string, string> = {};
  if (settings.authRequired && settings.accessKey) {
    headers["x-opengeni-access-key"] = settings.accessKey;
  }
  // The delegated bearer is deliberately NOT baked here. It is re-signed PER
  // REQUEST by firstPartyAuthFetch (wired in prepareAgentTools) so a turn or
  // persistent MCP connection that outlives the token's 1h TTL never sends a
  // stale bearer — an expired first-party bearer 401s ("authentication
  // required"), and because the first-party server is REQUIRED that killed the
  // turn on any run past ~1h. This function keeps only NON-expiring static
  // headers (the access key); the per-request fetch wrapper is the single source
  // of truth for the ever-refreshed Authorization header.
  if (Object.keys(headers).length === 0) {
    return {};
  }
  return {
    requestInit: {
      headers,
    },
  };
}

// Sign a FRESH first-party delegated bearer for a single request. Returns null
// when the run lacks the inputs to mint one (no delegation secret / account /
// workspace), in which case the request proceeds with whatever static headers
// requestInit already set. The 1h TTL is safe precisely because this runs per
// request: the token on the wire is always seconds old, never near expiry.
async function signFirstPartyDelegatedBearer(
  settings: Settings,
  options: PrepareToolsOptions,
): Promise<string | null> {
  const delegationSecret = resolveFirstPartyDelegationSecret(settings);
  if (!delegationSecret || !options.accountId || !options.workspaceId) {
    return null;
  }
  const attemptClaims = [
    options.sessionId,
    options.turnId,
    options.attemptId,
    options.executionGeneration,
  ];
  const hasAnyAttemptClaim = attemptClaims.some((claim) => claim !== undefined);
  const hasExactAttemptClaims = attemptClaims.every((claim) => claim !== undefined);
  if (hasAnyAttemptClaim && !hasExactAttemptClaims) {
    return null;
  }
  const depthClaims = [options.nestedAgentDepth, options.effectiveMaxNestedAgentDepth];
  const hasAnyDepthClaim = depthClaims.some((claim) => claim !== undefined);
  const hasExactDepthClaims = depthClaims.every((claim) => claim !== undefined);
  if (hasAnyDepthClaim && (!hasExactDepthClaims || !hasExactAttemptClaims)) {
    return null;
  }
  return await signDelegatedAccessToken(delegationSecret, {
    accountId: options.accountId,
    workspaceId: options.workspaceId,
    subjectId: options.subjectId ?? "worker:first-party-mcp",
    ...(options.subjectLabel ? { subjectLabel: options.subjectLabel } : {}),
    ...(options.credentialRestriction
      ? { credentialRestriction: options.credentialRestriction }
      : {}),
    permissions: options.firstPartyPermissions ?? [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
    principalKind: hasExactAttemptClaims ? "agent_attempt" : "service",
    firstPartyMcpTools: options.firstPartyTools ?? [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
    ...(hasExactDepthClaims
      ? {
          nestedAgentDepth: options.nestedAgentDepth!,
          effectiveMaxNestedAgentDepth: options.effectiveMaxNestedAgentDepth!,
        }
      : {}),
    ...(hasExactAttemptClaims
      ? {
          sessionId: options.sessionId!,
          turnId: options.turnId!,
          attemptId: options.attemptId!,
          executionGeneration: options.executionGeneration!,
        }
      : {}),
    exp: Math.floor(Date.now() / 1000) + 60 * 60,
  });
}

// Per-request auth for the FIRST-PARTY MCP server: re-sign the delegated bearer
// on EVERY request (connect/initialize, every tools/list re-list, every
// tools/call) and set it as the Authorization header, so a turn or connection
// outliving the 1h token TTL never sends an expired bearer. This is the fix for
// the prod grind where a >1h turn's next re-list/tool-call 401'd on the stale
// first-party bearer and — the first-party server being required — failed the
// whole turn. Scoped STRICTLY to the token WE mint; external OAuth (connectionRef
// servers) go through connectionBrokerFetch and are untouched.
export function firstPartyAuthFetch(
  baseFetch: FetchLike,
  settings: Settings,
  options: PrepareToolsOptions,
): FetchLike {
  return async (input, init) => {
    const bearer = await signFirstPartyDelegatedBearer(settings, options);
    if (!bearer) {
      return await baseFetch(input, init);
    }
    return await baseFetch(
      fetchInputForAttempt(input),
      withConnectionHeaders(input, init, { authorization: `Bearer ${bearer}` }),
    );
  };
}

export function firstPartyMcpServerUrlForRun(
  settings: Settings,
  config: Settings["mcpServers"][number],
  workspaceId: string | undefined,
): string | null {
  if (!workspaceId || !["opengeni", "files", "docs"].includes(config.id)) {
    return null;
  }
  if (!isFirstPartyMcpServer(settings, config)) {
    return null;
  }
  const rawBase = firstPartyMcpInternalWorkspaceUrl(settings, workspaceId);
  const url = new URL(rawBase);
  if (config.id === "docs" || config.id === "files") {
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${config.id}`;
  }
  return url.toString();
}
