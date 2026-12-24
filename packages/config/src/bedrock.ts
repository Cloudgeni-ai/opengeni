/**
 * Amazon Bedrock model identity (docs/amazon-bedrock.md): inference profile
 * ids, inference-profile ARNs and the base model each one serves: Claude on
 * the native Messages route, other models on Bedrock's OpenAI-compatible Chat
 * Completions route. Pure helpers plus the process-local discovery cache the
 * runtime fills.
 */

export const BEDROCK_PROVIDER_ID = "bedrock" as const;
/** The Bedrock route for models other than Claude: OpenAI Chat Completions. */
export const BEDROCK_CHAT_PROVIDER_ID = "bedrock-chat" as const;
export const BEDROCK_MODEL_ID_PREFIX = "bedrock/" as const;

/** Cross-region inference profile prefixes; `global.` routes worldwide. */
const BEDROCK_GEO_PREFIX = /^(global|us-gov|us|eu|apac|au|jp|ca)\./u;
const BEDROCK_ARN =
  /^arn:aws[a-z-]*:bedrock:([a-z0-9-]+):(\d{12})?:(foundation-model|inference-profile|application-inference-profile)\/(.+)$/u;

/** How Bedrock places a route: worldwide, inside one geography, in the region, or an application profile. */
export type BedrockRouteScope = "global" | "geo" | "regional" | "application";

/** A model the account can use, as discovery found it. */
export interface BedrockDiscoveredModel {
  /** What the request body's `model` names: a profile id, model id or ARN. */
  upstreamModelId: string;
  /** For an application profile: the system profile or model id it copies. */
  baseUpstreamModelId?: string;
  /** Application profile name, when it has one. */
  name?: string;
}

function arnParts(id: string) {
  const match = BEDROCK_ARN.exec(id);
  return match ? { region: match[1]!, type: match[3]!, resource: match[4]! } : null;
}

let discovered: readonly BedrockDiscoveredModel[] = [];
const applicationProfileBases = new Map<string, string>();
const configuredApplicationProfileBases = new Map<string, string>();
/** A new object whenever the discovered models or application profile bases change. */
let modelsRevision: object = {};

export function bedrockModelsRevision(): object {
  return modelsRevision;
}

/** Replace the discovered model list (runtime discovery, see docs/amazon-bedrock.md). */
export function setBedrockDiscoveredModels(models: readonly BedrockDiscoveredModel[]): void {
  modelsRevision = {};
  discovered = [...models];
  applicationProfileBases.clear();
  for (const model of models)
    if (model.baseUpstreamModelId)
      applicationProfileBases.set(model.upstreamModelId, model.baseUpstreamModelId);
}

export function bedrockDiscoveredModels(): readonly BedrockDiscoveredModel[] {
  return discovered;
}

/**
 * Record application profile bases named in OPENGENI_BEDROCK_MODELS
 * (`<arn>=<profile id>`), for when discovery is off or cannot read them.
 */
export function setBedrockConfiguredApplicationProfiles(bases: ReadonlyMap<string, string>): void {
  const usable = [...bases].filter(
    ([arn, base]) => arnParts(arn)?.type === "application-inference-profile" && !arnParts(base),
  );
  if (
    usable.length === configuredApplicationProfileBases.size &&
    usable.every(([arn, base]) => configuredApplicationProfileBases.get(arn) === base)
  )
    return;
  modelsRevision = {};
  configuredApplicationProfileBases.clear();
  for (const [arn, base] of usable) configuredApplicationProfileBases.set(arn, base);
}

/** The system profile or model id an application profile copies, when known. */
export function bedrockApplicationProfileBase(id: string): string | undefined {
  return applicationProfileBases.get(id) ?? configuredApplicationProfileBases.get(id);
}

export function bedrockRouteScope(id: string): BedrockRouteScope {
  const arn = arnParts(id);
  if (arn?.type === "application-inference-profile") return "application";
  const tail = arn ? arn.resource : id;
  const geo = BEDROCK_GEO_PREFIX.exec(tail)?.[1];
  return geo === "global" ? "global" : geo ? "geo" : "regional";
}

/** `eu`, `us`, … for a cross-region geographic profile. */
export function bedrockProfileGeo(id: string): string | undefined {
  const arn = arnParts(id);
  const geo = BEDROCK_GEO_PREFIX.exec(arn ? arn.resource : id)?.[1];
  return geo && geo !== "global" ? geo : undefined;
}

/**
 * The Anthropic model id (`claude-opus-5-5`) a Bedrock id serves: a profile
 * id (`eu.anthropic.claude-opus-5-5`), a model id
 * (`anthropic.claude-haiku-4-5-20251001-v1:0`), or an ARN. An application
 * profile resolves only once discovery has read its base model. Undefined
 * for anything that is not Claude.
 */
