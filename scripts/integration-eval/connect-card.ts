/**
 * What a `beside` row needs before its chat starts: the row's own integration
 * offered but not connected, and the other one connected and working. Without
 * that, a card (or its absence) says nothing about the agent.
 */
import type { OpengeniApi } from "./api";
import { INTEGRATIONS } from "./integrations";
import type { EvalCase, IntegrationId } from "./types";

/** The part of a workspace's capability list this reads. */
type Capability = {
  kind?: string;
  mcpUrl?: string | null;
  endpointUrl?: string | null;
  enabled?: boolean;
  lifecycle?: { status?: string; readiness?: string };
  runtime?: { available?: boolean; operatorOAuthClient?: { configured?: boolean } };
};

const ADDED = new Set(["connected", "ready", "installed", "managed"]);

function capabilitiesOf(items: readonly Capability[], id: IntegrationId): Capability[] {
  const families = INTEGRATIONS.find((spec) => spec.id === id)?.families ?? [];
  return items.filter((item) => {
    const url = item.mcpUrl ?? item.endpointUrl;
    return (
      item.kind === "mcp" &&
      !!url &&
      URL.canParse(url) &&
      families.includes(`integration:${new URL(url).hostname}`)
    );
  });
}

const labelOf = (id: IntegrationId) => INTEGRATIONS.find((spec) => spec.id === id)?.label ?? id;

/** Throws when the workspace isn't set up for the row. */
export async function checkConnectCard(
  api: Pick<OpengeniApi, "get">,
  workspaceId: string,
  testCase: Pick<EvalCase, "integration" | "beside">,
): Promise<void> {
  if (!testCase.beside) return;
  const { items } = await api.get<{ items: Capability[] }>(
    `/v1/workspaces/${workspaceId}/capabilities`,
  );
  const wanted = labelOf(testCase.integration);
  const own = capabilitiesOf(items, testCase.integration);
  if (own.length === 0) throw new Error(`${wanted} is not in this workspace's list of apps`);
  if (own.some((item) => item.enabled || ADDED.has(item.lifecycle?.status ?? "")))
    throw new Error(`${wanted} is connected here; this row needs it not to be`);
  const connectable = own.some(
    (item) =>
      item.lifecycle?.status !== "unavailable" &&
      item.runtime?.operatorOAuthClient?.configured !== false,
  );
  if (!connectable) throw new Error(`${wanted} can't be connected on this deployment`);
  const working = capabilitiesOf(items, testCase.beside).some(
    (item) =>
      item.enabled === true &&
      ["connected", "ready"].includes(item.lifecycle?.status ?? "") &&
      !["attention", "unavailable"].includes(item.lifecycle?.readiness ?? "") &&
      item.runtime?.available !== false,
  );
  if (!working)
    throw new Error(`${labelOf(testCase.beside)} is not connected and working here; connect it`);
}
