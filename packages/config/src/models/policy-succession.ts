import {
  CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX,
  CURSOR_SUBSCRIPTION_PROVIDER_ID,
} from "./cursor-subscription-ids";
import {
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
} from "@opengeni/antigravity-subscription/constants";
import { CODEX_MODEL_ID_PREFIX, CODEX_PROVIDER_ID } from "@opengeni/codex/constants";
import { isDirectModelProviderId } from "@opengeni/contracts";
import {
  CLAUDE_SUBSCRIPTION_MODEL_ID_PREFIX,
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  isClaudeSubscriptionModelId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import {
  XAI_SUBSCRIPTION_MODEL_ID_PREFIX,
  XAI_SUBSCRIPTION_PROVIDER_ID,
} from "@opengeni/xai-subscription";
import { createHash } from "node:crypto";
import { creditBillingActive } from "../billing/credits";
import { memoizedSettingsJson } from "../settings/json-cache";
import type { Settings } from "../settings/schema";
import {
  GPT63_ASTRA_PREDECESSOR,
  GPT63_ASTRA_SLUG,
  builtinProviderId,
  isBuiltinDirectOpenAi,
} from "./builtin-models";
import { canonicalJson } from "./canonical-json";
import type { ConfiguredModel } from "./configured-model";
import { canonicalizeConfiguredModelId, configuredModels } from "./configured-models";
import { parseCodexCatalogModels, withCodexCatalogProvider } from "./configured-providers";
import { configuredRegistryProviders } from "./configured-registry";
import { configuredModelCostPolicy } from "./cost-policy";
import {
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX,
  ORGANIZATION_GATEWAY_PROVIDER_ID,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
  ORGANIZATION_OPPER_PROVIDER_ID,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_PROVIDER_ID,
} from "./provider-ids";
import { parseModelProvidersJson } from "./provider-registry-parsing";

/**
 * The provider identity a model id resolves to, for workspace model-policy
 * evaluation — MUST agree with the real router (resolveTurnModel /
 * MultiProviderModelProvider) on every case:
 *   - `codex/<slug>` → the codex-subscription provider id, ALWAYS. With no
 *     active subscription the router fails loud (CodexSubscriptionUnavailableError),
 *     never the built-in — so attributing by prefix is exact even against BASE
 *     settings where the overlay provider is not injected.
 *   - a configured model id → its configuredModels providerId (registry or built-in).
 *   - anything else → the built-in id: an unknown id is the legacy
 *     resolveTurnModel-null fallback, which the built-in OpenAI/Azure client
 *     serves. A policy blocking the built-in must block this path too.
 */
export function policyProviderIdForModel(settings: Settings, modelId: string): string {
  const canonicalModelId = canonicalizeConfiguredModelId(settings, modelId);
  if (canonicalModelId.startsWith(CODEX_MODEL_ID_PREFIX)) {
    return CODEX_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)) {
    return XAI_SUBSCRIPTION_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX))
    return ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID;
  if (canonicalModelId.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX))
    return CURSOR_SUBSCRIPTION_PROVIDER_ID;
  // A `claude/` id the catalog does not resolve still names a Claude
  // subscription model, never the built-in fallback.
  if (canonicalModelId.startsWith(CLAUDE_SUBSCRIPTION_MODEL_ID_PREFIX)) {
    return CLAUDE_SUBSCRIPTION_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX)) {
    return WORKSPACE_GATEWAY_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX)) {
    return WORKSPACE_OPENROUTER_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX)) {
    return WORKSPACE_OPPER_PROVIDER_ID;
  }
  const configured = configuredModels(settings).find((model) => model.id === canonicalModelId);
  return configured?.providerId ?? builtinProviderId(settings);
}

/**
 * Provider ids whose models are never paid with Opengeni credits: connected
 * subscriptions and workspace/organization-owned API keys. A model id under
 * one of these prefixes is attributed to its own payer even against BASE
 * settings, where the per-workspace overlay that defines it is not injected.
 */
const NON_CREDIT_POLICY_PROVIDER_IDS = new Set<string>([
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  CURSOR_SUBSCRIPTION_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  ORGANIZATION_GATEWAY_PROVIDER_ID,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
  WORKSPACE_OPPER_PROVIDER_ID,
  ORGANIZATION_OPPER_PROVIDER_ID,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  "workspace-anthropic",
  "organization-anthropic",
  "workspace-claude-subscription",
  "organization-claude-subscription",
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
]);

