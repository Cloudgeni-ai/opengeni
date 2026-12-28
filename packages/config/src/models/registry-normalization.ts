import { ReasoningEffort } from "@opengeni/contracts";
import type { ModelPricing, ModelPricingScheduleV1 } from "../billing/pricing-schemas";
import { type ModelCapabilitiesV1, ModelCapabilitiesV1Schema } from "./capabilities";
import type { RegistryProvider } from "./provider-registry-schema";

/**
 * Resolved API key for a registry provider: the inline `apiKey` when present,
 * else the value of the env var named by `apiKeyEnv`. The preferred form is
 * `apiKeyEnv` (the secret stays out of OPENGENI_MODEL_PROVIDERS_JSON). Reads
 * from `source` (defaults to process.env) so callers can resolve against an
 * explicit environment in tests.
 */
export function resolveProviderApiKey(
  provider: Pick<RegistryProvider, "apiKey" | "apiKeyEnv">,
  source: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (provider.apiKey) {
    return provider.apiKey;
  }
  if (provider.apiKeyEnv) {
    const value = source[provider.apiKeyEnv];
    return value && value.trim().length > 0 ? value : undefined;
  }
  return undefined;
}

const HTTP_FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const CREDENTIAL_LIKE_NAME_PARTS = new Set([
  "apikey",
  "auth",
  "authorization",
  "bearer",
  "credential",
  "cookie",
  "key",
  "password",
  "secret",
  "session",
  "signature",
  "token",
]);

const REASONING_EFFORT_ORDER = new Map(
  ReasoningEffort.options.map((effort, index) => [effort, index]),
);

const MODALITY_ORDER = new Map(["text", "image", "audio"].map((value, index) => [value, index]));

const LATENCY_MODE_ORDER = new Map(
  ["standard", "priority", "fast", "ultrafast"].map((value, index) => [value, index]),
);

export function normalizeRegistryBaseUrl(value: string, providerId: string): string {
  const url = new URL(value);
  if (url.username || url.password) {
    throw new Error(`provider ${providerId} baseUrl must not contain userinfo`);
  }
  if (url.search) {
    throw new Error(
      `provider ${providerId} baseUrl must not contain a query; move query entries to defaultQuery`,
    );
  }
  if (url.hash) {
    throw new Error(`provider ${providerId} baseUrl must not contain a fragment`);
  }
  return url.toString();
}

function isCredentialLikeMetadataName(name: string): boolean {
  return name
    .toLowerCase()
    .split(/[-_.]/u)
    .some((part) => CREDENTIAL_LIKE_NAME_PARTS.has(part));
}

function normalizeHeaderMap(
  providerId: string,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const normalized: Record<string, string> = {};
  const rawByNormalized = new Map<string, string>();
  for (const [rawName, value] of Object.entries(headers)) {
    if (!HTTP_FIELD_NAME.test(rawName)) {
      throw new Error(
        `provider ${providerId} defaultHeaders contains invalid HTTP field name ${JSON.stringify(rawName)}`,
      );
    }
    const name = rawName.toLowerCase();
    const previous = rawByNormalized.get(name);
    if (previous !== undefined) {
      throw new Error(
        `provider ${providerId} defaultHeaders names ${JSON.stringify(previous)} and ${JSON.stringify(rawName)} collide after lowercase normalization`,
      );
    }
    if (name === "authorization") {
      throw new Error(
        `provider ${providerId} defaultHeaders must not override SDK-managed Authorization`,
      );
    }
    rawByNormalized.set(name, rawName);
    normalized[name] = value;
  }
  return normalized;
}

