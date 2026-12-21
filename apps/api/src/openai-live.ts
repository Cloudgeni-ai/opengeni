import {
  realtimeModelCapabilities,
  resolveFirstPartyDelegationVerificationSecrets,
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
  type GptLiveEndpointProfile,
} from "./gpt-live";
import {
  gptLiveConnectionsUrl,
  instantConnectTicketCodec,
  prepareInstantConnectTicket,
  redeemInstantConnectTicket,
} from "./gpt-live-instant-connect";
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
 * Where a GPT-Live call on the OpenAI API goes and the session it starts
 * with: the session agent's instructions and conversation, and the
 * workspace's saved voice settings for the model. Built the same way when a
 * connection is prepared in advance and when a call starts, so a prepared
 * connection is used only while it still matches.
 */
export async function openAiLiveCall(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string; sessionId: string },
  model: SessionRealtimeModel,
): Promise<{ profile: GptLiveEndpointProfile; session: Record<string, unknown> }> {
  const upstream = resolveOpenAiLiveModel(model);
  if (!upstream) {
    throw new CodexRealtimeBrokerError("invalid_request", "Not a GPT-Live model");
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
  return {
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
  };
}

export type OpenAiLiveScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  /** The caller; a prepared connection is redeemable only by whoever prepared it. */
  subjectId: string;
};

function ticketCodec(
  settings: Settings,
  scope: OpenAiLiveScope,
  model: SessionRealtimeModel,
  profile: GptLiveEndpointProfile,
) {
  const secrets = resolveFirstPartyDelegationVerificationSecrets(settings);
  if (secrets.length === 0) return null;
  return instantConnectTicketCodec(secrets, { ...scope, model, url: profile.url });
}

/**
 * Prepare (or refresh) a GPT-Live connection for a call the caller is likely
 * to start (OpenAI Instant Connect). Nothing starts or bills: the provider's
 * answer is sealed into the returned ticket, which only the call's own
 * negotiation opens. Throws `invalid_request` on a route without Instant
 * Connect, so the caller starts calls the usual way.
 */
export async function prepareSessionOpenAiLiveConnection(
  db: Database,
  settings: Settings,
  scope: OpenAiLiveScope,
  input: {
    model: SessionRealtimeModel;
    sdp: string;
    dataChannelId?: number | undefined;
    ticket?: string | undefined;
    signal?: AbortSignal | undefined;
    fetch?: typeof fetch;
  },
): Promise<{ ticket: string; expiresAt: Date }> {
  const { profile, session } = await openAiLiveCall(db, settings, scope, input.model);
  const codec = ticketCodec(settings, scope, input.model, profile);
  if (!codec || !gptLiveConnectionsUrl(profile)) {
    throw new CodexRealtimeBrokerError(
      "invalid_request",
      "This voice model cannot prepare a connection in advance",
    );
  }
  return prepareInstantConnectTicket({
    codec,
    profile,
    session,
    sdp: input.sdp,
    dataChannelId: input.dataChannelId,
    ticket: input.ticket,
    signal: input.signal,
    ...(input.fetch ? { fetch: input.fetch } : {}),
  });
}

/**
 * Server-authenticated SDP exchange for GPT-Live on the OpenAI API (US or
 * EU host). The voice and reply timing come from the workspace's saved voice
 * settings for the model; the client's Codex voice names do not apply here.
 * With a connection ticket for this same offer, caller, session and
 * configuration, it answers with the prepared connection and makes no
 * provider request; otherwise it negotiates as usual.
 */
export function buildSessionOpenAiLiveBroker(
  db: Database,
  settings: Settings,
  scope: OpenAiLiveScope,
  model: SessionRealtimeModel,
  fetchImpl?: typeof fetch,
  options: {
    now?: () => number;
    /** What became of a presented connection ticket (for the ticket metric). */
    onTicket?: (outcome: "used" | "used_after_refresh" | "not_used") => void;
  } = {},
) {
  return async (input: {
    request: Pick<
      CodexRealtimeWebrtcRequest,
      "sdp" | "voice" | "dataChannelId" | "connectionTicket"
    >;
    signal?: AbortSignal | undefined;
  }) => {
    if (input.request.voice) {
      throw new CodexRealtimeBrokerError(
        "invalid_request",
        "GPT-Live voice is chosen in the workspace voice settings",
      );
    }
    const { profile, session } = await openAiLiveCall(db, settings, scope, model);
    const dataChannelId = input.request.dataChannelId;
    if (input.request.connectionTicket) {
      const prepared = await redeemInstantConnectTicket({
        codec: ticketCodec(settings, scope, model, profile),
        ticket: input.request.connectionTicket,
        profile,
        session,
        sdp: input.request.sdp,
        dataChannelId,
        now: options.now?.() ?? Date.now(),
        signal: input.signal,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      options.onTicket?.(
        prepared ? (prepared.refreshed ? "used_after_refresh" : "used") : "not_used",
      );
      if (prepared) {
        return { sdp: prepared.answer, version: "v3" as const, model, preparedConnection: true };
      }
      // Expired, for another offer, or not refreshable: the same offer
      // negotiates a fresh session. The unused prepared connection expires on
      // its own, never activated.
    }
    const { sdp } = await createGptLiveWebrtcSession({
      profile,
      session,
      sdp: input.request.sdp,
      dataChannelId,
      signal: input.signal,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    return { sdp, version: "v3" as const, model };
  };
}
