import { deploymentAzureEntraCredential } from "../models/azure-identity";
import type { Settings } from "../settings/schema";
import { isUsableVoiceInputSecret } from "../settings/secret-values";
import {
  type VoiceInputPricing,
  safeResolveVoiceInputPricing,
  voiceInputCreditBillingActive,
} from "./input-pricing";

/** Declarative voice-input transcription provider ids. */
export type VoiceInputProviderId =
  | "openai"
  | "azure-openai"
  | "azure-mai"
  | "codex-subscription"
  | "supergrok-subscription";

/** Every speech-to-text provider a deployment can offer, for any use. */
export const SPEECH_TO_TEXT_PROVIDER_IDS: readonly string[] = [
  "openai",
  "azure-openai",
  "azure-speech",
  "aws-transcribe",
  "codex-subscription",
  "supergrok-subscription",
  "elevenlabs",
];

export type VoiceInputProviderConfig =
  | {
      id: "azure-mai";
      kind: "azure-mai";
      pricing: VoiceInputPricing | null;
      endpoint: string;
      apiKey: string;
      apiVersion: string;
      model: string;
    }
  | {
      id: "openai";
      kind: "openai";
      apiKey: string;
      baseUrl: string;
      model: string;
      /** Deployment-funded: Opengeni pays upstream and charges credits. */
      pricing: VoiceInputPricing | null;
    }
  | {
      id: "azure-openai";
      kind: "azure-openai";
      endpoint: string;
      deployment: string;
      apiVersion: string;
      apiKey: string | null;
      adToken: string | null;
      /** Underlying model (pricing + response shape); defaults to the deployment name. */
      model: string;
      /** Deployment-funded: Opengeni pays upstream and charges credits. */
      pricing: VoiceInputPricing | null;
    }
  | {
      id: "codex-subscription";
      kind: "codex-subscription";
      experimental: true;
    }
  | {
      id: "supergrok-subscription";
      kind: "supergrok-subscription";
      experimental: true;
    };

/**
 * Resolve the configured voice-input provider registry in selection order.
 * Credentials stay in this server-side structure; ClientConfig only projects
 * whether at least one non-experimental (or probed experimental) provider exists.
 */
export function resolveVoiceInputProviderRegistry(settings: Settings): VoiceInputProviderConfig[] {
  return voiceInputProviderRegistryWithIssues(settings).providers;
}

/** Why a credentialed deployment-funded voice provider is withheld. */
export type VoiceInputPricingIssue = {
  providerId: "openai" | "azure-openai" | "azure-mai";
  env: string;
  reason: "malformed" | "unpriced";
  message: string;
  /**
   * True when no voice setting of this provider is set and it only inherited
   * the turn model's deployment: voice input was never configured, which is
   * not an operator error.
   */
  inherited: boolean;
};

/**
 * Pricing problems that withhold a credentialed deployment-funded provider.
 * A malformed PRICING_JSON never fails boot (workers share this config and
 * must not crash-loop over a voice-only setting); the API logs each issue
 * once at startup and the provider stays unavailable.
 */
export function voiceInputPricingIssues(settings: Settings): VoiceInputPricingIssue[] {
  return voiceInputProviderRegistryWithIssues(settings).issues;
}

function voiceInputProviderPricing(
  settings: Settings,
  issues: VoiceInputPricingIssue[],
  providerId: VoiceInputPricingIssue["providerId"],
  env: string,
  raw: string | undefined,
  model: string,
  inherited = false,
): { usable: true; pricing: VoiceInputPricing | null } | { usable: false } {
  const resolved = safeResolveVoiceInputPricing(raw, model, env);
  if (!resolved.ok) {
    issues.push({
      providerId,
      env,
      reason: "malformed",
      message: resolved.error,
      inherited,
    });
    return { usable: false };
  }
  if (!resolved.pricing && voiceInputCreditBillingActive(settings)) {
    // Never serve unpriced deployment-paid audio on a credit-billed deployment.
    issues.push({
      providerId,
      env,
      reason: "unpriced",
      message: `${env} is required: credit billing is active and model "${model}" has no built-in voice price`,
      inherited,
    });
    return { usable: false };
  }
  return { usable: true, pricing: resolved.pricing };
}

