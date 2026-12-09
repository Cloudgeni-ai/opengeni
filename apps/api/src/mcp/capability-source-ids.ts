import {
  integrationDefinitionCapabilityId,
  type CapabilityCatalogItem,
  type McpConnectionAccountBinding,
} from "@opengeni/contracts";
import { mcpServerIdForCapability, type ApiIntegrationRuntime } from "@opengeni/db";

/** The id an account route of a connector runs under (`mcpAccountRouteId`). */
const ACCOUNT_ROUTE_ID = /^account-[0-9a-f]{64}$/u;

/** A source named by the id it runs under, and the entry that sets it up. */
export type CapabilitySource = {
  item: CapabilityCatalogItem;
  /** The installed integration instance it names, when it is one. */
  instanceServerId?: string;
  /** The account it runs as, when the name says which. */
  connectionId?: string;
};

/**
 * The connector an id names, and the account an account route runs as, from
 * this turn's accepted accounts; any other id is the connector itself. Route
 * ids are looked up, never parsed.
 */
export async function sourceConnector(
  sourceId: string,
  acceptedBindings: () => Promise<
    | readonly Pick<
        McpConnectionAccountBinding,
        "serverId" | "canonicalServerId" | "connectionId"
      >[]
    | null
  >,
): Promise<{ serverId: string; connectionId?: string } | undefined> {
  if (!ACCOUNT_ROUTE_ID.test(sourceId)) return { serverId: sourceId };
  const route = (await acceptedBindings())?.find((binding) => binding.serverId === sourceId);
  return route
    ? { serverId: route.canonicalServerId, connectionId: route.connectionId }
    : undefined;
}

/**
 * The catalog entry whose card sets up a source that a turn notice, tool
 * discovery's `unavailableSources` or a tool receipt names by the id it runs
 * under, rather than by its capability id.
 *
 * A connector's entry names its server (among its tools or as its runtime
 * server), or runs it under the server id its capability id derives. An
 * installed API integration instance runs under its own runtime key: a
 * reviewed definition's instance is set up from the definition's card (the
 * person signs in with their own account), any other from the entry it was
 * installed as; either way the instance and its account stay named, so setup
 * answers for that account rather than another one of the same service.
 * Undefined when nothing listed here sets the source up, so an unknown id is
 * still refused.
 */
export function capabilityForSourceId(
  sourceId: string,
  listed: readonly CapabilityCatalogItem[],
  instances: readonly Pick<
    ApiIntegrationRuntime,
    "serverId" | "capabilityId" | "definitionId" | "definitionProvenance" | "connectionRef"
  >[],
): CapabilitySource | undefined {
  const connector = listed.find(
    (item) =>
      item.runtime.mcpServerId === sourceId ||
      item.tools.some((tool) => tool.kind === "mcp" && tool.id === sourceId) ||
      (item.kind === "mcp" && mcpServerIdForCapability(item.id, item.metadata) === sourceId),
  );
  if (connector) return { item: connector };
  const instance = instances.find((candidate) => candidate.serverId === sourceId);
  if (!instance) return undefined;
  const ids =
    instance.definitionProvenance === "curated"
      ? [integrationDefinitionCapabilityId(instance.definitionId), instance.capabilityId]
      : [instance.capabilityId];
  for (const id of ids) {
    const item = listed.find((candidate) => candidate.id === id);
    if (item)
      return {
        item,
        instanceServerId: instance.serverId,
        ...(instance.connectionRef?.connectionId
          ? { connectionId: instance.connectionRef.connectionId }
          : {}),
      };
  }
  return undefined;
}
