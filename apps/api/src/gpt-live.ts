import {
  openAiLiveOrigin,
  openAiLiveRouteCapabilities,
  type OpenAiLiveRegion,
  type RealtimeModelCapabilities,
} from "@opengeni/config";
import { readProviderErrorFields } from "@opengeni/codex";
import type { RealtimeTurnEagerness } from "@opengeni/contracts";
import { CodexRealtimeBrokerError } from "./codex-realtime";

/**
 * One GPT-Live session-config builder for every route that speaks the
 * `/live/sessions` wire (OpenAI's API in the US or EU, and Azure). A route
 * differs only in its endpoint profile: where it sends, how it authenticates
 * and the model or deployment name it puts in the session. Optional fields
 * are sent only when the model's capabilities declare them, so a route never
 * sends a field its provider has not been verified to accept.
 */
export type GptLiveEndpointProfile = {
  /** `POST` URL that creates a session. */
  url: string;
  /** Authentication headers. Never logged. */
  headers: Record<string, string>;
  /** The model (OpenAI) or deployment (Azure) the session names. */
  model: string;
  capabilities: RealtimeModelCapabilities;
};

export function openAiLiveEndpointProfile(input: {
  apiKey: string;
  region: OpenAiLiveRegion;
  model: string;
  capabilities: RealtimeModelCapabilities;
}): GptLiveEndpointProfile {
  return {
    url: `${openAiLiveOrigin(input.region)}/v1/live/sessions`,
    headers: { authorization: `Bearer ${input.apiKey}` },
    model: input.model,
    capabilities: openAiLiveRouteCapabilities(input.capabilities, input.region),
  };
}

export function azureLiveEndpointProfile(input: {
  endpoint: string;
  /** The resource's key, or a Microsoft Entra ID access token. */
  auth: { apiKey: string } | { accessToken: string };
  deployment: string;
  capabilities: RealtimeModelCapabilities;
}): GptLiveEndpointProfile {
  return {
    url: `${input.endpoint.replace(/\/+$/, "")}/openai/v1/live/sessions`,
    headers:
      "apiKey" in input.auth
        ? { "api-key": input.auth.apiKey }
        : { authorization: `Bearer ${input.auth.accessToken}` },
    model: input.deployment,
    capabilities: input.capabilities,
  };
}

export type GptLiveSessionOptions = {
  instructions: string;
  /** Output voice; the provider default (marin) when unset. */
  voice?: string | undefined;
  /** How readily the model starts a reply; sent only where the model declares it. */
  speechEagerness?: RealtimeTurnEagerness | undefined;
  /**
   * Pause inference after this many quiet seconds (5-60) and wake on the
   * caller's speech; sent only where the model declares standby.
   */
  standbyIdleSeconds?: number | undefined;
  /**
   * Delay before the automatic acknowledgement of a delegation, in
   * milliseconds (0-800, the provider's limit); sent only where declared.
   */
  acknowledgementDelayMs?: number | undefined;
};

/** The `session` object of a `POST /live/sessions` request with client delegation. */
export function gptLiveSessionConfig(
  profile: Pick<GptLiveEndpointProfile, "model" | "capabilities">,
  options: GptLiveSessionOptions,
): Record<string, unknown> {
  const { capabilities } = profile;
  const standby =
    capabilities.standby &&
    options.standbyIdleSeconds !== undefined &&
    Number.isInteger(options.standbyIdleSeconds) &&
    options.standbyIdleSeconds >= 5 &&
    options.standbyIdleSeconds <= 60;
  const acknowledgementDelay =
    capabilities.acknowledgementDelay &&
    options.acknowledgementDelayMs !== undefined &&
    Number.isInteger(options.acknowledgementDelayMs) &&
    options.acknowledgementDelayMs >= 0 &&
    options.acknowledgementDelayMs <= 800;
  return {
    model: profile.model,
    instructions: options.instructions,
    // Opengeni's session agent does the work: the provider never runs a
    // backend model of its own.
    delegation: {
      type: "client",
      ...(acknowledgementDelay ? { acknowledgement_delay_ms: options.acknowledgementDelayMs } : {}),
    },
    ...(options.voice ? { audio: { output: { voice: options.voice } } } : {}),
    ...(capabilities.speechEagerness && options.speechEagerness
      ? { speech_eagerness: options.speechEagerness }
      : {}),
    ...(standby
      ? { wake_policy: { type: "speech" }, idle_timeout_s: options.standbyIdleSeconds }
      : {}),
  };
}

/** The longest wait passed on; a caller stops trying by itself long before this. */
const MAX_PROVIDER_RETRY_AFTER_SECONDS = 3_600;

