import {
  azureLiveAuth,
  azureLiveRoute,
  realtimeModelCapabilities,
  type AzureLiveRealtimeModelId,
  type Settings,
} from "@opengeni/config";
import type { CodexRealtimeWebrtcRequest } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import {
  AzureEntraTokenError,
  sharedAzureEntraAccessTokenSource,
  type AzureEntraAccessTokenSource,
} from "@opengeni/network/azure-entra";
import { CodexRealtimeBrokerError, openGeniRealtimeInstructions } from "./codex-realtime";
import {
  azureLiveEndpointProfile,
  createGptLiveWebrtcSession,
  gptLiveSessionConfig,
} from "./gpt-live";
import {
  loadSessionRealtimeContext,
  OPENAI_VOICE_INSTRUCTIONS_MAX_TOKENS,
  realtimeInstructionsWithinLimit,
  type SessionRealtimeContext,
} from "./session-realtime-context";

const ACCESS_TOKEN_TIMEOUT_MILLISECONDS = 20_000;
/** The log drops a failure message that has a comma or is longer than this. */
const LOGGED_FAILURE_MESSAGE_LENGTH = 160;

/**
 * An access token for the deployment's Azure voice resource. The caller sees
 * only that voice couldn't start; the cause, which names Entra's error code
 * and never a credential, is for the operator's log.
 */
async function azureLiveAccessToken(
  tokenSource: AzureEntraAccessTokenSource,
  callerSignal: AbortSignal | undefined,
): Promise<string> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(ACCESS_TOKEN_TIMEOUT_MILLISECONDS),
    ...(callerSignal ? [callerSignal] : []),
  ]);
  const stopped = Promise.withResolvers<never>();
  const stop = () =>
    stopped.reject(
      new CodexRealtimeBrokerError("timeout", "Hosted voice connection could not be established"),
    );
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  try {
    // The token request is shared with other calls, so stopping only leaves it.
    return await Promise.race([stopped.promise, tokenSource()]);
  } catch (error) {
    if (error instanceof CodexRealtimeBrokerError) throw error;
    const entra = error instanceof AzureEntraTokenError ? error : null;
    const temporary = entra?.reason === "network" || entra?.reason === "unavailable";
    throw new CodexRealtimeBrokerError(
      // The person has no connection of their own to check here, so a refusal
      // reads like a refused key: the service can't be reached.
      temporary ? "network_error" : "provider_error",
      "Hosted voice connection could not be established",
      null,
      entra
        ? {
            message: entra.message.replaceAll(",", "").slice(0, LOGGED_FAILURE_MESSAGE_LENGTH),
            diagnostics: { stage: "request" },
          }
        : undefined,
    );
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Server-authenticated SDP exchange. Never returns provider credentials. */
export async function brokerAzureLive(input: {
  settings: Settings;
  model: AzureLiveRealtimeModelId;
  request: Pick<CodexRealtimeWebrtcRequest, "sdp" | "voice">;
  context: SessionRealtimeContext;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
  /** Test seam; otherwise the deployment identity's shared token source. */
  tokenSource?: AzureEntraAccessTokenSource;
}) {
  const auth = azureLiveAuth(input.settings);
  const { endpoint, deployment } = azureLiveRoute(input.settings, input.model);
  if (!auth || !endpoint || !deployment)
    throw new CodexRealtimeBrokerError(
      "credential_unavailable",
      "Hosted GPT Live is not configured",
    );
  // Azure voice names differ from the connected-subscription voice vocabulary.
  if (input.request.voice)
    throw new CodexRealtimeBrokerError(
      "invalid_request",
      "Hosted voice is selected by deployment configuration",
    );
  // Azure serves the same models; its own limit is not documented or measured.
  const instructions = await realtimeInstructionsWithinLimit(
    openGeniRealtimeInstructions({ agent: input.context.agent }),
    input.context,
    OPENAI_VOICE_INSTRUCTIONS_MAX_TOKENS,
  );
  const connect = async (credential: { apiKey: string } | { accessToken: string }) => {
    const profile = azureLiveEndpointProfile({
      endpoint,
      auth: credential,
      deployment,
      capabilities: realtimeModelCapabilities(input.model),
    });
    const { sdp } = await createGptLiveWebrtcSession({
      profile,
      session: gptLiveSessionConfig(profile, {
        instructions,
        voice: input.settings.azureLiveVoice,
      }),
      sdp: input.request.sdp,
      signal: input.signal,
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });
    return { sdp, version: "v3" as const, model: input.model };
  };
  if (auth.kind === "api_key") return await connect({ apiKey: auth.apiKey });
  const tokenSource = input.tokenSource ?? sharedAzureEntraAccessTokenSource(auth.credential);
  const accessToken = await azureLiveAccessToken(tokenSource, input.signal);
  try {
    return await connect({ accessToken });
  } catch (error) {
    if (!(error instanceof CodexRealtimeBrokerError) || error.providerStatus !== 401) throw error;
    // Azure refused the cached token, so no session was created: one more try
    // with a new token is safe.
    tokenSource.discard(accessToken);
    return await connect({ accessToken: await azureLiveAccessToken(tokenSource, input.signal) });
  }
}

export function buildSessionAzureLiveBroker(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string; sessionId: string },
  model: AzureLiveRealtimeModelId,
  fetchImpl?: typeof fetch,
) {
  return async (input: {
    request: Pick<CodexRealtimeWebrtcRequest, "sdp" | "voice">;
    signal?: AbortSignal | undefined;
  }) => {
    return brokerAzureLive({
      settings,
      model,
      ...input,
      context: await loadSessionRealtimeContext(db, scope),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  };
}