function voiceInputProviderRegistryWithIssues(settings: Settings): {
  providers: VoiceInputProviderConfig[];
  issues: VoiceInputPricingIssue[];
} {
  const issues: VoiceInputPricingIssue[] = [];
  const order = settings.voiceInputProviderOrder
    .split(",")
    .map((part) => part.trim())
    // azure-speech is the shared name of the MAI provider.
    .map((part) => (part === "azure-speech" ? "azure-mai" : part))
    .filter(
      (part): part is VoiceInputProviderId =>
        part === "openai" ||
        part === "azure-openai" ||
        part === "azure-mai" ||
        part === "codex-subscription" ||
        part === "supergrok-subscription",
    );
  const seen = new Set<VoiceInputProviderId>();
  const providers: VoiceInputProviderConfig[] = [];
  for (const id of order) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === "azure-mai") {
      if (
        !settings.voiceInputMaiEndpoint ||
        !isUsableVoiceInputSecret(settings.voiceInputMaiApiKey)
      )
        continue;
      const priced = voiceInputProviderPricing(
        settings,
        issues,
        "azure-mai",
        "OPENGENI_VOICE_INPUT_MAI_PRICING_JSON",
        settings.voiceInputMaiPricingJson,
        settings.voiceInputMaiModel,
      );
      if (!priced.usable) continue;
      providers.push({
        id,
        kind: "azure-mai",
        pricing: priced.pricing,
        endpoint: settings.voiceInputMaiEndpoint.replace(/\/+$/, ""),
        apiKey: settings.voiceInputMaiApiKey,
        apiVersion: settings.voiceInputMaiApiVersion,
        model: settings.voiceInputMaiModel,
      });
      continue;
    }
    if (id === "openai") {
      if (!settings.voiceInputOpenaiEnabled) continue;
      const apiKey = settings.voiceInputOpenaiApiKey ?? settings.openaiApiKey;
      if (!isUsableVoiceInputSecret(apiKey)) continue;
      // When the turn provider is Azure-only and no voice-specific OpenAI key/URL
      // was set, do not silently reuse a leftover OPENAI_API_KEY for voice.
      if (
        settings.openaiProvider === "azure" &&
        !settings.voiceInputOpenaiApiKey &&
        !settings.voiceInputOpenaiBaseUrl
      ) {
        continue;
      }
      const priced = voiceInputProviderPricing(
        settings,
        issues,
        "openai",
        "OPENGENI_VOICE_INPUT_OPENAI_PRICING_JSON",
        settings.voiceInputOpenaiPricingJson,
        settings.voiceInputOpenaiModel,
      );
      if (!priced.usable) continue;
      providers.push({
        id: "openai",
        kind: "openai",
        pricing: priced.pricing,
        apiKey,
        baseUrl: (
          settings.voiceInputOpenaiBaseUrl ??
          settings.openaiBaseUrl ??
          "https://api.openai.com/v1"
        ).replace(/\/+$/, ""),
        model: settings.voiceInputOpenaiModel,
      });
      continue;
    }
    if (id === "azure-openai") {
      if (!settings.voiceInputAzureEnabled) continue;
      const endpoint = (
        settings.voiceInputAzureEndpoint ??
        settings.azureOpenaiEndpoint ??
        ""
      ).replace(/\/+$/, "");
      const deployment = settings.voiceInputAzureDeployment ?? settings.azureOpenaiDeployment ?? "";
      const apiVersion =
        settings.voiceInputAzureApiVersion ??
        settings.azureOpenaiApiVersion ??
        "2025-04-01-preview";
      const apiKey = settings.voiceInputAzureApiKey ?? settings.azureOpenaiApiKey ?? null;
      const adToken = settings.voiceInputAzureAdToken ?? settings.azureOpenaiAdToken ?? null;
      // No voice-specific Azure connection: endpoint, deployment and sign-in
      // all come from the turn model's Azure settings.
      const noVoiceAzureConnection =
        !settings.voiceInputAzureEndpoint &&
        !settings.voiceInputAzureDeployment &&
        !settings.voiceInputAzureApiKey &&
        !settings.voiceInputAzureAdToken;
      // Without a key or a fixed token, the deployment's own Microsoft Entra
      // identity signs in to a speech deployment named for voice input, as it
      // does for the recordings' Speech account.
      const signsInAsDeployment =
        Boolean(settings.voiceInputAzureEndpoint || settings.voiceInputAzureDeployment) &&
        deploymentAzureEntraCredential(settings) !== null;
      if (
        !endpoint ||
        !deployment ||
        (!isUsableVoiceInputSecret(apiKey) &&
          !isUsableVoiceInputSecret(adToken) &&
          !signsInAsDeployment)
      ) {
        continue;
      }
      // When turn provider is OpenAI-only and no voice-specific Azure settings
      // were provided, skip ambient Azure leftovers.
      if (settings.openaiProvider !== "azure" && noVoiceAzureConnection) {
        continue;
      }
      const model = settings.voiceInputAzureModel ?? deployment;
      const priced = voiceInputProviderPricing(
        settings,
        issues,
        "azure-openai",
        "OPENGENI_VOICE_INPUT_AZURE_PRICING_JSON",
        settings.voiceInputAzurePricingJson,
        model,
        // Only the turn model's Azure settings: voice was never set up here.
        noVoiceAzureConnection &&
          !settings.voiceInputAzureModel &&
          !settings.voiceInputAzurePricingJson,
      );
      if (!priced.usable) continue;
      const pricing = priced.pricing;
      providers.push({
        id: "azure-openai",
        kind: "azure-openai",
        endpoint,
        deployment,
        apiVersion,
        apiKey: isUsableVoiceInputSecret(apiKey) ? apiKey : null,
        adToken: isUsableVoiceInputSecret(adToken) ? adToken : null,
        model,
        pricing,
      });
      continue;
    }
    if (id === "codex-subscription") {
      // Prefer Codex STT whenever subscription model routing is enabled.
      // Operators who want OpenAI/Azure first should set PROVIDER_ORDER; omit
      // `codex-subscription` from the order to disable Codex voice while keeping
      // subscription turns. VOICE_INPUT_CODEX_EXPERIMENTAL is retained for
      // back-compat docs/env but no longer gates inclusion.
      if (!settings.codexSubscriptionEnabled) continue;
      providers.push({
        id: "codex-subscription",
        kind: "codex-subscription",
        experimental: true,
      });
      continue;
    }
    if (id === "supergrok-subscription") {
      if (!settings.supergrokSubscriptionEnabled) continue;
      providers.push({
        id: "supergrok-subscription",
        kind: "supergrok-subscription",
        experimental: true,
      });
    }
  }
  return { providers, issues };
}

/**
 * Deployment-funded providers that have credentials but are withheld because
 * credit billing is active and no price is known. The API logs these (and
 * malformed pricing, see {@link voiceInputPricingIssues}) once at startup so
 * an operator sees why voice input stayed unavailable.
 */
export function unpricedVoiceInputProviders(settings: Settings): VoiceInputProviderId[] {
  return voiceInputPricingIssues(settings).flatMap((issue) =>
    issue.reason === "unpriced" ? [issue.providerId] : [],
  );
}

/** True when the deployment has at least one supported (non-experimental) provider. */
export function voiceInputDeploymentConfigured(settings: Settings): boolean {
  return resolveVoiceInputProviderRegistry(settings).some(
    (provider) =>
      provider.kind !== "codex-subscription" && provider.kind !== "supergrok-subscription",
  );
}
