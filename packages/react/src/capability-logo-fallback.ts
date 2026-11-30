import type { CapabilityCatalogItem } from "@opengeni/sdk";
import { capabilityDomainIcon } from "./capability-domain-icon";
import { bundledServiceLogo } from "./connection-service-presentation";

type LogoFallbackItem = Pick<CapabilityCatalogItem, "id"> &
  Partial<
    Pick<
      CapabilityCatalogItem,
      "metadata" | "mcpUrl" | "endpointUrl" | "providerDomain" | "logoAssetPath"
    >
  >;

/**
 * The catalogue's own mark for a row: a bundled service mark, or the logo the
 * import kept from upstream. Null when the catalogue has none.
 */
export function capabilityCatalogLogo(
  item: Pick<CapabilityCatalogItem, "id"> &
    Partial<Pick<CapabilityCatalogItem, "metadata" | "mcpUrl">>,
): string | null {
  const bundled = bundledServiceLogo(item);
  if (bundled) return bundled;
  const original = item.metadata?.originalLogoUrl;
  if (typeof original !== "string") return null;
  try {
    const url = new URL(original);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Passive catalogue identity, shared by embedded and console surfaces: the
 * catalogue's own mark, else the service's site icon (see
 * capability-domain-icon), so a well-known service never reads as two letters.
 * A row with a stored logo asset keeps that asset as its only image source,
 * and a curated row with no logo source stays a monogram.
 */
export function capabilityLogoFallback(item: LogoFallbackItem): string | null {
  const own = capabilityCatalogLogo(item);
  if (own) return own;
  if (item.logoAssetPath || curatedWithoutLogo(item)) return null;
  return capabilityDomainIcon(item);
}

/**
 * A curated row whose overlay set `logoSourceUrl: null`: the catalog decided
 * it has no fetchable mark, so the UI never guesses one either.
 */
function curatedWithoutLogo(item: LogoFallbackItem): boolean {
  const metadata = item.metadata;
  const curation = metadata?.curation;
  return (
    metadata?.logoSource === "generic_monogram" &&
    typeof curation === "object" &&
    curation !== null &&
    (curation as { curated?: unknown }).curated === true
  );
}
