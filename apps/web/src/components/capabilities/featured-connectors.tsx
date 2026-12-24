import { capabilityCuration, sortFeaturedFirst } from "@opengeni/react/app/lib/capabilities";
import type { CapabilityCatalogItem } from "@opengeni/react/app/types";

export function featuredConnectors(
  items: readonly CapabilityCatalogItem[],
): CapabilityCatalogItem[] {
  return sortFeaturedFirst(items).filter((item) => capabilityCuration(item).featured);
}
