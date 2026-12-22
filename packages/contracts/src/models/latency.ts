import { z } from "zod";
import { defineSchema } from "../define-schema";

/** Provider service-tier / latency mode selected for a turn or session default. */
export const LatencyMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["standard", "priority", "fast", "ultrafast"]),
);

export type LatencyMode = z.infer<typeof LatencyMode>;

/**
 * A subscription account's observed model list records each model it offers
 * at a service tier as `<slug>@<tier>` (for example `gpt-6-astra@ultrafast`),
 * next to the plain slug. Slugs never contain `@`, so slug checks are unchanged.
 */
export function modelServiceTierCatalogEntry(slug: string, tierId: string): string {
  return `${slug}@${tierId}`;
}
