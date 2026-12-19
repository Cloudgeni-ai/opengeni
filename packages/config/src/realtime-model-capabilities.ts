/**
 * What a realtime (speech-to-speech) voice model can do, declared once per
 * model so the call setup, catalog, billing and residency checks read one
 * record instead of special-casing provider ids. A new provider (another
 * live model, a Gemini or Grok live API) plugs in by declaring its
 * capabilities here. See docs/design/realtime-model-capabilities.md.
 */

/** How a voice model hands work to a backend. */
export type RealtimeDelegationMode =
  /** The app (Opengeni's session agent) receives the delegation and does the work. */
  | "client"
  /** The provider runs its own backend model; Opengeni never uses it as the default. */
  | "responses";

/** Provider list prices of one live minute, in USD micros, billed per second by the provider. */
export type RealtimeModelListPrice = {
  activeMicrosPerMinute: number;
  /** Active minutes while the caller shares video; null when the model takes no video. */
  videoMicrosPerMinute: number | null;
  /** Minutes paused in standby; null when the model has no standby. */
  standbyMicrosPerMinute: number | null;
  /** Uplift on the provider's data residency endpoints, in basis points. */
  residencyUpliftBps: number;
  /** Where the prices come from and when they were read. */
  reference: string;
};

export type RealtimeModelCapabilities = {
  /** The connection the browser or app opens to the provider. */
  transport: "webrtc" | "websocket";
  /**
   * The caller may share live video (a camera, or a screen on the web) on the
   * call, as a send-only track the voice model sees.
   */
  videoInput: boolean;
  /** The provider can pause inference while nobody speaks, at a lower rate. */
  standby: boolean;
  /** How readily the model starts a reply can be set when the call starts. */
  speechEagerness: boolean;
  /** Delegation modes the provider supports; Opengeni always uses `client`. */
  delegationModes: readonly RealtimeDelegationMode[];
  /** The automatic acknowledgement delay of a delegation can be set. */
  acknowledgementDelay: boolean;
  /**
   * Media a `responses` delegation attaches to the provider's own backend
   * request (sampled frames, the caller's last-turn audio). Data only: a
   * `client` delegation gets none, and Opengeni does not forward call media
   * to the session agent yet.
   */
  delegationMedia: { maxFrames: number; maxInputAudioSeconds: number } | null;
  /**
   * Provider residency regions whose endpoints list this model. Empty when
   * the provider lists it for none (it then runs only on the global host).
   */
  residencyRegions: readonly ("us" | "eu")[];
  /** Provider list prices, for documentation and pricing checks; null when unpublished. */
  listPrice: RealtimeModelListPrice | null;
};

/** A model with nothing beyond voice: no video, standby or eagerness setting. */
export const VOICE_ONLY_REALTIME_CAPABILITIES: RealtimeModelCapabilities = Object.freeze({
  transport: "websocket",
  videoInput: false,
  standby: false,
  speechEagerness: false,
  delegationModes: Object.freeze(["client"]) as readonly RealtimeDelegationMode[],
  acknowledgementDelay: false,
  delegationMedia: null,
  residencyRegions: Object.freeze([]) as readonly ("us" | "eu")[],
  listPrice: null,
});

const GPT_LIVE_PRICES_REFERENCE =
  "developers.openai.com/api/docs/pricing#live-session-duration, read 2026-12-19";

/**
 * GPT-Live models as OpenAI documents them (models/gpt-live-1.2,
 * models/gpt-live-1.1, guides/live-delegation, guides/data-residency, read
 * 2026-12-19). gpt-live-1 is deprecated (shut down 2027-06-01); it is listed
 * only because Azure deployments still serve it.
 */
