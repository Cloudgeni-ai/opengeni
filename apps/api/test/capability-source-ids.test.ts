import { describe, expect, test } from "bun:test";
import { CapabilityCatalogItem } from "@opengeni/contracts";
import { mcpServerIdForCapability } from "@opengeni/db";
import { capabilityForSourceId, sourceConnector } from "../src/mcp/capability-source-ids";

function item(overrides: Record<string, unknown>) {
  return CapabilityCatalogItem.parse({
    id: "mcp:mail",
    kind: "mcp",
    source: "registry",
    name: "Mail",
    enabled: true,
    tools: [],
    runtime: { available: true, notes: null },
    ...overrides,
  });
}

const outlook = item({
  id: "api:integration:microsoft-outlook-mail",
  kind: "api",
  source: "built_in",
  name: "Outlook Mail",
});
const custom = item({ id: "api:openapi:billing-1234", kind: "api", name: "Billing" });
const curatedInstance = {
  serverId: "api_openapi_microsoft_outlook_mail_abc_0123456789abcdef",
  capabilityId: "api:openapi:microsoft-outlook-mail-abc",
  definitionId: "microsoft-outlook-mail",
  definitionProvenance: "curated" as const,
  connectionRef: {
    providerDomain: "graph.microsoft.com",
    kind: "oauth2" as const,
    subjectScope: "subject" as const,
    connectionId: "11111111-1111-4111-8111-111111111111",
  },
};

describe("capabilityForSourceId", () => {
  test("a connector is found by the server its entry names or derives", () => {
    const configured = item({ id: "mcp:docs", tools: [{ kind: "mcp", id: "docs" }] });
    const runtime = item({
      id: "mcp:tickets",
      runtime: { available: true, mcpServerId: "tickets", notes: null },
    });
    const installed = item({ id: "mcp:registry/chat" });
    const listed = [configured, runtime, installed];
    expect(capabilityForSourceId("docs", listed, [])).toEqual({ item: configured });
    expect(capabilityForSourceId("tickets", listed, [])).toEqual({ item: runtime });
    expect(
      capabilityForSourceId(mcpServerIdForCapability(installed.id, installed.metadata), listed, []),
    ).toEqual({ item: installed });
  });

  test("a reviewed definition's instance is set up from the definition's card, for its own account", () => {
    expect(
      capabilityForSourceId(curatedInstance.serverId, [custom, outlook], [curatedInstance]),
    ).toEqual({
      item: outlook,
      instanceServerId: curatedInstance.serverId,
      connectionId: curatedInstance.connectionRef.connectionId,
    });
    // Not connectable here: no card, so the id stays unknown.
    expect(capabilityForSourceId(curatedInstance.serverId, [custom], [curatedInstance])).toBe(
      undefined,
    );
  });

  test("any other instance is set up from the entry it was installed as", () => {
    const instance = {
      serverId: "api_openapi_billing_1234_fedcba9876543210",
      capabilityId: custom.id,
      definitionId: "billing",
      definitionProvenance: "workspace" as const,
      connectionRef: null,
    };
    expect(capabilityForSourceId(instance.serverId, [outlook, custom], [instance])).toEqual({
      item: custom,
      instanceServerId: instance.serverId,
    });
  });

  test("an id nothing here runs under is unknown", () => {
    expect(capabilityForSourceId("api_openapi_unknown", [outlook, custom], [curatedInstance])).toBe(
      undefined,
    );
  });
});

describe("sourceConnector", () => {
  const route = `account-${"a".repeat(64)}`;
  const connectionId = "22222222-2222-4222-8222-222222222222";
  const bindings = async () => [{ serverId: route, canonicalServerId: "mail", connectionId }];

  test("an account route names its connector and account through the turn's accepted accounts", async () => {
    expect(await sourceConnector(route, bindings)).toEqual({ serverId: "mail", connectionId });
    expect(await sourceConnector(`account-${"b".repeat(64)}`, bindings)).toBe(undefined);
    expect(await sourceConnector(route, async () => null)).toBe(undefined);
  });

  test("any other id is the connector itself, read without the turn", async () => {
    let read = false;
    expect(
      await sourceConnector("api_openapi_microsoft_outlook_mail_abc_0123456789abcdef", async () => {
        read = true;
        return [];
      }),
    ).toEqual({ serverId: "api_openapi_microsoft_outlook_mail_abc_0123456789abcdef" });
    expect(read).toBe(false);
  });
});