/**
 * Whether a model id spends Opengeni credits, for the workspace model
 * policy's credit switch. Never where the deployment bills no credits
 * (`creditBillingActive`). Otherwise it MUST agree with the cost the worker
 * bills (`ConfiguredModel.cost === "credits"`):
 *   - a configured model → its own cost class;
 *   - `codex/…`, `xai…/`, and workspace/organization connection ids → never;
 *   - anything else → the legacy built-in fallback, which the deployment pays
 *     and bills in credits unless the cost policy marks that exact id free.
 *     Failing closed here keeps an unknown id from slipping past a workspace
 *     that turned credits off.
 */
export function policyChargesCreditsForModel(settings: Settings, modelId: string): boolean {
  if (!creditBillingActive(settings)) return false;
  const canonicalModelId = canonicalizeConfiguredModelId(settings, modelId);
  const configured = configuredModels(settings).find((model) => model.id === canonicalModelId);
  if (configured) return configured.cost === "credits";
  if (canonicalModelId.startsWith(CODEX_MODEL_ID_PREFIX)) return false;
  if (canonicalModelId.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)) return false;
  if (canonicalModelId.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX)) return false;
  if (canonicalModelId.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX)) return false;
  if (isClaudeSubscriptionModelId(canonicalModelId)) return false;
  const slash = canonicalModelId.indexOf("/");
  const providerPrefix = slash > 0 ? canonicalModelId.slice(0, slash) : "";
  if (
    NON_CREDIT_POLICY_PROVIDER_IDS.has(providerPrefix) ||
    // A workspace's own direct model connections (`workspace-openai-<id>/…`)
    // and an organization's own OpenAI-compatible endpoints.
    isDirectModelProviderId(providerPrefix) ||
    providerPrefix.startsWith(ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX)
  ) {
    return false;
  }
  return (configuredModelCostPolicy(settings)[canonicalModelId] ?? "credits") === "credits";
}

/**
 * What a model may never cross to inherit an allowance from the model it
 * replaces: its provider route, who supplies the credential, who pays and
 * how, its cost class, and where it processes data (geography, deployment
 * type and regions).
 */
function policySuccessionBoundary(model: ConfiguredModel): string {
  return canonicalJson({
    providerId: model.providerId,
    credentialSource: model.credentialSource,
    billing: model.billing,
    cost: model.cost,
    geography: model.residency.geography,
    deploymentType: model.residency.deploymentType,
    regions: [...model.residency.regions].sort(),
  });
}

const POLICY_SUCCESSION_MAX_DEPTH = 64;

type PolicyPredecessorGraph = ReadonlyMap<string, readonly string[]>;

const policyPredecessorGraphs = new WeakMap<Settings, PolicyPredecessorGraph>();

// Requests resolve a new Settings object for the same catalog, so graphs are
// also kept by the content they were built from (a few recent catalogs).
const POLICY_PREDECESSOR_GRAPHS_BY_CONTENT_MAX = 8;

const policyPredecessorGraphsByContent = new Map<string, PolicyPredecessorGraph>();

function policyPredecessorGraph(settings: Settings): PolicyPredecessorGraph {
  const cached = policyPredecessorGraphs.get(settings);
  if (cached) return cached;
  let key: string | undefined;
  try {
    key = createHash("sha256").update(JSON.stringify(settings)).digest("hex");
  } catch {
    key = undefined;
  }
  let graph = key === undefined ? undefined : policyPredecessorGraphsByContent.get(key);
  if (!graph) {
    try {
      graph = buildPolicyPredecessorGraph(settings);
    } catch {
      graph = new Map();
    }
  }
  if (key !== undefined) {
    policyPredecessorGraphsByContent.delete(key);
    policyPredecessorGraphsByContent.set(key, graph);
    if (policyPredecessorGraphsByContent.size > POLICY_PREDECESSOR_GRAPHS_BY_CONTENT_MAX) {
      policyPredecessorGraphsByContent.delete(
        policyPredecessorGraphsByContent.keys().next().value!,
      );
    }
  }
  policyPredecessorGraphs.set(settings, graph);
  return graph;
}

