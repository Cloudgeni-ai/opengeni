import { isReviewedCatalogSource } from "@opengeni/contracts/personal-integration-setup";
import type { CapabilityCatalogItem } from "@opengeni/sdk";
import { capabilityDomainIcon } from "./capability-domain-icon";
import { bundledServiceLogo } from "./connection-service-presentation";
import { contentHosting } from "./lib/content-hosting";

export { sharedServerHost } from "./capability-domain-icon";

type LogoFallbackItem = Pick<CapabilityCatalogItem, "id"> &
  Partial<
    Pick<
      CapabilityCatalogItem,
      "metadata" | "mcpUrl" | "endpointUrl" | "providerDomain" | "logoAssetPath" | "source"
    >
  >;

/**
 * The catalogue's own mark for a row: a bundled service mark, or the logo the
 * import kept from upstream. Null when the catalogue has none.
 */
export function capabilityCatalogLogo(
  item: Pick<CapabilityCatalogItem, "id"> &
    Partial<Pick<CapabilityCatalogItem, "metadata" | "mcpUrl" | "source">>,
): string | null {
  const bundled = bundledServiceLogo(item);
  if (bundled) return bundled;
  // Only an import keeps an upstream logo; a hand-added row's is whatever its
  // author typed, so it gets its site icon instead.
  if (item.source !== undefined && !isReviewedCatalogSource(item.source)) return null;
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
 * capabilitySiteIcon), so a well-known service never reads as two letters.
 */
export function capabilityLogoFallback(item: LogoFallbackItem): string | null {
  return capabilityCatalogLogo(item) ?? capabilitySiteIcon(item);
}

/**
 * The service's site icon for a row the catalog has no mark for. Only where
 * the page loads remote images through its image proxy: without one the
 * viewer's browser would contact every listed vendor itself. Never for a row
 * with a stored logo asset or a curated row without a logo.
 */
export function capabilitySiteIcon(item: LogoFallbackItem): string | null {
  if (item.logoAssetPath || curatedWithoutLogo(item)) return null;
  const proxy = contentHosting().imageProxy;
  // No proxy, or one the deployment turned off: no site icon is guessed.
  if (!proxy || proxy.unavailable) return null;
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
    metadata.originalLogoUrl == null &&
    typeof curation === "object" &&
    curation !== null &&
    (curation as { curated?: unknown }).curated === true
  );
}
