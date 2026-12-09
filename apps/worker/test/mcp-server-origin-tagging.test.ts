import { expect, test } from "bun:test";
import { settingsWithMcpCapabilityServers } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import { settingsWithSessionMcpServers } from "../src/activities/capabilities";

// Servers a customer attaches enter a run's settings tagged as theirs, so
// their outages are not counted as Opengeni's. Servers the deployment runs
// stay untagged (ours).

const deploymentServer = {
  id: "ops",
  name: "Ops",
  url: "https://ops.example.test/mcp",
  cacheToolsList: false,
};

test("workspace, organization and plugin connectors are tagged as the customer's", () => {
  const settings = settingsWithMcpCapabilityServers(
    testSettings({ mcpServers: [deploymentServer] }),
    [
      {
        id: "kontali",
        name: "Kontali",
        url: "https://mcp.kontali.example/mcp",
        connectionRef: { providerDomain: "kontali.example", kind: "oauth2" },
      },
    ] as never,
  );
  expect(settings.mcpServers.map(({ id, origin }) => ({ id, origin }))).toEqual([
    { id: "ops", origin: undefined },
    { id: "kontali", origin: "customer" },
  ]);
});

test("a session's own API servers are tagged as the customer's", () => {
  const settings = settingsWithSessionMcpServers(testSettings({ mcpServers: [deploymentServer] }), [
    { id: "kontali", url: "https://mcp.kontali.example/mcp", headers: {} },
  ] as never);
  expect(settings.mcpServers.map(({ id, origin }) => ({ id, origin }))).toEqual([
    { id: "ops", origin: undefined },
    { id: "kontali", origin: "customer" },
  ]);
});
