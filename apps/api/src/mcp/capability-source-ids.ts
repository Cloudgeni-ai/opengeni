import {
  integrationDefinitionCapabilityId,
  type CapabilityCatalogItem,
  type McpConnectionAccountBinding,
} from "@opengeni/contracts";
import { mcpServerIdForCapability, type ApiIntegrationRuntime } from "@opengeni/db";

/** The id an account route of a connector runs under (`mcpAccountRouteId`). */
const ACCOUNT_ROUTE_ID = /^account-[0-9a-f]{64}$/u;

/**
 * The connector an id names: an account route's connector from this turn's
 * accepted accounts, else the id itself. Route ids are looked up, never parsed.
 */
export async function sourceConnectorId(
  sourceId: string,
  acceptedBindings: () => Promise<
    readonly Pick<McpConnectionAccountBinding, "serverId" | "canonicalServerId">[] | null
  >,
): Promise<string | undefined> {
  if (!ACCOUNT_ROUTE_ID.test(sourceId)) return sourceId;
  return (await acceptedBindings())?.find((binding) => binding.serverId === sourceId)
    ?.canonicalServerId;
}

/**
 * The catalog entry whose card sets up a source that a turn notice, tool
 * discovery's `unavailableSources` or a tool receipt names by the id it runs
 * under, rather than by its capability id.
 *
 * A connector's entry names its server (among its tools or as its runtime
 * server), or runs it under the server id its capability id derives. An
 * installed API integration instance
 * runs under its own runtime key: a reviewed definition's instance is set up
 * from the definition's card (the person signs in with their own account),
 * any other from the entry it was installed as. Undefined when nothing
 * listed here sets the source up, so an unknown id is still refused.
 */
export function capabilityForSourceId(
  sourceId: string,
  listed: readonly CapabilityCatalogItem[],
  instances: readonly Pick<
    ApiIntegrationRuntime,
    "serverId" | "capabilityId" | "definitionId" | "definitionProvenance"
  >[],
): CapabilityCatalogItem | undefined {
  const connector = listed.find(
    (item) =>
      item.runtime.mcpServerId === sourceId ||
      item.tools.some((tool) => tool.kind === "mcp" && tool.id === sourceId) ||
      (item.kind === "mcp" && mcpServerIdForCapability(item.id, item.metadata) === sourceId),
  );
  if (connector) return connector;
  const instance = instances.find((candidate) => candidate.serverId === sourceId);
  if (!instance) return undefined;
  const ids =
    instance.definitionProvenance === "curated"
      ? [integrationDefinitionCapabilityId(instance.definitionId), instance.capabilityId]
      : [instance.capabilityId];
  for (const id of ids) {
    const item = listed.find((candidate) => candidate.id === id);
    if (item) return item;
  }
  return undefined;
}
