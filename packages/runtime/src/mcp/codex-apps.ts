import {
  CODEX_APPS_MCP_SERVER_ID,
  CODEX_APPS_MCP_URL,
  CODEX_ORIGINATOR,
  isCodexAppsCredentialUnavailable,
} from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import type { ToolAuthNeededPayload } from "@opengeni/contracts";
import { type McpRequestReplayInfo, mcpRequestReplayInfo } from "../mcp-network";
import type { PrepareToolsOptions } from "../tools/prepare-tools-options";
import { fetchInputForAttempt, publishAuthNeeded, withConnectionHeaders } from "./auth-needed";
import type { FetchLike } from "./connection-credentials";

/**
 * Resolve explicit Apps authentication for each MCP request; no inference fallback.
 *
 * Apps is discovered on every turn (`cacheToolsList: false`), so setup traffic
 * (initialize, tools/list) never publishes an authorization card: a broken
 * designation would otherwise post a new card on every turn that selects Apps.
 * Only a tool call that needs Apps publishes, at most once per prepared tool
 * environment (one turn attempt).
 */
export function codexAppsAuthFetch(
  baseFetch: FetchLike,
  settings: Settings,
  options: PrepareToolsOptions,
): FetchLike {
  let authNeededPublished = false;
  let authNeededPublishing: Promise<boolean> | null = null;
  const publishForToolCall = async (
    request: McpRequestReplayInfo,
    reason: ToolAuthNeededPayload["reason"],
  ): Promise<void> => {
    if (!request.toolName || authNeededPublished) return;
    if (authNeededPublishing) {
      await authNeededPublishing;
      return;
    }
    // Only a delivered card counts; a failed publish lets a later call retry.
    authNeededPublishing = publishCodexAppsAuthNeeded(options, request, reason);
    try {
      authNeededPublished = await authNeededPublishing;
    } finally {
      authNeededPublishing = null;
    }
  };
  return async (input, init) => {
    const request = await mcpRequestReplayInfo(input, init);
    const auth = options.codexAppsAuth;
    if (!auth) {
      await publishForToolCall(request, "missing_connection");
      throw new Error("Codex Apps has no explicit workspace designation");
    }
    let dispatched = false;
    const dispatch = async (token: { accessToken: string; chatgptAccountId: string | null }) => {
      if (dispatched) throw new Error("Codex Apps physical request callback cannot be reused");
      const headers: Record<string, string> = {
        authorization: `Bearer ${token.accessToken}`,
        originator: CODEX_ORIGINATOR,
        "user-agent": `${CODEX_ORIGINATOR}/${auth.clientVersion}`,
        version: auth.clientVersion,
      };
      if (token.chatgptAccountId) headers["chatgpt-account-id"] = token.chatgptAccountId;
      if (settings.codexProductSku) headers["X-OpenAI-Product-Sku"] = settings.codexProductSku;
      dispatched = true;
      const requestInit = withConnectionHeaders(input, init, headers);
      return await baseFetch(
        fetchInputForAttempt(input),
        auth.withRequest ? { ...requestInit, redirect: "error" } : requestInit,
      );
    };
    let response: Response;
    try {
      response = auth.withRequest
        ? await auth.withRequest(dispatch, {
            signal:
              init?.signal !== undefined
                ? init.signal
                : input instanceof Request
                  ? input.signal
                  : undefined,
          })
        : await dispatch(await auth.withAuthorization(async (snapshot) => snapshot));
    } catch (error) {
      // Provider/transport failures aren't credential resolution failures.
      // No replay: the request-aware seam retains unknown request custody.
      if (!dispatched) await publishForToolCall(request, codexAppsAuthFailureReason(error));
      throw error;
    }
    if (response.status === 401 || response.status === 403) {
      await publishForToolCall(request, response.status === 403 ? "insufficient_scope" : "expired");
    }
    return response;
  };
}

/** The designation being unusable is not a refresh failure. */
function codexAppsAuthFailureReason(error: unknown): ToolAuthNeededPayload["reason"] {
  return isCodexAppsCredentialUnavailable(error)
    ? "designated_credential_unavailable"
    : "refresh_failed";
}

async function publishCodexAppsAuthNeeded(
  options: PrepareToolsOptions,
  request: McpRequestReplayInfo,
  reason: ToolAuthNeededPayload["reason"],
): Promise<boolean> {
  return await publishAuthNeeded(options, {
    serverId: CODEX_APPS_MCP_SERVER_ID,
    toolName: request.toolName ?? null,
    providerDomain: new URL(CODEX_APPS_MCP_URL).hostname,
    provider: "codex_apps",
    reason,
    ...(options.subjectId ? { subjectId: options.subjectId } : {}),
  });
}