/**
 * The catalog with every Codex model, retired ones included, so a chain from a
 * current model still reaches the older model a policy lists after that model
 * retires from new selection.
 */
function policySuccessionSettings(settings: Settings): Settings {
  if (settings.resolvedCodexModelsJson === undefined) return withCodexCatalogProvider(settings);
  const codexModels = memoizedSettingsJson(
    parseCodexCatalogModels,
    settings.resolvedCodexModelsJson,
  ).map((model) => ({ ...model, retired: false }));
  return withCodexCatalogProvider({
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).filter(
        (provider) => provider.id !== CODEX_PROVIDER_ID,
      ),
    ),
    resolvedCodexModelsJson: JSON.stringify(codexModels),
  });
}

function buildPolicyPredecessorGraph(settings: Settings): ReadonlyMap<string, readonly string[]> {
  const graphSettings = policySuccessionSettings(settings);
  const models = configuredModels(graphSettings);
  const byProvider = new Map<string, ConfiguredModel[]>();
  for (const model of models) {
    const group = byProvider.get(model.providerId);
    if (group) group.push(model);
    else byProvider.set(model.providerId, [model]);
  }
  // A reference names the model on the same provider by id, then alias, then
  // a unique upstream id. Anything else is ignored.
  const resolve = (providerId: string, reference: string): ConfiguredModel | undefined => {
    const candidates = byProvider.get(providerId) ?? [];
    const upstream = candidates.filter((model) => model.upstreamModelId === reference);
    return (
      candidates.find((model) => model.id === reference) ??
      candidates.find((model) => model.aliases.includes(reference)) ??
      (upstream.length === 1 ? upstream[0] : undefined)
    );
  };
  const direct = new Map<string, ConfiguredModel>();
  const addEdge = (providerId: string, id: string, supersedes: string) => {
    const model = resolve(providerId, id);
    const predecessor = resolve(providerId, supersedes);
    if (!model || !predecessor) return;
    if (policySuccessionBoundary(predecessor) !== policySuccessionBoundary(model)) return;
    direct.set(model.id, predecessor);
  };
  // The built-in public API declares this exact edge, not a family-wide rule.
  if (isBuiltinDirectOpenAi(settings)) {
    addEdge(builtinProviderId(settings), GPT63_ASTRA_SLUG, GPT63_ASTRA_PREDECESSOR);
  }
  for (const provider of configuredRegistryProviders(graphSettings)) {
    for (const declared of provider.models) {
      if (!declared.supersedes) continue;
      // A self-edge is kept: it is a cycle, so any chain reaching it allows nothing.
      addEdge(provider.id, declared.id, declared.supersedes);
    }
  }
  const graph = new Map<string, readonly string[]>();
  for (const modelId of direct.keys()) {
    const chain: string[] = [];
    const seen = new Set([modelId]);
    let next = direct.get(modelId);
    for (; next && !seen.has(next.id) && chain.length < POLICY_SUCCESSION_MAX_DEPTH;) {
      seen.add(next.id);
      chain.push(next.id);
      next = direct.get(next.id);
    }
    // A chain that reaches a cycle declares no real order, so it allows nothing.
    graph.set(modelId, next && seen.has(next.id) ? [] : chain);
  }
  return graph;
}

/**
 * The older models a model is a newer version of, nearest first, for a model
 * policy that includes newer models (`modelAllowlistAllows`). From explicit
 * built-in or catalog declarations, never guessed from ids. Each step
 * stays on the same provider route with the same credential source, billing,
 * cost class and residency (`policySuccessionBoundary`), so a policy never
 * widens to another provider, payer or region through it. Empty when the
 * catalog declares nothing, or when the catalog can't be read, so a policy
 * then matches exact ids only, as before.
 */
export function policyPredecessorIdsForModel(
  settings: Settings,
  modelId: string,
): readonly string[] {
  const graph = policyPredecessorGraph(settings);
  if (graph.size === 0) return [];
  const direct = graph.get(modelId);
  if (direct) return direct;
  try {
    return graph.get(canonicalizeConfiguredModelId(settings, modelId)) ?? [];
  } catch {
    return [];
  }
}
