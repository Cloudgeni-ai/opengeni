import {
  realtimeModelCapabilities,
  resolveOpenAiLiveModel,
  type OpenAiLiveRegion,
  type Settings,
} from "@opengeni/config";
import {
  resolveRealtimeVoiceSettings,
  type CodexRealtimeWebrtcRequest,
  type SessionRealtimeModel,
} from "@opengeni/contracts";
import {
  getOrganizationModelDefaults,
  getWorkspaceOpenAiLiveConnection,
  getWorkspaceSettings,
  loadWorkspaceProviderApiKey,
  type Database,
} from "@opengeni/db";
import { CodexRealtimeBrokerError, openGeniRealtimeInstructions } from "./codex-realtime";
import {
  createGptLiveWebrtcSession,
  gptLiveSessionConfig,
  openAiLiveEndpointProfile,
} from "./gpt-live";
import { gptLiveVoiceProvider, resolveRealtimeVoice } from "./realtime-websocket";
import {
  loadSessionRealtimeContext,
  realtimeInstructionsWithPriorConversation,
} from "./session-realtime-context";

/** Whether the deployment's own OpenAI key for GPT-Live is configured. */
export function deploymentOpenAiLiveConfigured(settings: Settings): boolean {
  return Boolean(settings.openaiLiveApiKey?.trim());
}

/**
 * The OpenAI key and region a GPT-Live call uses: the deployment's (billed in
 * credits) or the workspace's own connection. Never logged or returned.
 */
export async function openAiLiveCredential(
  db: Database,
  settings: Settings,
  input: { workspaceId: string; model: SessionRealtimeModel },
): Promise<{ apiKey: string; region: OpenAiLiveRegion } | null> {
  const model = resolveOpenAiLiveModel(input.model);
  if (!model) return null;
  if (model.funding === "deployment") {
    const apiKey = settings.openaiLiveApiKey?.trim();
    return apiKey ? { apiKey, region: settings.openaiLiveRegion } : null;
  }
  const [connection, apiKey] = await Promise.all([
    getWorkspaceOpenAiLiveConnection(db, input.workspaceId),
    loadWorkspaceProviderApiKey(db, settings, input.workspaceId, "openai_live"),
  ]);
  return connection && apiKey?.trim() ? { apiKey: apiKey.trim(), region: connection.region } : null;
}

/**
 * Server-authenticated SDP exchange for GPT-Live on the OpenAI API (US or
 * EU host). The voice and reply timing come from the workspace's saved voice
 * settings for the model; the client's Codex voice names do not apply here.
 */
export function buildSessionOpenAiLiveBroker(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string; sessionId: string },
  model: SessionRealtimeModel,
  fetchImpl?: typeof fetch,
) {
  return async (input: {
    request: Pick<CodexRealtimeWebrtcRequest, "sdp" | "voice">;
    signal?: AbortSignal | undefined;
  }) => {
    const upstream = resolveOpenAiLiveModel(model);
    if (!upstream) {
      throw new CodexRealtimeBrokerError("invalid_request", "Not a GPT-Live model");
    }
    if (input.request.voice) {
      throw new CodexRealtimeBrokerError(
        "invalid_request",
        "GPT-Live voice is chosen in the workspace voice settings",
      );
    }
    const [credential, context, workspaceSettings, organizationDefaults] = await Promise.all([
      openAiLiveCredential(db, settings, { workspaceId: scope.workspaceId, model }),
      loadSessionRealtimeContext(db, scope),
      getWorkspaceSettings(db, scope.workspaceId),
      getOrganizationModelDefaults(db, scope.accountId),
    ]);
    if (!credential) {
      throw new CodexRealtimeBrokerError(
        "credential_unavailable",
        "GPT-Live is not connected for this workspace",
      );
    }
    const voice = resolveRealtimeVoice({
      provider: gptLiveVoiceProvider,
      model,
      connection: undefined,
      workspace: resolveRealtimeVoiceSettings(workspaceSettings, organizationDefaults, model),
      personLanguage: undefined,
    });
    const profile = openAiLiveEndpointProfile({
      apiKey: credential.apiKey,
      region: credential.region,
      model: upstream.upstreamModelId,
      capabilities: realtimeModelCapabilities(model),
    });
    const { sdp } = await createGptLiveWebrtcSession({
      profile,
      session: gptLiveSessionConfig(profile, {
        instructions: realtimeInstructionsWithPriorConversation(
          openGeniRealtimeInstructions({ agent: context.agent }),
          context.initialItems,
        ),
        voice: voice.voice,
        speechEagerness: voice.turnEagerness,
        standbyIdleSeconds: settings.openaiLiveStandbyIdleSeconds,
      }),
      sdp: input.request.sdp,
      signal: input.signal,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    return { sdp, version: "v3" as const, model };
  };
}
