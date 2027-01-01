import {
  ModelResidencyDeclaration,
  ModelResidencyV1,
  UNKNOWN_MODEL_RESIDENCY,
  isEuResidency,
  modelResidencyRouteProblems,
} from "@opengeni/contracts";
import { z } from "zod";
import type { Settings } from "../settings/schema";
import type { InternalRegistryProvider } from "./provider-registry-schema";

export function residencyIsDeclared(
  residency: ModelResidencyV1 | undefined,
): residency is ModelResidencyV1 {
  return (
    residency !== undefined &&
    residency.evidence.source !== "built_in_rule" &&
    residency.evidence.source !== "none"
  );
}

const RESIDENCY_RULES_REVIEWED_AT = "2026-10-26";

function builtInResidencyRule(
  geography: ModelResidencyV1["geography"],
  deploymentType: ModelResidencyV1["deploymentType"],
  reference: string,
): ModelResidencyV1 {
  return {
    geography,
    deploymentType,
    regions: [],
    evidence: {
      source: "built_in_rule",
      reference,
      verifiedAt: RESIDENCY_RULES_REVIEWED_AT,
    },
  };
}

function normalizedResidencyDeclaration(
  declaration: z.output<typeof ModelResidencyDeclaration>,
): ModelResidencyV1 {
  return ModelResidencyV1.parse({
    geography: declaration.geography,
    deploymentType: declaration.deploymentType,
    // Sorted and deduplicated, so the same claim always has the same digest.
    regions: [...new Set(declaration.regions)].sort(),
    evidence: {
      source: declaration.evidence.source,
      reference: declaration.evidence.reference,
      verifiedAt: declaration.evidence.verifiedAt,
    },
  });
}

/**
 * Where a registry route processes data. Operator providers use their reviewed
 * declaration (model over provider); every other provider kind uses a
 * code-owned rule. Undeclared is unknown, and unknown is never EU.
 */
export function registryModelResidency(
  provider: Pick<InternalRegistryProvider, "kind"> & {
    baseUrl?: string | undefined;
    residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
  },
  model: {
    residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
    upstreamModelId?: string | undefined;
  } = {},
): ModelResidencyV1 {
  switch (provider.kind) {
    case "api-key":
    case "anonymous": {
      const declared = model.residency ?? provider.residency;
      if (!declared) return UNKNOWN_MODEL_RESIDENCY;
      const residency = normalizedResidencyDeclaration(declared);
      // An EU claim that its own route contradicts (a non-EU Bedrock profile,
      // a known global host) counts as unknown. Boot validation reports it.
      if (
        modelResidencyRouteProblems(residency, {
          upstreamModelId: model.upstreamModelId,
          baseUrl: provider.baseUrl,
        }).length > 0
      ) {
        return UNKNOWN_MODEL_RESIDENCY;
      }
      return residency;
    }
    case "codex-subscription":
      return builtInResidencyRule(
        "us",
        "subscription",
        "ChatGPT Codex subscription (chatgpt.com/backend-api/codex) offers no regional processing control.",
      );
    case "xai-subscription":
      return builtInResidencyRule(
        "us",
        "subscription",
        "SuperGrok subscription (api.x.ai) offers no EU processing option.",
      );
    case "antigravity-subscription":
      return builtInResidencyRule(
        "global",
        "subscription",
        "Google Antigravity subscriptions do not expose a regional endpoint.",
      );
    case "cursor-subscription":
      return builtInResidencyRule(
        "global",
        "subscription",
        "Cursor subscriptions do not expose a regional endpoint.",
      );
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      return builtInResidencyRule(
        "global",
        "subscription",
        "Claude subscription on api.anthropic.com; inference_geo accepts only us or global. https://docs.anthropic.com/en/docs/build-with-claude/data-residency",
      );
    case "anthropic-workspace":
    case "anthropic-organization":
      return builtInResidencyRule(
        "global",
        "provider_default",
        "Anthropic API (api.anthropic.com); inference_geo accepts only us or global. https://docs.anthropic.com/en/docs/build-with-claude/data-residency",
      );
    case "vercel-gateway-managed":
    case "vercel-gateway-workspace":
    case "vercel-gateway-organization":
      return builtInResidencyRule(
        "global",
        "gateway",
        "Vercel AI Gateway routes to any provider region unless an inference region is requested; Opengeni requests none.",
      );
    case "openrouter-managed":
    case "openrouter-workspace":
    case "openrouter-organization":
      return builtInResidencyRule(
        "global",
        "gateway",
        "OpenRouter routes to providers worldwide; EU routing (eu.openrouter.ai) is enterprise-only and not used.",
      );
    case "opper-managed":
    case "opper-workspace":
    case "opper-organization":
      return builtInResidencyRule(
        "unknown",
        "gateway",
        "Opper's processing location depends on the route and is not verified per request.",
      );
    case "direct-openai-workspace":
    case "direct-openai-organization":
      return builtInResidencyRule(
        "us",
        "provider_default",
        "api.openai.com processes in the US by default; EU data residency projects use eu.api.openai.com, which this connection does not target.",
      );
    case "direct-azure-workspace":
    case "direct-azure-organization":
      return builtInResidencyRule(
        "unknown",
        "unknown",
        "The connection does not record the Azure deployment type, which can be GlobalStandard.",
      );
    case "direct-compatible-workspace":
      return builtInResidencyRule(
        "unknown",
        "unknown",
        "A workspace's own OpenAI-compatible endpoint; where it processes data is not recorded.",
      );
    case "direct-compatible-organization":
      return builtInResidencyRule(
        "unknown",
        "unknown",
        "An organization's own OpenAI-compatible endpoint; where it processes data is not recorded.",
      );
    default: {
      const _exhaustive: never = provider.kind;
      return _exhaustive;
    }
  }
}

