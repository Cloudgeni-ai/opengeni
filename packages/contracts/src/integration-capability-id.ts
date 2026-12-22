// Capability catalog helpers with no schema dependencies, so light clients such as the
// native app can use them without loading the contracts index. The root re-exports them.
import type { CapabilityCatalogItem } from "./capabilities/catalog";

/**
 * Agents recommend a deployment's reviewed integration definition (Outlook
 * Mail, OneDrive, ...) with this capability id prefix; the rest is the
 * definition id, which is also its Connect provider id.
 */
export const INTEGRATION_DEFINITION_CAPABILITY_PREFIX = "api:integration:";

export function integrationDefinitionCapabilityId(definitionId: string): string {
  return `${INTEGRATION_DEFINITION_CAPABILITY_PREFIX}${definitionId}`;
}

export function integrationDefinitionIdFromCapabilityId(capabilityId: string): string | null {
  return capabilityId.startsWith(INTEGRATION_DEFINITION_CAPABILITY_PREFIX)
    ? capabilityId.slice(INTEGRATION_DEFINITION_CAPABILITY_PREFIX.length) || null
    : null;
}

/**
 * Shared trust gate for catalog visibility and runtime selection. Registry rows
 * remain durable for provenance and audit, but only a reviewed real-MCP probe
 * with known authentication is exposable. API-key rows additionally need a
 * machine-actionable header contract; prose credential instructions are not a
 * runtime contract and must fail closed.
 */
export function capabilityCatalogItemIsTrustedForExposure(
  item: Pick<CapabilityCatalogItem, "source" | "stale" | "authKind" | "metadata">,
): boolean {
  if (item.stale) return false;
  if (item.source !== "registry") return true;
  const probe = item.metadata.mcpProbe;
  if (!probe || typeof probe !== "object" || Array.isArray(probe)) return false;
  if ((probe as Record<string, unknown>).status !== "real") return false;
  if (item.authKind === null || item.authKind === "unknown") return false;
  if (item.authKind !== "api_key") return true;
  const contract = item.metadata.authContract;
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) return false;
  const record = contract as Record<string, unknown>;
  return (
    typeof record.headerName === "string" &&
    /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(record.headerName) &&
    typeof record.scheme === "string" &&
    record.scheme.trim().length > 0
  );
}
