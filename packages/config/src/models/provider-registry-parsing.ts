import { errorMessage } from "@opengeni/contracts/values";
import { memoizedSettingsJson } from "../settings/json-cache";
import { type RegistryProvider, RegistryProviderSchema } from "./provider-registry-schema";
import { normalizeRegistryProvider } from "./registry-normalization";

/**
 * Parse + validate the extra-provider registry JSON. `[]` (or empty/whitespace)
 * yields an empty list. Surfaces JSON and zod errors prefixed with the env-var
 * name so a malformed registry fails fast at boot (validateSettings calls this).
 */
export function parseModelProvidersJson(raw: string): RegistryProvider[] {
  return memoizedSettingsJson(parseModelProvidersJsonOnce, raw);
}

function parseModelProvidersJsonOnce(raw: string): RegistryProvider[] {
  if (!raw.trim() || raw.trim() === "[]") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_MODEL_PROVIDERS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new Error("OPENGENI_MODEL_PROVIDERS_JSON must be a JSON array of providers");
  }
  return parsed.map((entry, index) => {
    const result = RegistryProviderSchema.safeParse(entry);
    if (!result.success) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider[${index}] is invalid: ${result.error.message}`,
      );
    }
    try {
      return normalizeRegistryProvider(result.data);
    } catch (error) {
      const message = errorMessage(error);
      throw new Error(`OPENGENI_MODEL_PROVIDERS_JSON provider[${index}] is invalid: ${message}`, {
        cause: error,
      });
    }
  });
}
