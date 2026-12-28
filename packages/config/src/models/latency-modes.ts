import { CODEX_PROVIDER_ID } from "@opengeni/codex/constants";
import type { LatencyMode } from "@opengeni/contracts";
import { XAI_SUBSCRIPTION_PROVIDER_ID } from "@opengeni/xai-subscription";

/**
 * Map Opengeni latency mode to the provider `service_tier` wire value.
 * Azure, Codex ChatGPT, and xAI accept `priority`; OpenAI API accepts `fast`.
 * Ultrafast is `ultrafast` wherever a model declares it (OpenAI API and Codex).
 * Standard omits the field.
 */
export function serviceTierForLatencyMode(
  providerId: string,
  latencyMode: LatencyMode,
): "fast" | "priority" | "ultrafast" | undefined {
  if (latencyMode === "standard") {
    return undefined;
  }
  if (latencyMode === "ultrafast") {
    return "ultrafast";
  }
  if (
    providerId === "azure" ||
    providerId === CODEX_PROVIDER_ID ||
    providerId === XAI_SUBSCRIPTION_PROVIDER_ID
  ) {
    return "priority";
  }
  return "fast";
}

/** True when the response tier fulfills a non-standard Fast/priority request. */
export function responseSatisfiesLatencyMode(
  requested: LatencyMode,
  responseServiceTier: string | null | undefined,
): boolean {
  if (requested === "standard") {
    return true;
  }
  if (requested === "ultrafast") {
    return responseServiceTier === "ultrafast";
  }
  return responseServiceTier === "priority" || responseServiceTier === "fast";
}

export class UnsupportedLatencyModeError extends Error {
  readonly code = "UNSUPPORTED_LATENCY_MODE";

  constructor(
    readonly modelId: string,
    readonly latencyMode: LatencyMode,
    readonly allowedLatencyModes: readonly LatencyMode[],
  ) {
    super(
      `latency mode ${latencyMode} is not runnable for model ${modelId} (allowed: ${allowedLatencyModes.join(", ")})`,
    );
    this.name = "UnsupportedLatencyModeError";
  }
}
