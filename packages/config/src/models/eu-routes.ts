import { isEuResidency } from "@opengeni/contracts";
import type { Settings } from "../settings/schema";
import { configuredModels } from "./configured-models";

// Settings objects are immutable snapshots; every client build and request
// check for one run reads the same routes.
const euModelRoutesCache = new WeakMap<Settings, ReadonlyMap<string, ReadonlySet<string>>>();

/**
 * The routes that may carry requests under an EU requirement: provider id to
 * the upstream model ids whose every configured route is EU. An upstream id
 * listed by any non-EU route of the same provider is excluded.
 */
export function euModelRoutes(settings: Settings): ReadonlyMap<string, ReadonlySet<string>> {
  const cached = euModelRoutesCache.get(settings);
  if (cached) return cached;
  const verdicts = new Map<string, Map<string, boolean>>();
  for (const model of configuredModels(settings)) {
    const provider = verdicts.get(model.providerId) ?? new Map<string, boolean>();
    provider.set(
      model.upstreamModelId,
      (provider.get(model.upstreamModelId) ?? true) && isEuResidency(model.residency),
    );
    verdicts.set(model.providerId, provider);
  }
  const routes: ReadonlyMap<string, ReadonlySet<string>> = new Map(
    [...verdicts].map(([providerId, models]) => [
      providerId,
      new Set([...models].filter(([, eu]) => eu).map(([upstreamModelId]) => upstreamModelId)),
    ]),
  );
  euModelRoutesCache.set(settings, routes);
  return routes;
}
