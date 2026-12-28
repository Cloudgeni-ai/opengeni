import {
  type ModelResidencyDeclaration,
  modelResidencyClaim,
  modelResidencyRouteProblems,
} from "@opengeni/contracts";
import type { z } from "zod";
import type { Settings } from "../settings/schema";
import { canonicalJson } from "./canonical-json";
import { parseModelCatalogDocument } from "./catalog-document";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import {
  type ResidencyDeclaringProvider,
  operatorDeclaresResidency,
} from "./provider-registry-schema";

/**
 * EU claims an operator provider's own routes contradict (see
 * `modelResidencyRouteProblems`), one message per model. Strict for the host
 * environment and the catalog upsert; a stored database document is never
 * refused for it, its routes become unknown instead.
 */
export function registryProviderResidencyRouteProblems(
  provider: ResidencyDeclaringProvider,
): string[] {
  if (!operatorDeclaresResidency(provider.kind)) return [];
  return provider.models.flatMap((model) => {
    const declared = model.residency ?? provider.residency;
    if (!declared) return [];
    return modelResidencyRouteProblems(declared, {
      upstreamModelId: model.upstreamModelId ?? model.id,
      baseUrl: provider.baseUrl,
    }).map((problem) => `${provider.id} model ${model.id}: ${problem.message}`);
  });
}

export function residencyClaimKey(
  declaration: z.output<typeof ModelResidencyDeclaration> | undefined,
): string | null {
  return declaration ? canonicalJson(modelResidencyClaim(declaration)) : null;
}

/** Whether a database provider makes the same residency claim as its host transport, per model. */
export function databaseResidencyAgreesWithHost(
  provider: ResidencyDeclaringProvider,
  host: ResidencyDeclaringProvider,
): boolean {
  const hostModels = new Map(host.models.map((model) => [model.id, model]));
  return provider.models.every(
    (model) =>
      residencyClaimKey(model.residency ?? provider.residency) ===
      residencyClaimKey(hostModels.get(model.id)?.residency ?? host.residency),
  );
}

export function withoutResidency<T extends ResidencyDeclaringProvider>(provider: T): T {
  const { residency: _residency, ...rest } = provider;
  return {
    ...rest,
    models: provider.models.map(({ residency: _modelResidency, ...model }) => model),
  } as unknown as T;
}

const warnedCatalogResidency = new Set<string>();

export function warnCatalogResidencyOnce(key: string, message: string): void {
  if (warnedCatalogResidency.has(key)) return;
  warnedCatalogResidency.add(key);
  console.warn(message);
}

/**
 * Residency problems the catalog upsert refuses: a database provider whose
 * claim differs from its host transport, and EU claims the route contradicts.
 * At runtime the same problems only make the affected routes unknown.
 */
export function modelCatalogResidencyProblems(settings: Settings, rawDocument: unknown): string[] {
  const document = parseModelCatalogDocument(rawDocument);
  const hostProviders = new Map(
    parseModelProvidersJson(settings.modelProvidersJson).map((provider) => [provider.id, provider]),
  );
  return document.registryProviders.flatMap((provider) => {
    const problems = registryProviderResidencyRouteProblems(provider);
    const host = hostProviders.get(provider.id);
    if (provider.kind === "api-key" && host && !databaseResidencyAgreesWithHost(provider, host)) {
      problems.push(
        `${provider.id}: the residency claim differs from its host-authorized transport (OPENGENI_MODEL_PROVIDERS_JSON)`,
      );
    }
    return problems;
  });
}
