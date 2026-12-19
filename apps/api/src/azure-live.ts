import { realtimeModelCapabilities, type Settings } from "@opengeni/config";
import type { CodexRealtimeWebrtcRequest } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { CodexRealtimeBrokerError, openGeniRealtimeInstructions } from "./codex-realtime";
import {
  azureLiveEndpointProfile,
  createGptLiveWebrtcSession,
  gptLiveSessionConfig,
} from "./gpt-live";
import {
  loadSessionRealtimeContext,
  realtimeInstructionsWithPriorConversation,
  type SessionRealtimeContext,
} from "./session-realtime-context";

export const AZURE_LIVE_MODEL_ID = "opengeni-azure/gpt-live-1" as const;
export function azureLiveConfigured(settings: Settings): boolean {
  return Boolean(settings.azureLiveEndpoint && settings.azureLiveApiKey?.trim());
}

/** Server-authenticated SDP exchange. Never returns provider credentials. */
export async function brokerAzureLive(input: {
  settings: Settings;
  request: Pick<CodexRealtimeWebrtcRequest, "sdp" | "voice">;
  context: SessionRealtimeContext;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
}) {
  if (!azureLiveConfigured(input.settings))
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
  const instructions = realtimeInstructionsWithPriorConversation(
    openGeniRealtimeInstructions({ agent: input.context.agent }),
    input.context.initialItems,
  );
  const profile = azureLiveEndpointProfile({
    endpoint: input.settings.azureLiveEndpoint!,
    apiKey: input.settings.azureLiveApiKey!,
    deployment: input.settings.azureLiveDeployment,
    capabilities: realtimeModelCapabilities(AZURE_LIVE_MODEL_ID),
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
  return { sdp, version: "v3" as const, model: AZURE_LIVE_MODEL_ID };
}

export function buildSessionAzureLiveBroker(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string; sessionId: string },
  fetchImpl?: typeof fetch,
) {
  return async (input: {
    request: Pick<CodexRealtimeWebrtcRequest, "sdp" | "voice">;
    signal?: AbortSignal | undefined;
  }) => {
    return brokerAzureLive({
      settings,
      ...input,
      context: await loadSessionRealtimeContext(db, scope),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  };
}
