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
   * The route can prepare a WebRTC connection before the call starts
   * (OpenAI's Instant Connect, `POST /v1/live/connections`): the provider's
   * answer is ready when the caller starts, so starting makes no provider
   * request. Routes without it negotiate when the call starts.
   */
  instantConnect: boolean;
  /**
   * The route accepts a pre-negotiated events data channel (WARP,
   * `transport.dcid`), which opens with the connection instead of after an
   * in-band open handshake.
   */
  preNegotiatedDataChannel: boolean;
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
  instantConnect: false,
  preNegotiatedDataChannel: false,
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
 * only because Azure deployments still serve it. Instant Connect and the
 * pre-negotiated data channel are OpenAI API features (guides/voice-webrtc,
 * guides/realtime-webrtc-warp); routes that serve these models elsewhere
 * (Azure, the Codex subscription) declare their own capabilities.
 */
export const GPT_LIVE_UPSTREAM_CAPABILITIES = {
  "gpt-live-1.2": {
    transport: "webrtc",
    instantConnect: true,
    preNegotiatedDataChannel: true,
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
    instantConnect: true,
    preNegotiatedDataChannel: true,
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
    instantConnect: true,
    preNegotiatedDataChannel: true,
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

/**
 * A GPT-Live model's capabilities on one OpenAI API region. Instant Connect
 * and the pre-negotiated data channel are documented and verified on the
 * default host (api.openai.com) only, so the EU host negotiates at call start
 * with a standard data channel until they are verified there.
 */
export function openAiLiveRouteCapabilities(
  capabilities: RealtimeModelCapabilities,
  region: OpenAiLiveRegion,
): RealtimeModelCapabilities {
  if (region === "us") return capabilities;
  return { ...capabilities, instantConnect: false, preNegotiatedDataChannel: false };
}

/**
 * `OPENGENI_GPT_LIVE_RESIDENCY_JSON`: GPT-Live model id to the residency
 * regions whose endpoints OpenAI lists it on, for example
 * `{"gpt-live-1.2":["eu"]}`. A named model's list replaces the code default
 * (`residencyRegions` above), so a model OpenAI newly lists needs only this
 * setting; unnamed models keep the default. Only GPT-Live models are accepted.
 */
export type GptLiveResidencySettings = {
  gptLiveResidencyJson?: string | undefined;
};

const GPT_LIVE_RESIDENCY_REGIONS = new Set(["us", "eu"]);

/** Parse `OPENGENI_GPT_LIVE_RESIDENCY_JSON`; throws a readable error when invalid. */
export function parseGptLiveResidencyJson(
  value: string,
): Partial<Record<GptLiveUpstreamModel, readonly ("us" | "eu")[]>> {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("OPENGENI_GPT_LIVE_RESIDENCY_JSON must be a JSON object");
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("OPENGENI_GPT_LIVE_RESIDENCY_JSON must be a JSON object");
  }
  const listed: Partial<Record<GptLiveUpstreamModel, readonly ("us" | "eu")[]>> = {};
  for (const [model, regions] of Object.entries(raw)) {
    if (!Object.hasOwn(GPT_LIVE_UPSTREAM_CAPABILITIES, model)) {
      throw new Error(
        `OPENGENI_GPT_LIVE_RESIDENCY_JSON: ${model} is not a GPT-Live model (${Object.keys(
          GPT_LIVE_UPSTREAM_CAPABILITIES,
        ).join(", ")})`,
      );
    }
    if (
      !Array.isArray(regions) ||
      !regions.every(
        (region) => typeof region === "string" && GPT_LIVE_RESIDENCY_REGIONS.has(region),
      )
    ) {
      throw new Error(
        `OPENGENI_GPT_LIVE_RESIDENCY_JSON: ${model} must list regions from "us" and "eu"`,
      );
    }
    listed[model as GptLiveUpstreamModel] = Object.freeze(
      [...new Set(regions as ("us" | "eu")[])].sort(),
    );
  }
  return listed;
}

const residencyOverrideCache = new Map<
  string,
  Partial<Record<GptLiveUpstreamModel, readonly ("us" | "eu")[]>>
>();

function gptLiveResidencyOverrides(
  settings: GptLiveResidencySettings | undefined,
): Partial<Record<GptLiveUpstreamModel, readonly ("us" | "eu")[]>> {
  const raw = settings?.gptLiveResidencyJson?.trim();
  if (!raw) return {};
  let overrides = residencyOverrideCache.get(raw);
  if (!overrides) {
    try {
      overrides = parseGptLiveResidencyJson(raw);
    } catch {
      // Boot validation rejects this; anything that still reaches here
      // overrides nothing, so the code defaults apply.
      overrides = {};
    }
    residencyOverrideCache.set(raw, overrides);
  }
  return overrides;
}

/**
 * The residency regions whose endpoints list a GPT-Live model: the
 * deployment's `OPENGENI_GPT_LIVE_RESIDENCY_JSON` entry for it, else the code
 * default. Empty for a model that is not GPT-Live.
 */
export function gptLiveResidencyRegions(
  upstreamModelId: string,
  settings?: GptLiveResidencySettings,
): readonly ("us" | "eu")[] {
  if (!Object.hasOwn(GPT_LIVE_UPSTREAM_CAPABILITIES, upstreamModelId)) return [];
  const model = upstreamModelId as GptLiveUpstreamModel;
  return (
    gptLiveResidencyOverrides(settings)[model] ??
    GPT_LIVE_UPSTREAM_CAPABILITIES[model].residencyRegions
  );
}

/**
 * Whether OpenAI lists a GPT-Live model on this region's data residency
 * endpoint, by the deployment's setting or else the code default.
 */
export function gptLiveResidencyListed(
  upstreamModelId: string,
  region: "us" | "eu",
  settings?: GptLiveResidencySettings,
): boolean {
  return gptLiveResidencyRegions(upstreamModelId, settings).includes(region);
}

/** Whether the deployment's setting, not the code default, lists this model. */
export function gptLiveResidencyOverridden(
  upstreamModelId: string,
  settings?: GptLiveResidencySettings,
): boolean {
  return Object.hasOwn(gptLiveResidencyOverrides(settings), upstreamModelId);
}