export function bedrockClaudeBaseModelId(id: string): string | undefined {
  const base = bedrockApplicationProfileBase(id);
  if (base !== undefined) return bedrockClaudeBaseModelId(base);
  const arn = arnParts(id);
  if (arn?.type === "application-inference-profile") return undefined;
  const tail = (arn ? arn.resource : id).replace(BEDROCK_GEO_PREFIX, "");
  if (!tail.startsWith("anthropic.claude-")) return undefined;
  return tail.slice("anthropic.".length).replace(/-v\d+(?::\d+)*(?::\d+k)?$/u, "");
}

/**
 * A model Opengeni runs on Bedrock's OpenAI-compatible Chat Completions
 * route (`/openai/v1/chat/completions`), from its Bedrock model card. Prices
 * are USD per million tokens on global profiles; `bedrockPriceMultiplier`
 * gives the rest.
 */
export interface BedrockChatModelProfile {
  label: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  /** `reasoning_effort` values the model accepts; empty when it takes none. */
  efforts: readonly ("low" | "medium" | "high" | "xhigh" | "max")[];
  defaultEffort: "low" | "medium" | "high" | "xhigh" | "max" | null;
  /** The model always reasons; `reasoning_effort: "none"` is refused. */
  reasoningRequired: boolean;
  /** The route scopes Bedrock offers the model on (in-Region is often not offered). */
  scopes: readonly Exclude<BedrockRouteScope, "application">[];
  /** Geographic profiles offered, when `scopes` includes `geo`. */
  geos: readonly string[];
  structuredOutput: boolean;
  /**
   * Bedrock's prompt cache mode Opengeni asks for (`prompt_cache_options`).
   * `explicit` caches only up to the breakpoints Opengeni places; `implicit`
   * also lets Bedrock place one on the newest message.
   */
  cacheMode: "explicit" | "implicit";
  price: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/**
 * Reviewed Bedrock Chat Completions models. Only add a model after checking
 * its Bedrock model card (limits, reasoning efforts, prices, cache support).
 */
export const BEDROCK_CHAT_MODELS: Readonly<Record<string, BedrockChatModelProfile>> = {
  // https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html
  // (2026-12-02): 1M context, 131,072 output tokens, text only, always
  // reasons; US geo and global profiles only; implicit and explicit caching.
  "amazon.ergo-1.0": {
    label: "Amazon Ergo 1.0",
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 131_072,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
    reasoningRequired: true,
    scopes: ["global", "geo"],
    geos: ["us"],
    structuredOutput: true,
    cacheMode: "explicit",
    price: { input: 1, output: 3, cacheRead: 0.03, cacheWrite: 1.25 },
  },
};

/**
 * The Bedrock model id (`amazon.ergo-1.0`) a profile id
 * (`global.amazon.ergo-1.0`) or inference-profile ARN serves, when it is a
 * reviewed Chat Completions model offered on that route scope. Undefined
 * otherwise, including Claude and application profiles.
 */
export function bedrockChatBaseModelId(id: string): string | undefined {
  const arn = arnParts(id);
  if (arn && arn.type !== "inference-profile") return undefined;
  const base = (arn ? arn.resource : id).replace(BEDROCK_GEO_PREFIX, "");
  const profile = Object.hasOwn(BEDROCK_CHAT_MODELS, base) ? BEDROCK_CHAT_MODELS[base] : undefined;
  if (!profile) return undefined;
  const scope = bedrockRouteScope(id);
  if (scope === "application" || !profile.scopes.includes(scope)) return undefined;
  if (scope === "geo" && !profile.geos.includes(bedrockProfileGeo(id) ?? "")) return undefined;
  return base;
}

export function bedrockChatModelProfile(id: string): BedrockChatModelProfile | undefined {
  const base = bedrockChatBaseModelId(id);
  return base === undefined ? undefined : BEDROCK_CHAT_MODELS[base];
}

/**
 * The product model id: `bedrock/<profile or model id>`, or for an ARN
 * `bedrock/<resource type>/<resource id>` (no account or region in the id).
 */
export function bedrockProductModelId(upstreamModelId: string): string {
  const arn = arnParts(upstreamModelId);
  return BEDROCK_MODEL_ID_PREFIX + (arn ? `${arn.type}/${arn.resource}` : upstreamModelId);
}

/**
 * Bedrock's price relative to Anthropic's list price: global profiles match
 * it, geographic profiles and in-Region endpoints cost 10% more.
 * https://aws.amazon.com/bedrock/pricing/ (Anthropic, 2026-11-22).
 */
export function bedrockPriceMultiplier(upstreamModelId: string): number | undefined {
  const scope = bedrockRouteScope(upstreamModelId);
  if (scope === "application") {
    const base = bedrockApplicationProfileBase(upstreamModelId);
    return base === undefined ? undefined : bedrockPriceMultiplier(base);
  }
  return scope === "global" ? 1 : 1.1;
}