export const GPT_LIVE_UPSTREAM_CAPABILITIES = {
  "gpt-live-1.2": {
    transport: "webrtc",
    videoInput: true,
    standby: true,
    speechEagerness: true,
    delegationModes: ["client", "responses"],
    acknowledgementDelay: true,
    delegationMedia: { maxFrames: 8, maxInputAudioSeconds: 15 },
    // OpenAI's data residency list for /v1/live/sessions names gpt-live-1
    // and gpt-live-1.1 only.
    residencyRegions: [],
    listPrice: {
      activeMicrosPerMinute: 50_000,
      videoMicrosPerMinute: 70_000,
      standbyMicrosPerMinute: 20_000,
      residencyUpliftBps: 1_000,
      reference: GPT_LIVE_PRICES_REFERENCE,
    },
  },
  "gpt-live-1.1": {
    transport: "webrtc",
    videoInput: false,
    standby: true,
    speechEagerness: true,
    delegationModes: ["client", "responses"],
    acknowledgementDelay: true,
    delegationMedia: { maxFrames: 0, maxInputAudioSeconds: 15 },
    residencyRegions: ["us", "eu"],
    listPrice: {
      activeMicrosPerMinute: 50_000,
      videoMicrosPerMinute: null,
      standbyMicrosPerMinute: 20_000,
      residencyUpliftBps: 1_000,
      reference: GPT_LIVE_PRICES_REFERENCE,
    },
  },
  "gpt-live-1": {
    transport: "webrtc",
    videoInput: false,
    standby: true,
    speechEagerness: true,
    delegationModes: ["client", "responses"],
    acknowledgementDelay: true,
    delegationMedia: { maxFrames: 0, maxInputAudioSeconds: 15 },
    residencyRegions: ["us", "eu"],
    listPrice: {
      activeMicrosPerMinute: 50_000,
      videoMicrosPerMinute: null,
      standbyMicrosPerMinute: 20_000,
      residencyUpliftBps: 1_000,
      reference: GPT_LIVE_PRICES_REFERENCE,
    },
  },
} as const satisfies Record<string, RealtimeModelCapabilities>;

export type GptLiveUpstreamModel = keyof typeof GPT_LIVE_UPSTREAM_CAPABILITIES;

export const OPENAI_LIVE_MODEL_ID_PREFIX = "opengeni-openai/" as const;
export const WORKSPACE_OPENAI_LIVE_MODEL_ID_PREFIX = "workspace-openai/" as const;

/**
 * GPT-Live on the OpenAI API itself (`/v1/live/sessions`), with the
 * deployment's key (billed in credits) or the workspace's own key (paid by
 * the workspace). gpt-live-1 is not offered: it is deprecated.
 */
export const OPENAI_LIVE_MODELS = {
  gptLive12: {
    upstreamModelId: "gpt-live-1.2",
    managedModelId: `${OPENAI_LIVE_MODEL_ID_PREFIX}gpt-live-1.2`,
    workspaceModelId: `${WORKSPACE_OPENAI_LIVE_MODEL_ID_PREFIX}gpt-live-1.2`,
    label: "GPT-Live 1.2",
    description: "Sees your camera or screen while you talk",
  },
  gptLive11: {
    upstreamModelId: "gpt-live-1.1",
    managedModelId: `${OPENAI_LIVE_MODEL_ID_PREFIX}gpt-live-1.1`,
    workspaceModelId: `${WORKSPACE_OPENAI_LIVE_MODEL_ID_PREFIX}gpt-live-1.1`,
    label: "GPT-Live 1.1",
    description: "Voice only; offers EU data residency",
  },
} as const;

export type OpenAiLiveModel = {
  upstreamModelId: (typeof OPENAI_LIVE_MODELS)[keyof typeof OPENAI_LIVE_MODELS]["upstreamModelId"];
  /** Who pays OpenAI: the deployment (billed in credits) or the workspace's own key. */
  funding: "deployment" | "workspace";
};

/** The direct OpenAI GPT-Live model a realtime model id names, or null for other providers. */
export function resolveOpenAiLiveModel(model: string): OpenAiLiveModel | null {
  for (const entry of Object.values(OPENAI_LIVE_MODELS)) {
    if (entry.managedModelId === model) {
      return { upstreamModelId: entry.upstreamModelId, funding: "deployment" };
    }
    if (entry.workspaceModelId === model) {
      return { upstreamModelId: entry.upstreamModelId, funding: "workspace" };
    }
  }
  return null;
}

export type OpenAiLiveRegion = "us" | "eu";

/**
 * The OpenAI API origin for a region: the default host, or the EU data
 * residency host. An EU key must belong to a project with EU data residency.
 */
export function openAiLiveOrigin(region: OpenAiLiveRegion): string {
  return region === "eu" ? "https://eu.api.openai.com" : "https://api.openai.com";
}

/** Whether OpenAI lists a GPT-Live model on this region's data residency endpoint. */
export function gptLiveResidencyListed(upstreamModelId: string, region: "us" | "eu"): boolean {
  const capabilities = (
    GPT_LIVE_UPSTREAM_CAPABILITIES as Record<string, RealtimeModelCapabilities | undefined>
  )[upstreamModelId];
  return capabilities?.residencyRegions.includes(region) ?? false;
}
