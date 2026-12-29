import { errorMessage } from "@opengeni/contracts/values";
import { z } from "zod";
import {
  type IntegrationOAuthClientConfig,
  IntegrationOAuthClientConfigSchema,
} from "./connect-pages";

export function parseIntegrationsOauthClientsJson(
  raw: string | undefined,
): Record<string, IntegrationOAuthClientConfig> {
  if (!raw?.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON must be a JSON object keyed by authorization-server issuer or URL",
    );
  }
  const out: Record<string, IntegrationOAuthClientConfig> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key.trim()) {
      throw new Error("OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON contains an empty issuer key");
    }
    const result = IntegrationOAuthClientConfigSchema.safeParse(value);
    if (!result.success) {
      throw new Error(
        `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON client for ${key} is invalid: ${result.error.message}`,
      );
    }
    out[key] = result.data;
  }
  return out;
}

/**
 * The operator-registered client for one authorization server, matched by
 * exact issuer/URL key first and then trailing-slash-insensitively. The OAuth
 * start flow and the connector catalog's connectability projection share this
 * so a catalog row is offered exactly when a start would find a client.
 */
export function findIntegrationsOauthClient(
  configured: Readonly<Record<string, IntegrationOAuthClientConfig>>,
  candidates: readonly string[],
): IntegrationOAuthClientConfig | null {
  return findIntegrationsOauthClientEntry(configured, candidates)?.entry ?? null;
}

/** `findIntegrationsOauthClient`, with the configured key it matched. */
export function findIntegrationsOauthClientEntry(
  configured: Readonly<Record<string, IntegrationOAuthClientConfig>>,
  candidates: readonly string[],
): { key: string; entry: IntegrationOAuthClientConfig } | null {
  const normalize = (value: string) => value.replace(/\/+$/, "");
  for (const key of new Set(candidates.flatMap((candidate) => [candidate, normalize(candidate)]))) {
    const entry = configured[key];
    if (entry) return { key, entry };
  }
  const normalizedCandidates = new Set(candidates.map(normalize));
  for (const [key, entry] of Object.entries(configured)) {
    if (normalizedCandidates.has(normalize(key))) return { key, entry };
  }
  return null;
}

export const SocialOAuthClientConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
});

export type SocialOAuthClientConfig = z.infer<typeof SocialOAuthClientConfigSchema>;

const SOCIAL_OAUTH_PROVIDER_IDS = ["x", "reddit"] as const;

export function parseSocialOauthClientsJson(
  raw: string | undefined,
): Partial<Record<(typeof SOCIAL_OAUTH_PROVIDER_IDS)[number], SocialOAuthClientConfig>> {
  if (!raw?.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON must be a JSON object keyed by social provider id",
    );
  }
  const out: Partial<Record<(typeof SOCIAL_OAUTH_PROVIDER_IDS)[number], SocialOAuthClientConfig>> =
    {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!SOCIAL_OAUTH_PROVIDER_IDS.includes(key as (typeof SOCIAL_OAUTH_PROVIDER_IDS)[number])) {
      throw new Error(
        `OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON provider ${key} is not supported (expected: ${SOCIAL_OAUTH_PROVIDER_IDS.join(", ")})`,
      );
    }
    const result = SocialOAuthClientConfigSchema.safeParse(value);
    if (!result.success) {
      throw new Error(
        `OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON client for ${key} is invalid: ${result.error.message}`,
      );
    }
    out[key as (typeof SOCIAL_OAUTH_PROVIDER_IDS)[number]] = result.data;
  }
  return out;
}