/**
 * A provider's `Retry-After` (seconds or an HTTP date) as whole seconds
 * between 1 and an hour, or null when it is absent, invalid or already past.
 */
export function providerRetryAfterSeconds(
  value: string | null,
  now: number = Date.now(),
): number | null {
  const text = value?.trim() ?? "";
  const seconds = /^\d+$/.test(text)
    ? Number(text)
    : // An HTTP date always names the month, so a stray number is never one.
      /[A-Za-z]/.test(text)
      ? Math.ceil((Date.parse(text) - now) / 1_000)
      : Number.NaN;
  return seconds > 0 ? Math.min(seconds, MAX_PROVIDER_RETRY_AFTER_SECONDS) : null;
}

/** The provider read the request and refused what it says; the same request is refused again. */
const PERMANENT_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

const PERMANENT_REFUSAL_MESSAGE =
  "Voice calls don't work in this chat right now. Write here instead, or call from a new chat.";

/**
 * A provider's refusal in our own words. The provider's text could quote the
 * chat, so it is only compared with known reasons, never kept.
 */
function knownRefusalReason(message: string): string | null {
  const limit = /^Instructions must not exceed (\d{1,9}) tokens\.?$/.exec(message.trim())?.[1];
  if (limit) return `Instructions must not exceed ${limit} tokens`;
  if (/\bdisallowed special token\b/.test(message)) {
    return "The request contains a special token the provider disallows";
  }
  return null;
}

/**
 * The error for a refused GPT-Live request. A refusal of what the request says
 * ends the call (`invalid_request`), since a retry sends the same. Not when it
 * is about the transport: every try makes a new offer.
 */
export async function gptLiveRefusal(
  response: Response,
  message: string,
): Promise<CodexRealtimeBrokerError> {
  let known: string | null = null;
  const fields = await readProviderErrorFields(response, (text) => {
    known = knownRefusalReason(text);
  });
  const permanent =
    PERMANENT_REFUSAL_STATUSES.has(response.status) &&
    !/^transport\b/.test(fields.providerErrorParam ?? "");
  return new CodexRealtimeBrokerError(
    response.status === 429 ? "rate_limited" : permanent ? "invalid_request" : "provider_error",
    permanent ? PERMANENT_REFUSAL_MESSAGE : message,
    response.status,
    { message: known ?? message, diagnostics: { stage: "call", ...fields } },
    response.status === 429 ? providerRetryAfterSeconds(response.headers.get("retry-after")) : null,
  );
}

/**
 * Create a GPT-Live WebRTC session and return the provider's SDP answer.
 * Errors never carry the request, its headers or the provider body.
 */
export async function createGptLiveWebrtcSession(input: {
  profile: GptLiveEndpointProfile;
  session: Record<string, unknown>;
  sdp: string;
  /** The offer's pre-negotiated events data channel (WARP), where the route takes one. */
  dataChannelId?: number | undefined;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
}): Promise<{ sdp: string; providerSessionId: string | null }> {
  if (input.dataChannelId !== undefined && !input.profile.capabilities.preNegotiatedDataChannel) {
    throw new CodexRealtimeBrokerError(
      "invalid_request",
      "This voice model does not take a pre-negotiated data channel",
    );
  }
  const signal = AbortSignal.any([
    AbortSignal.timeout(20_000),
    ...(input.signal ? [input.signal] : []),
  ]);
  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(input.profile.url, {
      method: "POST",
      signal,
      headers: { ...input.profile.headers, "content-type": "application/json" },
      body: JSON.stringify({
        session: input.session,
        // A pre-negotiated channel's id goes in the body: GPT-Live refuses
        // query parameters.
        transport: {
          type: "webrtc",
          sdp: input.sdp,
          ...(input.dataChannelId === undefined ? {} : { dcid: input.dataChannelId }),
        },
      }),
    });
  } catch {
    throw new CodexRealtimeBrokerError(
      signal.aborted ? "timeout" : "network_error",
      "Hosted voice connection could not be established",
    );
  }
  if (!response.ok) throw await gptLiveRefusal(response, "Hosted voice connection was rejected");
  const body = await response.json().catch(() => null);
  const sdp = body?.transport?.sdp;
  if (typeof sdp !== "string" || !sdp || sdp.length > 1_048_576)
    throw new CodexRealtimeBrokerError(
      "invalid_provider_response",
      "Hosted voice returned an invalid connection answer",
    );
  const id = body?.session?.id;
  return { sdp, providerSessionId: typeof id === "string" && id ? id : null };
}
