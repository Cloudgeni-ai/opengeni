import { errorMessage } from "@opengeni/contracts/values";
import { z } from "zod";
import { namingSetting } from "../settings/env-values";
import { memoizedSettingsJson } from "../settings/json-cache";
import type { Settings } from "../settings/schema";
import { ModelCostClass, ModelNote } from "./cost-classes";
import {
  configuredOpenRouterCatalogModels,
  workspaceOpenRouterProductId,
} from "./gateway-catalogs";
import { OPENROUTER_MODEL_ID_PREFIX } from "./provider-ids";

export function parseModelCostPolicyJson(raw: string): Record<string, ModelCostClass> {
  return memoizedSettingsJson(parseModelCostPolicyJsonOnce, raw);
}

function parseModelCostPolicyJsonOnce(raw: string): Record<string, ModelCostClass> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`OPENGENI_MODEL_COST_POLICY_JSON must be valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return namingSetting("OPENGENI_MODEL_COST_POLICY_JSON", () =>
    z.record(z.string().min(1), ModelCostClass).parse(parsed),
  );
}

export function parseModelNotesJson(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`OPENGENI_MODEL_NOTES_JSON must be valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return namingSetting("OPENGENI_MODEL_NOTES_JSON", () =>
    z.record(z.string().min(1), ModelNote).parse(parsed),
  );
}

/** Alias → canonical id per effective OpenRouter catalog, keyed by its source text. */
const openRouterAliasRenames = new Map<string, Map<string, string>>();

function openRouterAliasRenamesFor(settings: Settings): Map<string, string> {
  const sourceKey =
    settings.resolvedOpenRouterModelsJson !== undefined
      ? `resolved:${settings.resolvedOpenRouterModelsJson}`
      : `managed:${settings.modelCatalogSource === "code" ? (settings.managedModelsJson ?? "") : ""}`;
  const known = openRouterAliasRenames.get(sourceKey);
  if (known) return known;
  const models = configuredOpenRouterCatalogModels(settings);
  const canonical = new Set(
    models.flatMap((model) => [
      `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`,
      workspaceOpenRouterProductId(model.upstreamModelId),
    ]),
  );
  const renames = new Map<string, string>();
  for (const model of models) {
    for (const alias of model.aliases) {
      const pairs = [
        [alias, `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`],
        [workspaceOpenRouterProductId(alias), workspaceOpenRouterProductId(model.upstreamModelId)],
      ] as const;
      // An id the catalog still lists as a model of its own keeps its entries.
      for (const [from, to] of pairs) if (!canonical.has(from)) renames.set(from, to);
    }
  }
  if (openRouterAliasRenames.size >= 16) openRouterAliasRenames.clear();
  openRouterAliasRenames.set(sourceKey, renames);
  return renames;
}

/**
 * Saved per-model settings keep working when the catalog replaces a model: an
 * entry under an alias of a model in the effective OpenRouter catalog applies
 * to that model, and an entry under the model's own id wins.
 */
function withCatalogAliasesResolved<T>(
  settings: Settings,
  entries: Record<string, T>,
): Record<string, T> {
  if (!Object.keys(entries).some((key) => key.includes(OPENROUTER_MODEL_ID_PREFIX))) {
    return entries;
  }
  const renamed = openRouterAliasRenamesFor(settings);
  if (!Object.keys(entries).some((key) => renamed.has(key))) return entries;
  const out: Record<string, T> = Object.create(null);
  for (const [key, value] of Object.entries(entries)) if (!renamed.has(key)) out[key] = value;
  for (const [key, value] of Object.entries(entries)) {
    const successor = renamed.get(key);
    if (successor && !Object.hasOwn(out, successor)) out[successor] = value;
  }
  return { ...out };
}

/** The deployment's cost policy, with entries under catalog aliases moved to their model. */
export function configuredModelCostPolicy(settings: Settings): Record<string, ModelCostClass> {
  return withCatalogAliasesResolved(
    settings,
    parseModelCostPolicyJson(settings.modelCostPolicyJson),
  );
}

/**
 * The deployment's model notes. Given the full settings, entries under
 * catalog aliases move to their model; given only `modelNotesJson`, they are
 * returned as saved.
 */
export function configuredModelNotes(
  settings: Pick<Settings, "modelNotesJson"> | Settings,
): Record<string, string> {
  const notes = parseModelNotesJson(settings.modelNotesJson);
  return "modelCatalogSource" in settings ? withCatalogAliasesResolved(settings, notes) : notes;
}
