import { describe, expect, test } from "bun:test";
import { CapabilityCatalogItem } from "@opengeni/contracts";
import { mcpServerIdForCapability } from "@opengeni/db";
import { capabilityForSourceId, sourceConnectorId } from "../src/mcp/capability-source-ids";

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
    expect(capabilityForSourceId("docs", listed, [])).toBe(configured);
    expect(capabilityForSourceId("tickets", listed, [])).toBe(runtime);
    expect(
      capabilityForSourceId(mcpServerIdForCapability(installed.id, installed.metadata), listed, []),
    ).toBe(installed);
  });

  test("a reviewed definition's instance is set up from the definition's card", () => {
    expect(
      capabilityForSourceId(curatedInstance.serverId, [custom, outlook], [curatedInstance]),
    ).toBe(outlook);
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
    };
    expect(capabilityForSourceId(instance.serverId, [outlook, custom], [instance])).toBe(custom);
  });

  test("an id nothing here runs under is unknown", () => {
    expect(capabilityForSourceId("api_openapi_unknown", [outlook, custom], [curatedInstance])).toBe(
      undefined,
    );
  });
});

describe("sourceConnectorId", () => {
  const route = `account-${"a".repeat(64)}`;
  const bindings = async () => [{ serverId: route, canonicalServerId: "mail" }];

  test("an account route names its connector through the turn's accepted accounts", async () => {
    expect(await sourceConnectorId(route, bindings)).toBe("mail");
    expect(await sourceConnectorId(`account-${"b".repeat(64)}`, bindings)).toBe(undefined);
    expect(await sourceConnectorId(route, async () => null)).toBe(undefined);
  });

  test("any other id is the connector itself, read without the turn", async () => {
    let read = false;
    expect(
      await sourceConnectorId(
        "api_openapi_microsoft_outlook_mail_abc_0123456789abcdef",
        async () => {
          read = true;
          return [];
        },
      ),
    ).toBe("api_openapi_microsoft_outlook_mail_abc_0123456789abcdef");
    expect(read).toBe(false);
  });
});