const builtinResidencyCache = new WeakMap<Settings, ReadonlyMap<string, ModelResidencyV1>>();

function builtinResidencyDeclarations(settings: Settings): ReadonlyMap<string, ModelResidencyV1> {
  const cached = builtinResidencyCache.get(settings);
  if (cached) return cached;
  const declarations = new Map<string, ModelResidencyV1>(
    settings.builtinModelResidencyJson === undefined
      ? []
      : Object.entries(parseBuiltinModelResidencyJson(settings.builtinModelResidencyJson)).map(
          ([modelId, declaration]) => [modelId, normalizedResidencyDeclaration(declaration)],
        ),
  );
  builtinResidencyCache.set(settings, declarations);
  return declarations;
}

/**
 * The built-in provider's endpoint, for the residency route check. Without a
 * base URL, Azure calls `azureOpenaiDeployment` through its deployment path
 * for every model, so only that model can be EU there.
 */
function builtinResidencyBaseUrl(settings: Settings): string | undefined {
  if (settings.openaiProvider === "azure") {
    if (settings.azureOpenaiBaseUrl) return settings.azureOpenaiBaseUrl;
    const endpoint = settings.azureOpenaiEndpoint?.replace(/\/+$/u, "");
    return endpoint && settings.azureOpenaiDeployment
      ? `${endpoint}/openai/deployments/${settings.azureOpenaiDeployment}`
      : endpoint;
  }
  return settings.openaiBaseUrl ?? "https://api.openai.com/v1";
}

export function builtinResidencyRouteProblems(
  settings: Settings,
  modelId: string,
  declared: Pick<ModelResidencyV1, "geography" | "deploymentType">,
): string[] {
  return modelResidencyRouteProblems(declared, {
    upstreamModelId: modelId,
    baseUrl: builtinResidencyBaseUrl(settings),
  }).map((problem) => `${modelId}: ${problem.message}`);
}

/**
 * Where one built-in OpenAI or Azure model processes data. Each built-in model
 * is its own deployment (on Azure, with its own SKU), so the operator declares
 * each one in `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON`, keyed by model id. An
 * undeclared model uses a rule: Azure and custom base URLs are unknown,
 * because GlobalStandard deployments may process in any Azure region.
 */
export function builtinModelResidency(settings: Settings, modelId: string): ModelResidencyV1 {
  const declared = builtinResidencyDeclarations(settings).get(modelId);
  if (declared) {
    // The same route check as registry providers: an EU claim on
    // api.openai.com, for example, is wrong and counts as unknown.
    return builtinResidencyRouteProblems(settings, modelId, declared).length > 0
      ? UNKNOWN_MODEL_RESIDENCY
      : declared;
  }
  if (settings.openaiProvider === "azure") {
    return builtInResidencyRule(
      "unknown",
      "unknown",
      "No OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON declaration for this model; Azure GlobalStandard deployments may process in any Azure region.",
    );
  }
  if (settings.openaiBaseUrl) {
    return builtInResidencyRule(
      "unknown",
      "unknown",
      "Custom OpenAI-compatible base URL without an OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON declaration for this model.",
    );
  }
  return builtInResidencyRule(
    "us",
    "provider_default",
    "api.openai.com processes in the US by default.",
  );
}

const BuiltinModelResidencyDeclarations = z.record(
  z.string().trim().min(1),
  ModelResidencyDeclaration,
);

/**
 * Whether a route with this residency may run under the settings' residency
 * requirement. Without a requirement every route may run; under `eu` only a
 * route whose live record is EU may.
 */
export function modelRouteMeetsResidencyRequirement(
  settings: Pick<Settings, "requiredModelGeography">,
  residency: unknown,
): boolean {
  return settings.requiredModelGeography !== "eu" || isEuResidency(residency);
}

/** `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON`: model id to residency declaration. */
export function parseBuiltinModelResidencyJson(
  value: string,
): Record<string, z.output<typeof ModelResidencyDeclaration>> {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON must be a JSON object");
  }
  const parsed = BuiltinModelResidencyDeclarations.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}