function normalizePublicHeaderNames(
  providerId: string,
  names: string[] | undefined,
  headers: Record<string, string> | undefined,
): string[] | undefined {
  if (!names) {
    return undefined;
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const rawName of names) {
    if (!HTTP_FIELD_NAME.test(rawName)) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames contains invalid HTTP field name ${JSON.stringify(rawName)}`,
      );
    }
    const name = rawName.toLowerCase();
    if (seen.has(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames contains duplicate normalized name ${JSON.stringify(name)}`,
      );
    }
    if (!(name in (headers ?? {}))) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames declares absent defaultHeaders entry ${JSON.stringify(name)}`,
      );
    }
    if (isCredentialLikeMetadataName(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames cannot classify credential-like name ${JSON.stringify(name)} as public`,
      );
    }
    seen.add(name);
    normalized.push(name);
  }
  return normalized;
}

function normalizeQueryMap(
  providerId: string,
  query: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!query) {
    return undefined;
  }
  for (const name of Object.keys(query)) {
    if (!name) {
      throw new Error(`provider ${providerId} defaultQuery contains an empty name`);
    }
  }
  return { ...query };
}

function normalizePublicQueryNames(
  providerId: string,
  names: string[] | undefined,
  query: Record<string, string> | undefined,
): string[] | undefined {
  if (!names) {
    return undefined;
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultQueryNames contains duplicate name ${JSON.stringify(name)}`,
      );
    }
    if (!(name in (query ?? {}))) {
      throw new Error(
        `provider ${providerId} publicDefaultQueryNames declares absent defaultQuery entry ${JSON.stringify(name)}`,
      );
    }
    if (isCredentialLikeMetadataName(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultQueryNames cannot classify credential-like name ${JSON.stringify(name)} as public`,
      );
    }
    seen.add(name);
  }
  return [...names];
}

export function normalizeRegistryProvider(provider: RegistryProvider): RegistryProvider {
  const defaultHeaders = normalizeHeaderMap(provider.id, provider.defaultHeaders);
  const defaultQuery = normalizeQueryMap(provider.id, provider.defaultQuery);
  return {
    ...provider,
    baseUrl: normalizeRegistryBaseUrl(provider.baseUrl, provider.id),
    ...(defaultHeaders === undefined ? {} : { defaultHeaders }),
    ...(defaultQuery === undefined ? {} : { defaultQuery }),
    ...(provider.publicDefaultHeaderNames === undefined
      ? {}
      : {
          publicDefaultHeaderNames: normalizePublicHeaderNames(
            provider.id,
            provider.publicDefaultHeaderNames,
            defaultHeaders,
          ),
        }),
    ...(provider.publicDefaultQueryNames === undefined
      ? {}
      : {
          publicDefaultQueryNames: normalizePublicQueryNames(
            provider.id,
            provider.publicDefaultQueryNames,
            defaultQuery,
          ),
        }),
  };
}

export function normalizeModelPricingSchedule(
  pricing: ModelPricing | ModelPricingScheduleV1,
): ModelPricingScheduleV1 {
  return "default" in pricing ? pricing : { default: pricing };
}

export function normalizeCapabilities(capabilities: ModelCapabilitiesV1): ModelCapabilitiesV1 {
  const parsed = ModelCapabilitiesV1Schema.parse(capabilities);
  return {
    ...parsed,
    reasoning: {
      ...parsed.reasoning,
      efforts: [...parsed.reasoning.efforts].sort(
        (left, right) =>
          (REASONING_EFFORT_ORDER.get(left) ?? 0) - (REASONING_EFFORT_ORDER.get(right) ?? 0),
      ),
    },
    inputModalities: [...parsed.inputModalities].sort(
      (left, right) => (MODALITY_ORDER.get(left) ?? 0) - (MODALITY_ORDER.get(right) ?? 0),
    ),
    inputFileMediaTypes: [...new Set(parsed.inputFileMediaTypes)].sort(),
    outputModalities: [...parsed.outputModalities].sort(
      (left, right) => (MODALITY_ORDER.get(left) ?? 0) - (MODALITY_ORDER.get(right) ?? 0),
    ),
    latencyModes: [...parsed.latencyModes].sort(
      (left, right) =>
        (LATENCY_MODE_ORDER.get(left.id) ?? 0) - (LATENCY_MODE_ORDER.get(right.id) ?? 0),
    ),
  };
}
